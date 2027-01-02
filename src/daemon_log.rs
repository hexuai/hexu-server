//! Finds crashes of the backend's processes. The gateway starts only the supervisor, which writes its
//! own entries and the output of its worker to `daemon.log`. The worker reports the processes that it
//! starts there too (`porffor/gateway.patch` adds the `HexuChild` entries).
use crate::crash::{Crash, Exit};
use serde_json::Value;
use std::{
    collections::VecDeque,
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::ExitStatus,
    sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const INTERVAL: Duration = Duration::from_secs(1);
const MOST_LINES: usize = 60;
const MOST_LINE: usize = 64 * 1024;
/// A supervisor that gives up this soon after a crash of its worker ended because of it.
const AFTERMATH: Duration = Duration::from_secs(30);

struct Ended {
    exit: Exit,
    pid: Option<u32>,
    was_ready: bool,
}

/// Reads the log on a thread of its own until it is dropped.
pub struct Watcher {
    ended: Option<Sender<Ended>>,
    thread: Option<JoinHandle<()>>,
}

impl Watcher {
    /// Entries that are in the log already do not count.
    pub fn start(home: &Path) -> io::Result<Self> {
        let log = DaemonLog::open(path(home));
        let (ended, receiver) = channel();
        let thread = thread::Builder::new()
            .name("daemon-log".into())
            .spawn(move || watch(log, &receiver))?;
        Ok(Self {
            ended: Some(ended),
            thread: Some(thread),
        })
    }

    /// Notes that the supervisor ended although nobody asked for it.
    pub fn supervisor_ended(&self, status: ExitStatus, pid: Option<u32>, was_ready: bool) {
        if let Some(sender) = &self.ended {
            let _ = sender.send(Ended {
                exit: Exit::of(status),
                pid,
                was_ready,
            });
        }
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.ended.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn watch(mut log: DaemonLog, ended: &Receiver<Ended>) {
    loop {
        let event = ended.recv_timeout(INTERVAL);
        for crash in log.poll() {
            crash.report();
        }
        match event {
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
            Ok(ended) => {
                if let Some(crash) = log.supervisor(ended) {
                    crash.report();
                }
            }
        }
    }
}

/// As the backend resolves it.
fn path(home: &Path) -> PathBuf {
    let config: Value = fs::read(home.join("config.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let name = config["log"]["file"]["path"]
        .as_str()
        .filter(|name| !name.is_empty());
    home.join(name.unwrap_or("daemon.log"))
}

struct DaemonLog {
    path: PathBuf,
    file: Option<File>,
    partial: Vec<u8>,
    tail: VecDeque<String>,
    started: Instant,
    worker_started: Instant,
    is_ready: bool,
    is_stopping: bool,
    /// The worker wrote down the error that ends it.
    is_known: bool,
    last_crash: Option<Instant>,
}

impl DaemonLog {
    fn open(path: PathBuf) -> Self {
        let mut file = File::open(&path).ok();
        if file
            .as_mut()
            .is_some_and(|file| file.seek(SeekFrom::End(0)).is_err())
        {
            file = None;
        }
        let now = Instant::now();
        Self {
            path,
            file,
            partial: Vec::new(),
            tail: VecDeque::new(),
            started: now,
            worker_started: now,
            is_ready: false,
            is_stopping: false,
            is_known: false,
            last_crash: None,
        }
    }

    /// The crashes since the last call.
    fn poll(&mut self) -> Vec<Crash> {
        let mut crashes = Vec::new();
        self.read(&mut crashes);
        // A full log is moved away, and its rest was just read.
        if self.was_replaced() {
            self.file = File::open(&self.path).ok();
            self.partial.clear();
            self.read(&mut crashes);
        }
        crashes
    }

    fn was_replaced(&mut self) -> bool {
        let Ok(now) = fs::metadata(&self.path) else {
            return false;
        };
        let Some(file) = &mut self.file else {
            return true;
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if file
                .metadata()
                .is_ok_and(|old| (old.dev(), old.ino()) != (now.dev(), now.ino()))
            {
                return true;
            }
        }
        file.stream_position().is_ok_and(|at| now.len() < at)
    }

    fn read(&mut self, crashes: &mut Vec<Crash>) {
        let mut buffer = vec![0; 64 * 1024];
        loop {
            let Some(file) = &mut self.file else { return };
            let Ok(size @ 1..) = file.read(&mut buffer) else {
                return;
            };
            for part in buffer[..size].split_inclusive(|byte| *byte == b'\n') {
                let room = MOST_LINE.saturating_sub(self.partial.len());
                self.partial
                    .extend_from_slice(&part[..part.len().min(room)]);
                if part.ends_with(b"\n") {
                    let line = String::from_utf8_lossy(&std::mem::take(&mut self.partial))
                        .trim_end()
                        .to_owned();
                    crashes.extend(self.line(line));
                }
            }
        }
    }

    fn line(&mut self, line: String) -> Option<Crash> {
        let marks = [
            "\"DaemonRunner\"",
            "daemon crashing\"",
            "\"HexuChild\"",
            "\"Local speech worker exited\"",
        ];
        let is_event = line.starts_with('{') && marks.iter().any(|mark| line.contains(mark));
        let entry: Value = if is_event {
            serde_json::from_str(&line).unwrap_or_default()
        } else {
            Value::Null
        };
        self.tail.push_back(line);
        if self.tail.len() > MOST_LINES {
            self.tail.pop_front();
        }
        let crash = self.event(&entry)?;
        self.last_crash = Some(Instant::now());
        Some(crash)
    }

    fn event(&mut self, entry: &Value) -> Option<Crash> {
        let message = entry["msg"].as_str()?;
        let exit = Exit {
            signal: entry["signal"].as_str().map(str::to_owned),
            code: entry["code"].as_i64(),
        };
        let pid = |name: &str| entry[name].as_u64().and_then(|pid| u32::try_from(pid).ok());
        if entry["name"] == "HexuChild" {
            let process = match entry["component"].as_str()? {
                "plugin-compiler" => "hexu-paseo-plugin-compiler",
                "plugin" => "plugin",
                _ => return None,
            };
            let plugin_id = entry["pluginId"].as_str().unwrap_or_default().to_owned();
            let crash = Crash {
                pid: pid("childPid"),
                plugin_id,
                ..self.crash(process, exit)
            };
            return crash.exit.has_failed().then_some(crash);
        }
        if message == "Local speech worker exited" {
            let mut crash = Crash {
                pid: pid("workerPid"),
                ..self.crash("hexu-paseo-speech-worker", exit)
            };
            if let Some(stderr) = entry["stderrTail"].as_str() {
                crash.log_tail.extend(stderr.lines().map(str::to_owned));
            }
            return crash.exit.has_failed().then_some(crash);
        }
        if message.ends_with("daemon crashing") {
            self.is_known = true;
            let text = |name: &str| entry["err"][name].as_str().unwrap_or_default();
            let what = format_daemon_error(entry);
            let frames: Vec<String> = text("stack")
                .lines()
                .filter_map(|line| frame(line.trim().strip_prefix("at ")?))
                .collect();
            let own = frames.iter().find_map(|frame| {
                frame
                    .split_once(" at ")
                    .filter(|(_, place)| place.starts_with("packages/"))
            });
            return Some(Crash {
                pid: pid("pid"),
                message: what,
                location: own.map(|(_, place)| place.to_owned()).unwrap_or_default(),
                frames,
                uptime: self.worker_started.elapsed().as_secs(),
                ..self.crash(
                    "hexu-paseo-worker",
                    Exit {
                        signal: None,
                        code: Some(1),
                    },
                )
            });
        }
        if entry["name"] != "DaemonRunner" {
            return None;
        }
        match message {
            "Spawning worker" => {
                (self.is_ready, self.is_stopping, self.is_known) = (false, false, false);
                self.worker_started = Instant::now();
            }
            "Worker ready" => self.is_ready = true,
            "Restart requested" | "Supervisor shutdown requested" => self.is_stopping = true,
            "Worker exited" => {
                let is_expected = self.is_stopping || self.is_known || !self.is_ready;
                if exit.fault().is_some() || exit.has_failed() && !is_expected {
                    return Some(Crash {
                        pid: self.worker().1,
                        uptime: self.worker_started.elapsed().as_secs(),
                        ..self.crash("hexu-paseo-worker", exit)
                    });
                }
            }
            _ => {}
        }
        None
    }

    fn supervisor(&mut self, ended: Ended) -> Option<Crash> {
        let is_aftermath = self.last_crash.is_some_and(|at| at.elapsed() < AFTERMATH);
        let is_crash = ended.exit.fault().is_some()
            || ended.exit.has_failed() && ended.was_ready && !is_aftermath;
        is_crash.then(|| Crash {
            pid: ended.pid,
            uptime: self.started.elapsed().as_secs(),
            ..self.crash("hexu-paseo-daemon", ended.exit)
        })
    }

    fn crash(&self, process: &str, exit: Exit) -> Crash {
        Crash {
            process: process.into(),
            exit,
            version: self.worker().0,
            log_tail: self.tail.iter().cloned().collect(),
            ..Crash::default()
        }
    }

    /// The version and process ID in the last entry of the worker.
    fn worker(&self) -> (String, Option<u32>) {
        let entry = self
            .tail
            .iter()
            .rev()
            .filter(|line| line.contains("\"daemonVersion\""))
            .find_map(|line| {
                let entry: Value = serde_json::from_str(line).ok()?;
                let pid = entry["pid"]
                    .as_u64()
                    .and_then(|pid| u32::try_from(pid).ok());
                Some((entry["daemonVersion"].as_str()?.to_owned(), pid))
            });
        entry.unwrap_or_default()
    }
}

/// Formats a structured daemon crash log entry into a concise, diagnostic summary even
/// when `err.message` is empty (for example under runtimes that omit default messages).
fn format_daemon_error(entry: &Value) -> String {
    let err = &entry["err"];
    let field = |name: &str| err[name].as_str().map(str::trim).unwrap_or_default();
    let kind = {
        let ty = field("type");
        if ty.is_empty() { field("name") } else { ty }
    };
    let message = field("message");
    let code = field("code");
    let syscall = field("syscall");
    let module = entry["module"].as_str().map(str::trim).unwrap_or_default();
    let cause = err["cause"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            let ct = err["cause"]["type"]
                .as_str()
                .or_else(|| err["cause"]["name"].as_str())
                .map(str::trim)
                .unwrap_or_default();
            let cm = err["cause"]["message"].as_str().map(str::trim).unwrap_or_default();
            match (ct, cm) {
                ("", "") => None,
                ("" | "Error", m) => Some(m.to_owned()),
                (t, "") => Some(t.to_owned()),
                (t, m) => Some(format!("{t}: {m}")),
            }
        });

    let mut details: Vec<String> = Vec::new();
    if !code.is_empty() && !message.contains(code) {
        details.push(format!("code {code}"));
    }
    if !syscall.is_empty() && !message.contains(syscall) {
        details.push(format!("syscall {syscall}"));
    }
    if let Some(c) = cause.as_deref()
        && !message.contains(c)
    {
        details.push(format!("cause: {c}"));
    }
    if !module.is_empty() && message.is_empty() {
        details.push(format!("module {module}"));
    }

    let base = if !message.is_empty() {
        match kind {
            "" | "Error" => message.to_owned(),
            _ => format!("{kind}: {message}"),
        }
    } else if let Some(raw) = err.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        raw.to_owned()
    } else if let Some(sv) = Some(field("stringValue"))
        .filter(|s| !s.is_empty() && *s != "Error" && *s != kind && *s != "[object Object]")
    {
        sv.to_owned()
    } else {
        let log_prefix = entry["msg"]
            .as_str()
            .map(str::trim)
            .and_then(|m| {
                m.strip_suffix("daemon crashing")
                    .map(|p| p.trim_end_matches(|c: char| c.is_whitespace() || c == '-' || c == '\u{2014}' || c == '\u{2013}' || c == ':'))
            })
            .filter(|s| !s.is_empty());
        match (kind, log_prefix) {
            ("" | "Error", Some(prefix)) => {
                if details.is_empty() {
                    format!("{prefix}: Error with no message")
                } else {
                    format!("{prefix}: Error")
                }
            }
            (k, Some(prefix)) => format!("{k} during {prefix}"),
            (k, None) if !k.is_empty() && k != "Error" => k.to_owned(),
            _ if !details.is_empty() => "Error".to_owned(),
            _ => return "An error without a message".to_owned(),
        }
    };

    if details.is_empty() {
        base
    } else {
        format!("{base} ({})", details.join(", "))
    }
}

/// `name (file:///a/packages/server/dist/b.js:1:2)` as `name at packages/server/dist/b.js:1:2`.
fn frame(text: &str) -> Option<String> {
    let (name, place) = match text
        .strip_suffix(')')
        .and_then(|text| text.rsplit_once(" ("))
    {
        Some((name, place)) => (name.trim_start_matches("async "), place),
        None => ("<anonymous>", text.trim_start_matches("async ")),
    };
    let place = place.trim_start_matches("file://");
    // Where it is installed differs from computer to computer.
    let start = ["/node_modules/", "/packages/"]
        .iter()
        .filter_map(|mark| place.rfind(mark))
        .max();
    let place = start.map_or(place, |at| &place[at + 1..]);
    let place = place
        .strip_prefix("node_modules/@getpaseo/")
        .map_or_else(|| place.to_owned(), |inside| format!("packages/{inside}"));
    (!place.is_empty()).then(|| format!("{name} at {place}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crash::component;
    use std::io::Write;

    const SPAWNING: &str = r#"{"name":"DaemonRunner","msg":"Spawning worker"}"#;
    const READY: &str = r#"{"name":"DaemonRunner","msg":"Worker ready"}"#;
    const ENTRY: &str = r#"{"level":30,"pid":77,"daemonVersion":"0.23.3","msg":"Hello"}"#;

    fn exited(code: &str, signal: &str) -> String {
        format!(
            r#"{{"name":"DaemonRunner","msg":"Worker exited","code":{code},"signal":{signal}}}"#
        )
    }

    fn read(lines: &[&str]) -> Vec<Crash> {
        let mut log = DaemonLog::open("missing".into());
        lines
            .iter()
            .filter_map(|line| log.line((*line).to_owned()))
            .collect()
    }

    #[test]
    fn a_fault_of_the_worker_is_found_with_what_it_said() {
        let crashes = read(&[
            SPAWNING,
            READY,
            ENTRY,
            "Segmentation fault",
            &exited("null", "\"SIGSEGV\""),
        ]);
        let [crash] = crashes.as_slice() else {
            panic!("{crashes:?}")
        };
        assert_eq!(
            (crash.process.as_str(), crash.pid, crash.version.as_str()),
            ("hexu-paseo-worker", Some(77), "0.23.3")
        );
        assert_eq!(crash.exit.fault().unwrap().0, "SIGSEGV");
        assert!(crash.log_tail.contains(&"Segmentation fault".to_owned()));
        assert_eq!(component(&crash.process), "hexu-paseo");
    }

    #[test]
    fn exits_that_were_asked_for_are_no_crashes() {
        let stop = r#"{"name":"DaemonRunner","msg":"Supervisor shutdown requested"}"#;
        let restart = r#"{"name":"DaemonRunner","msg":"Restart requested"}"#;
        for quiet in [
            vec![SPAWNING, READY, stop, &exited("1", "null")],
            vec![SPAWNING, READY, restart, &exited("1", "null")],
            vec![SPAWNING, READY, &exited("null", "\"SIGKILL\"")],
            vec![SPAWNING, READY, &exited("0", "null")],
            vec![SPAWNING, &exited("1", "null")],
        ] {
            assert!(read(&quiet).is_empty(), "{quiet:?}");
        }
        assert_eq!(
            read(&[
                SPAWNING,
                READY,
                restart,
                SPAWNING,
                READY,
                &exited("3", "null")
            ])[0]
                .exit
                .code,
            Some(3)
        );
    }

    #[test]
    fn an_error_that_ends_the_worker_counts_once() {
        let error = r#"{"pid":5,"daemonVersion":"0.23.3","err":{"type":"TypeError","message":"no a","stack":"TypeError: no a\n    at emit (node:events:5:1)\n    at close (/opt/x/packages/server/dist/tabs.js:10:5)"},"msg":"Uncaught exception: daemon crashing"}"#;
        let crashes = read(&[SPAWNING, READY, error, &exited("1", "null")]);
        let [crash] = crashes.as_slice() else {
            panic!("{crashes:?}")
        };
        assert_eq!(
            (crash.message.as_str(), crash.pid),
            ("TypeError: no a", Some(5))
        );
        assert_eq!(crash.location, "packages/server/dist/tabs.js:10:5");
        assert_eq!(
            crash.frames,
            [
                "emit at node:events:5:1",
                "close at packages/server/dist/tabs.js:10:5"
            ]
        );
    }

    #[test]
    fn processes_of_the_worker_are_told_apart() {
        let crashes = read(&[
            ENTRY,
            r#"{"name":"HexuChild","msg":"Child exited","component":"plugin-compiler","childPid":9,"code":null,"signal":"SIGSEGV"}"#,
            r#"{"name":"HexuChild","msg":"Child exited","component":"plugin","pluginId":"alias","childPid":10,"code":2,"signal":null}"#,
            r#"{"name":"HexuChild","msg":"Child exited","component":"plugin","pluginId":"alias","code":null,"signal":"SIGTERM"}"#,
            r#"{"msg":"Local speech worker exited","workerPid":11,"code":null,"signal":"SIGILL","stderrTail":"bad model"}"#,
        ]);
        let found: Vec<_> = crashes
            .iter()
            .map(|crash| {
                (
                    component(&crash.process),
                    crash.plugin_id.as_str(),
                    crash.pid,
                )
            })
            .collect();
        assert_eq!(
            found,
            [
                ("plugin-compiler", "", Some(9)),
                ("plugin", "alias", Some(10)),
                ("speech-worker", "", Some(11))
            ]
        );
        assert_eq!(crashes[2].log_tail.last().unwrap(), "bad model");
    }

    #[test]
    fn a_supervisor_that_follows_its_worker_is_not_a_second_crash() {
        let ended = |signal: Option<&str>, was_ready| Ended {
            exit: Exit {
                signal: signal.map(str::to_owned),
                code: signal.is_none().then_some(1),
            },
            pid: Some(1),
            was_ready,
        };
        let mut log = DaemonLog::open("missing".into());
        assert!(
            log.supervisor(ended(None, false)).is_none(),
            "it did not start"
        );
        assert_eq!(
            log.supervisor(ended(None, true)).unwrap().process,
            "hexu-paseo-daemon"
        );
        log.line(exited("null", "\"SIGSEGV\"")).unwrap();
        assert!(log.supervisor(ended(None, true)).is_none());
        assert!(log.supervisor(ended(Some("SIGABRT"), true)).is_some());
    }

    #[test]
    fn only_new_lines_count_also_in_a_log_that_was_rotated() {
        let dir = tempfile::tempdir().unwrap();
        let path = path(dir.path());
        let crash = exited("null", "\"SIGBUS\"");
        fs::write(&path, format!("{crash}\n")).unwrap();
        let mut log = DaemonLog::open(path.clone());
        assert!(log.poll().is_empty());
        let mut file = File::options().append(true).open(&path).unwrap();
        file.write_all(&crash.as_bytes()[..20]).unwrap();
        assert!(log.poll().is_empty());
        writeln!(file, "{}", &crash[20..]).unwrap();
        assert_eq!(log.poll().len(), 1);
        writeln!(file, "{crash}").unwrap();
        drop(file);
        fs::rename(&path, dir.path().join("old.log")).unwrap();
        fs::write(&path, format!("{crash}\n")).unwrap();
        assert_eq!(log.poll().len(), 2);
        assert!(log.poll().is_empty());
    }

    #[test]
    fn the_log_is_where_the_settings_say() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(path(dir.path()), dir.path().join("daemon.log"));
        fs::write(
            dir.path().join("config.json"),
            r#"{"log":{"file":{"path":"logs/a.log"}}}"#,
        )
        .unwrap();
        assert_eq!(path(dir.path()), dir.path().join("logs/a.log"));
    }

    #[test]
    fn empty_error_messages_surface_structured_metadata_and_ctrl_c_exits_are_ignored() {
        let crashes = read(&[
            ENTRY,
            r#"{"level":60,"pid":99,"daemonVersion":"0.23.3","module":"websocket-server","err":{"type":"Error","message":"","stack":"Error","code":"EPIPE","syscall":"write"},"msg":"Uncaught exception - daemon crashing"}"#,
            r#"{"level":60,"pid":100,"daemonVersion":"0.23.3","err":{"type":"RangeError","message":"","stack":"RangeError"},"msg":"Uncaught exception - daemon crashing"}"#,
            r#"{"name":"HexuChild","msg":"Child exited","component":"plugin","pluginId":"subscriptions","childPid":12,"code":3221225786,"signal":null}"#,
            r#"{"name":"HexuChild","msg":"Child exited","component":"plugin","pluginId":"subscriptions","childPid":13,"code":-1073741510,"signal":null}"#,
            r#"{"name":"HexuChild","msg":"Child exited","component":"plugin","pluginId":"subscriptions","childPid":14,"code":130,"signal":null}"#,
            r#"{"name":"HexuChild","msg":"Child exited","component":"plugin","pluginId":"subscriptions","childPid":15,"code":143,"signal":null}"#,
        ]);
        assert_eq!(crashes.len(), 2, "normal termination exits must not create crashes");
        assert_eq!(
            crashes[0].message,
            "Uncaught exception: Error (code EPIPE, syscall write, module websocket-server)"
        );
        assert_eq!(crashes[1].message, "RangeError during Uncaught exception");
    }
}
