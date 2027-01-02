//! Keeps one JSON record per distinct crash in `~/.hexu/crashes`, or `$HEXU_HOME/crashes`.
//! hexu-ui reads them for its bug reports: `CrashLog` there has the same fields.
//! Texts are redacted before they are written.
use serde_json::{Value, json};
use std::{
    backtrace::Backtrace,
    env, fs,
    io::{self, Write},
    panic,
    path::{Path, PathBuf},
    process::ExitStatus,
    sync::{Mutex, PoisonError},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

/// The release that this build belongs to. Empty for builds that are not releases.
const TAG: &str = match option_env!("GITHUB_REF_NAME") {
    Some(tag) if is_release(tag.as_bytes()) => tag,
    _ => "",
};
const MOST_FRAMES: usize = 48;
const MOST_LINES: usize = 60;
const MOST_LINE: usize = 1000;
const MOST_MESSAGE: usize = 2000;
const MOST_TIMES: usize = 200;
const MOST_RECORDS: usize = 60;

const fn is_release(tag: &[u8]) -> bool {
    let prefix = b"hexu-server-v";
    let mut at = 0;
    while at < prefix.len() {
        if at >= tag.len() || tag[at] != prefix[at] {
            return false;
        }
        at += 1;
    }
    true
}

/// Signals that a fault ends a process with. A user, the system or a lack of memory uses others.
const FAULTS: [(&str, i32); 7] = [
    ("SIGILL", 4),
    ("SIGTRAP", 5),
    ("SIGABRT", 6),
    ("SIGFPE", 8),
    ("SIGSEGV", 11),
    ("SIGBUS", if cfg!(target_os = "linux") { 7 } else { 10 }),
    ("SIGSYS", if cfg!(target_os = "linux") { 31 } else { 12 }),
];
/// Exit codes of Windows that stand for a fault.
const WINDOWS_FAULTS: [(u32, &str); 6] = [
    (0xC000_0005, "STATUS_ACCESS_VIOLATION"),
    (0xC000_001D, "STATUS_ILLEGAL_INSTRUCTION"),
    (0xC000_0094, "STATUS_INTEGER_DIVIDE_BY_ZERO"),
    (0xC000_00FD, "STATUS_STACK_OVERFLOW"),
    (0xC000_0374, "STATUS_HEAP_CORRUPTION"),
    (0xC000_0409, "STATUS_STACK_BUFFER_OVERRUN"),
];

/// How a process ended.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Exit {
    pub signal: Option<String>,
    pub code: Option<i64>,
}

/// Normal console/shutdown termination codes that are not crashes.
/// Includes Windows `STATUS_CONTROL_C_EXIT` (0xC000013A unsigned and signed)
/// and Unix shell-convention signal exits for SIGINT (130) and SIGTERM (143).
pub fn is_normal_termination_exit_code(code: i64) -> bool {
    matches!(code, 0 | 3_221_225_786 | -1_073_741_510 | 130 | 143)
}

impl Exit {
    pub fn of(status: ExitStatus) -> Self {
        #[cfg(unix)]
        let signal = {
            use std::os::unix::process::ExitStatusExt;
            status.signal().map(|number| {
                let known = FAULTS.iter().find(|(_, known)| *known == number);
                known.map_or_else(
                    || format!("signal {number}"),
                    |(name, _)| (*name).to_owned(),
                )
            })
        };
        #[cfg(not(unix))]
        let signal = None;
        Self {
            signal,
            code: status.code().map(i64::from),
        }
    }

    /// The name and number of the signal if a fault ended the process.
    pub fn fault(&self) -> Option<(&str, Option<i32>)> {
        if let Some(signal) = &self.signal {
            let fault = FAULTS.iter().find(|(name, _)| name == signal)?;
            return Some((fault.0, cfg!(unix).then_some(fault.1)));
        }
        let code = self.code?;
        // Rust reports these as negative numbers and the backend as positive ones.
        let fault = WINDOWS_FAULTS.iter().find(|(known, _)| {
            code == i64::from(*known) || code == i64::from(known.cast_signed())
        })?;
        Some((fault.1, None))
    }

    pub fn has_failed(&self) -> bool {
        self.fault().is_some()
            || self.signal.is_none()
                && self
                    .code
                    .is_some_and(|code| !is_normal_termination_exit_code(code))
    }
}

/// The component of a program, as hexu-ui names and routes it.
pub fn component(process: &str) -> &'static str {
    let name = process.rsplit(['/', '\\']).next().unwrap_or_default();
    match name.strip_suffix(".exe").unwrap_or(name) {
        "hexu-paseo-plugin-compiler" | "plugin-compiler" => "plugin-compiler",
        "hexu-paseo-terminal-worker" | "terminal-worker" => "terminal-worker",
        "hexu-paseo-speech-worker" | "hexu-paseo-transcribe" | "speech-worker" => "speech-worker",
        "hexu-paseo-wasm" | "plugin" => "plugin",
        "hexu-parquet" => "hexu-parquet",
        "hexu-agent-freeze" => "hexu-agent-freeze",
        name if name.starts_with("hexu-paseo") => "hexu-paseo",
        _ => "hexu-server",
    }
}

#[derive(Clone, Debug, Default)]
pub struct Crash {
    pub process: String,
    pub pid: Option<u32>,
    /// A panic of this process. Otherwise `exit` says how the other one ended.
    pub is_panic: bool,
    pub exit: Exit,
    /// Empty for what `exit` says.
    pub message: String,
    pub location: String,
    pub thread: String,
    pub frames: Vec<String>,
    /// Of the process that crashed.
    pub version: String,
    pub plugin_id: String,
    pub uptime: u64,
    pub log_tail: Vec<String>,
}

impl Crash {
    fn kind(&self) -> &'static str {
        match (self.is_panic, self.exit.fault()) {
            (true, _) => "panic",
            (_, Some(_)) => "signal",
            _ => "exit",
        }
    }

    fn message(&self) -> String {
        let text = if self.message.is_empty() {
            let how = match (self.exit.fault(), self.exit.code) {
                (Some((signal, _)), _) => signal.to_owned(),
                (None, Some(code)) => format!("exit code {code}"),
                _ => "an unknown status".to_owned(),
            };
            let subject = if self.process == "plugin" && !self.plugin_id.is_empty() {
                format!("plugin {}", self.plugin_id)
            } else {
                self.process.clone()
            };
            format!("{subject} ended with {how}")
        } else {
            redact(&self.message)
        };
        clip(&text, MOST_MESSAGE).to_owned()
    }

    /// The same for each time and computer, and for versions that move the code to other lines.
    fn fingerprint(&self, component: &str) -> String {
        let signal = self.exit.fault().map_or("", |(name, _)| name);
        let code = self.exit.code.unwrap_or(0).to_string();
        let file = self.location.split(':').next().unwrap_or_default();
        let message = self.message.lines().next().map(essence).unwrap_or_default();
        let frames = self.frames.iter().take(4).map(|frame| {
            let name = frame.split(" at ").next().unwrap_or(frame);
            // Rust ends names with a hash that differs for each build.
            let end = name
                .rfind("::h")
                .filter(|at| name.len() - at == 19)
                .unwrap_or(name.len());
            essence(&name[..end])
        });
        let parts = [
            component,
            &self.process,
            &self.plugin_id,
            self.kind(),
            signal,
            &code,
            file,
            &message,
        ];
        let mut hash = 0xcbf2_9ce4_8422_2325_u64;
        for part in parts.into_iter().map(str::to_owned).chain(frames) {
            for byte in part.bytes().chain([0xff]) {
                hash = (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
            }
        }
        format!("{hash:016x}")
    }

    /// Writes the record, or counts the crash if there is one already.
    pub fn save(&self, dir: &Path) -> io::Result<PathBuf> {
        static WRITING: Mutex<()> = Mutex::new(());
        let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
        let component = component(&self.process);
        let fingerprint = self.fingerprint(component);
        let path = dir.join(format!("{component}-{fingerprint}.json"));
        let old: Value = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |time| time.as_secs());
        let mut times: Vec<u64> = old["times"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_u64)
            .collect();
        times.push(now);
        times.drain(..times.len().saturating_sub(MOST_TIMES));
        let count = old["count"]
            .as_u64()
            .unwrap_or(0)
            .saturating_add(1)
            .min(u32::MAX.into());
        let fault = self.exit.fault();
        let record = json!({
            "component": component,
            "process": self.process,
            "pid": self.pid,
            "kind": self.kind(),
            "message": self.message(),
            "location": self.location,
            "thread": self.thread,
            "frames": self.frames.iter().take(MOST_FRAMES).map(|frame| redact(frame)).collect::<Vec<_>>(),
            "signal": fault.map(|(name, _)| name),
            "signalNumber": fault.and_then(|(_, number)| number),
            "exitCode": self.exit.code,
            "pluginId": (!self.plugin_id.is_empty()).then_some(&self.plugin_id),
            "version": self.version,
            "serverTag": TAG,
            "system": format!("{} {}", env::consts::OS, env::consts::ARCH),
            "uptimeSeconds": self.uptime,
            "timestamp": now,
            "logTail": log_tail(&self.log_tail),
            "fingerprint": fingerprint,
            "ended": true,
            "times": times,
            "count": count,
        });
        private_dir(dir)?;
        // Temporary files have mode 0600.
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        file.write_all(&serde_json::to_vec_pretty(&record)?)?;
        file.persist(&path)?;
        prune(dir);
        Ok(path)
    }

    pub fn report(&self) {
        let Some(dir) = directory() else { return };
        match self.save(&dir) {
            Ok(path) => {
                let name = path.file_name().unwrap_or_default().display().to_string();
                eprintln!("hexu-server: {}; crash record {name}", self.message());
            }
            Err(error) => eprintln!("hexu-server: cannot write a crash record: {error}"),
        }
    }
}

/// `None` without a known home folder.
pub fn directory() -> Option<PathBuf> {
    let home = match env::var_os("HEXU_HOME").filter(|dir| !dir.is_empty()) {
        Some(dir) => match Path::new(&dir).strip_prefix("~") {
            Ok(inside) => env::home_dir()?.join(inside),
            Err(_) => dir.into(),
        },
        None => env::home_dir()?.join(".hexu"),
    };
    Some(home.join("crashes")).filter(|dir| dir.is_absolute())
}

fn private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

fn prune(dir: &Path) {
    let files = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path());
    let mut records: Vec<_> = files
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "json")
        })
        .filter_map(|path| Some((fs::metadata(&path).ok()?.modified().ok()?, path)))
        .collect();
    records.sort();
    let old = records.len().saturating_sub(MOST_RECORDS);
    for (_, path) in records.drain(..old) {
        let _ = fs::remove_file(path);
    }
}

/// Records panics of this process in addition to printing them.
pub fn install() {
    install_hook(directory());
}

fn install_hook(dir: Option<PathBuf>) {
    let started = Instant::now();
    let before = panic::take_hook();
    panic::set_hook(Box::new(move |info| {
        before(info);
        let Some(dir) = &dir else { return };
        let crash = Crash {
            process: "hexu-server".into(),
            pid: Some(std::process::id()),
            is_panic: true,
            message: info
                .payload_as_str()
                .unwrap_or("The panic has no message")
                .into(),
            location: info
                .location()
                .map(|at| redact(&at.to_string()))
                .unwrap_or_default(),
            thread: std::thread::current().name().unwrap_or("unnamed").into(),
            frames: frames(&Backtrace::force_capture().to_string()),
            version: env!("CARGO_PKG_VERSION").into(),
            uptime: started.elapsed().as_secs(),
            ..Crash::default()
        };
        if let Err(error) = crash.save(dir) {
            let _ = writeln!(
                io::stderr(),
                "hexu-server: cannot write a crash record: {error}"
            );
        }
    }));
}

/// The frames of a backtrace as `name at file:line:column`, without those of the panic itself.
fn frames(trace: &str) -> Vec<String> {
    let mut frames: Vec<String> = Vec::new();
    for line in trace.lines().map(str::trim) {
        if let Some(place) = line.strip_prefix("at ") {
            if let Some(frame) = frames.last_mut() {
                frame.push_str(" at ");
                frame.push_str(place);
            }
        } else if let Some((number, name)) = line.split_once(": ")
            && number.bytes().all(|b| b.is_ascii_digit())
        {
            frames.push(name.to_owned());
        }
    }
    if let Some(end) = frames
        .iter()
        .position(|frame| frame.contains("__rust_end_short_backtrace"))
    {
        let is_report = |frame: &&String| {
            [
                "std::panicking::",
                "__rustc::",
                "core::panicking::",
                "core::option::",
                "core::result::",
            ]
            .iter()
            .any(|start| frame.starts_with(start))
        };
        let reports = frames[end + 1..].iter().take_while(is_report).count();
        frames.drain(..=end + reports);
    }
    if let Some(start) = frames
        .iter()
        .position(|frame| frame.contains("__rust_begin_short_backtrace"))
    {
        frames.truncate(start);
    }
    frames.retain(|frame| !frame.contains("<unknown>"));
    frames
}

/// A text without numbers and quoted parts, which differ from time to time.
fn essence(text: &str) -> String {
    let mut out = String::new();
    let mut quote = None;
    let mut last = ' ';
    for c in text.chars() {
        match quote {
            Some(open) if c == open => quote = None,
            Some(_) => {}
            // An apostrophe within a word is not a quote.
            None if matches!(c, '"' | '`') || c == '\'' && !last.is_alphanumeric() => {
                quote = Some(c)
            }
            None if c.is_ascii_digit() => {
                if !out.ends_with('#') {
                    out.push('#');
                }
            }
            None => out.push(c),
        }
        last = c;
    }
    out
}

fn clip(text: &str, most: usize) -> &str {
    text.char_indices()
        .nth(most)
        .map_or(text, |(end, _)| &text[..end])
}

/// The last lines of a log, redacted. Entries of the daemon are reduced to what tells about a crash.
fn log_tail(lines: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_key = false;
    for line in lines {
        if line.contains("-----BEGIN ") {
            in_key = true;
            out.push("<secret>".to_owned());
        }
        if !in_key {
            let text = match serde_json::from_str::<Value>(line) {
                Ok(entry) if entry.is_object() => summary(&entry),
                _ => line.clone(),
            };
            let text = text
                .lines()
                .map(|line| clip(&redact(line), MOST_LINE).to_owned());
            out.extend(text.filter(|line| !line.trim().is_empty()));
        }
        if line.contains("-----END ") {
            in_key = false;
        }
    }
    out.drain(..out.len().saturating_sub(MOST_LINES));
    out
}

fn summary(entry: &Value) -> String {
    let text = |value: &Value| match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    };
    let err = &entry["err"];
    let (message, stack) = (text(&err["message"]), text(&err["stack"]));
    let mut out = [
        "time",
        "level",
        "name",
        "module",
        "component",
        "msg",
        "code",
        "signal",
    ]
    .map(|name| text(&entry[name]))
    .into_iter()
    .filter(|text| !text.is_empty())
    .collect::<Vec<_>>()
    .join(" ");
    for part in [
        if stack.contains(&message) {
            String::new()
        } else {
            message
        },
        stack,
        text(&entry["stderr"]),
    ] {
        if !part.is_empty() {
            out.push('\n');
            out.push_str(&part.lines().take(12).collect::<Vec<_>>().join("\n"));
        }
    }
    out
}

const SECRET: &str = "<secret>";
const SECRET_NAMES: [&str; 12] = [
    "password",
    "passwd",
    "passphrase",
    "secret",
    "apikey",
    "credential",
    "authorization",
    "cookie",
    "privatekey",
    "accesskey",
    "token",
    "pairing",
];
const TOKEN_PREFIXES: [&str; 22] = [
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "glpat-",
    "sk-",
    "sk_live_",
    "sk_test_",
    "rk_live_",
    "pk_live_",
    "xox",
    "AKIA",
    "ASIA",
    "AIza",
    "npm_",
    "hf_",
    "pypi-",
    "ya29.",
    "eyJ",
    "-----BEGIN",
];

/// `text` without home folders, secrets, mail addresses, and what links carry besides their path.
pub fn redact(text: &str) -> String {
    let text = without_homes(text);
    let mut out = String::with_capacity(text.len());
    let (mut expects, mut named) = (false, false);
    let mut rest = text.as_str();
    while let Some(first) = rest.chars().next() {
        let is_edge = |c: char| c.is_whitespace() || "\"'`,;()[]{}<>\\".contains(c);
        if is_edge(first) {
            if matches!(first, ',' | ';' | '{' | '}' | '\n') {
                (expects, named) = (false, false);
            }
            out.push(first);
            rest = &rest[first.len_utf8()..];
            continue;
        }
        let (word, after) = rest.split_at(rest.find(is_edge).unwrap_or(rest.len()));
        rest = after;
        if matches!(word, ":" | "=") {
            expects |= named;
            named = false;
            out.push_str(word);
        } else if is_scheme(word) {
            expects = true;
            out.push_str(word);
        } else if expects {
            (expects, named) = (false, false);
            out.push_str(SECRET);
        } else {
            named = is_secret_name(word);
            expects = named && word.starts_with("--") && !word.contains('=');
            expects |= redact_word(word, &mut out);
        }
    }
    out
}

/// Words that a credential follows.
fn is_scheme(word: &str) -> bool {
    word.eq_ignore_ascii_case("bearer") || word.eq_ignore_ascii_case("basic")
}

fn is_secret_name(name: &str) -> bool {
    let name: String = name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    SECRET_NAMES.iter().any(|secret| name.contains(secret))
}

/// Returns whether the next word is the secret that this one names.
fn redact_word(word: &str, out: &mut String) -> bool {
    if let Some(at) = word.find("://") {
        let start = word[..at]
            .rfind(|c: char| !c.is_ascii_alphanumeric() && c != '+')
            .map_or(0, |at| at + 1);
        out.push_str(&word[..start]);
        out.push_str(&redact_link(&word[start..at], &word[at + 3..]));
        return false;
    }
    if let Some((name, value)) = word.split_once(['=', ':'])
        && !value.starts_with(':')
    {
        out.push_str(&word[..=name.len()]);
        let is_secret = is_secret_name(name);
        if value.is_empty() {
            return is_secret;
        }
        out.push_str(if is_secret || is_token(value) {
            SECRET
        } else {
            value
        });
        return false;
    }
    let is_mail = word.split_once('@').is_some_and(|(name, host)| {
        !name.is_empty()
            && !word.contains('/')
            && host.contains('.')
            && host.starts_with(|c: char| c.is_ascii_alphabetic())
    });
    out.push_str(if is_token(word) {
        SECRET
    } else if is_mail {
        "<email>"
    } else {
        word
    });
    false
}

/// A pairing link is a secret as a whole. Others can carry one before the host or after the path.
fn redact_link(scheme: &str, rest: &str) -> String {
    let is_web = ["http", "https", "ws", "wss", "file"]
        .iter()
        .any(|known| scheme.eq_ignore_ascii_case(known));
    if !is_web {
        return format!("{scheme}://{SECRET}");
    }
    let end = rest.find(['?', '#']).unwrap_or(rest.len());
    let (place, query) = rest.split_at(end);
    let (host, path) = place.split_at(place.find('/').unwrap_or(place.len()));
    let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
    let path: Vec<&str> = path
        .split('/')
        .map(|part| if is_token(part) { SECRET } else { part })
        .collect();
    let query = if query.is_empty() {
        String::new()
    } else {
        format!("{}{SECRET}", &query[..1])
    };
    format!("{scheme}://{host}{}{query}", path.join("/"))
}

fn is_token(word: &str) -> bool {
    if word.len() >= 12 && TOKEN_PREFIXES.iter().any(|prefix| word.starts_with(prefix)) {
        return true;
    }
    let count = |is: fn(&u8) -> bool| word.bytes().filter(is).count();
    let digits = count(u8::is_ascii_digit);
    let is_plain = word
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"-_+=".contains(&b));
    let is_base64 = word.len() >= 40
        && !word.starts_with('/')
        && count(u8::is_ascii_uppercase) >= 4
        && count(u8::is_ascii_lowercase) >= 4
        && word
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_+=/".contains(&b));
    digits >= 4 && digits < word.len() && (word.len() >= 24 && is_plain || is_base64)
}

fn without_homes(text: &str) -> String {
    let mut text = text.to_owned();
    if let Some(home) = env::home_dir().and_then(|home| home.to_str().map(str::to_owned))
        && home.len() > 1
    {
        text = text.replace(&home, "~");
    }
    for root in ["/home/", "/Users/", "\\Users\\", "\\\\Users\\\\"] {
        let mut out = String::with_capacity(text.len());
        let mut rest = text.as_str();
        while let Some(at) = rest.find(root) {
            let name = &rest[at + root.len()..];
            let end = name
                .find(|c: char| "/\\\"'`:,;()<>\n".contains(c))
                .unwrap_or(name.len());
            // A name can have spaces only if the path goes on after it.
            let goes_on = root != "/home/" && name[end..].starts_with(['/', '\\']);
            let end = if goes_on {
                end
            } else {
                name[..end].find(' ').unwrap_or(end)
            };
            let before = &rest[..at];
            let drive = before.len() >= 2
                && before.ends_with(':')
                && before.as_bytes()[before.len() - 2].is_ascii_alphabetic();
            out.push_str(if drive {
                &before[..before.len() - 2]
            } else {
                before
            });
            out.push('~');
            rest = &name[end..];
        }
        out.push_str(rest);
        text = out;
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn records(dir: &Path) -> Vec<Value> {
        let files = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path());
        files
            .map(|path| serde_json::from_slice(&fs::read(path).unwrap()).unwrap())
            .collect()
    }

    fn exit(signal: Option<&str>, code: Option<i64>) -> Exit {
        Exit {
            signal: signal.map(str::to_owned),
            code,
        }
    }

    #[test]
    fn a_panic_leaves_one_private_record() {
        const DIR: &str = "HEXU_TEST_CRASH_DIR";
        if let Some(dir) = env::var_os(DIR) {
            install_hook(Some(dir.into()));
            panic!("no route 7 for token=hunter2 in /home/ada/work");
        }
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("new/crashes");
        for _ in 0..2 {
            let child = Command::new(env::current_exe().unwrap())
                .args(["--exact", "crash::tests::a_panic_leaves_one_private_record"])
                .env(DIR, &dir)
                .output()
                .unwrap();
            assert!(!child.status.success(), "{child:?}");
        }
        let all = records(&dir);
        let [record] = all.as_slice() else {
            panic!("{all:?}")
        };
        assert_eq!(record["component"], "hexu-server");
        assert_eq!(record["process"], "hexu-server");
        assert_eq!(record["kind"], "panic");
        assert_eq!(record["message"], "no route 7 for token=<secret> in ~/work");
        assert!(
            record["location"].as_str().unwrap().contains("crash.rs:"),
            "{record}"
        );
        assert_eq!(
            record["thread"],
            "crash::tests::a_panic_leaves_one_private_record"
        );
        assert_eq!(record["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(
            record["system"],
            format!("{} {}", env::consts::OS, env::consts::ARCH)
        );
        assert!(record["pid"].as_u64().is_some() && record["timestamp"].as_u64().is_some());
        let frames = record["frames"].to_string();
        assert!(
            frames.contains("a_panic_leaves_one_private_record"),
            "{frames}"
        );
        assert!(!frames.contains("panicking"), "{frames}");
        assert_eq!(
            (&record["count"], record["times"].as_array().unwrap().len()),
            (&json!(2), 2)
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
            let file = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
            assert_eq!((mode(&file), mode(&dir)), (0o600, 0o700));
        }
    }

    #[test]
    fn a_fault_of_a_child_is_recorded_with_its_log() {
        let dir = tempfile::tempdir().unwrap();
        let crash = Crash {
            process: "hexu-paseo-plugin-compiler".into(),
            pid: Some(42),
            exit: exit(Some("SIGSEGV"), None),
            version: "0.23.3".into(),
            plugin_id: "alias".into(),
            uptime: 9,
            log_tail: vec![
                r#"{"time":1,"level":30,"msg":"Compiling","cwd":"/srv/private","hostname":"box"}"#
                    .into(),
                "panic: bad object at 0x10".into(),
                "-----BEGIN OPENSSH PRIVATE KEY-----".into(),
                "b3BlbnNzaC1rZXktdjEAAAAA".into(),
                "-----END OPENSSH PRIVATE KEY-----".into(),
                "the end".into(),
            ],
            ..Crash::default()
        };
        crash.save(dir.path()).unwrap();
        Crash {
            pid: Some(43),
            uptime: 1,
            ..crash.clone()
        }
        .save(dir.path())
        .unwrap();
        let all = records(dir.path());
        let [record] = all.as_slice() else {
            panic!("{all:?}")
        };
        assert_eq!(record["component"], "plugin-compiler");
        assert_eq!(record["kind"], "signal");
        assert_eq!(record["signal"], "SIGSEGV");
        assert_eq!(
            record["signalNumber"],
            if cfg!(unix) { json!(11) } else { Value::Null }
        );
        assert_eq!(record["exitCode"], Value::Null);
        assert_eq!(record["pluginId"], "alias");
        assert_eq!(
            record["message"],
            "hexu-paseo-plugin-compiler ended with SIGSEGV"
        );
        assert_eq!(
            record["logTail"],
            json!([
                "1 30 Compiling",
                "panic: bad object at 0x10",
                "<secret>",
                "the end"
            ])
        );
        assert_eq!((&record["pid"], &record["count"]), (&json!(43), &json!(2)));
        Crash {
            exit: exit(Some("SIGABRT"), None),
            ..crash.clone()
        }
        .save(dir.path())
        .unwrap();
        Crash {
            plugin_id: "manager".into(),
            ..crash
        }
        .save(dir.path())
        .unwrap();
        assert_eq!(records(dir.path()).len(), 3);
    }

    #[test]
    fn only_faults_and_failures_count() {
        for (name, number) in FAULTS {
            let status = exit(Some(name), None);
            assert_eq!(status.fault(), Some((name, cfg!(unix).then_some(number))));
            assert!(status.has_failed());
        }
        for quiet in ["SIGTERM", "SIGINT", "SIGKILL", "SIGHUP", "signal 9"] {
            assert!(!exit(Some(quiet), None).has_failed(), "{quiet}");
        }
        assert!(!exit(None, Some(0)).has_failed() && !exit(None, None).has_failed());
        assert!(exit(None, Some(3)).has_failed() && exit(None, Some(3)).fault().is_none());
        for code in [0xC000_0005_i64, -1_073_741_819] {
            assert_eq!(
                exit(None, Some(code)).fault(),
                Some(("STATUS_ACCESS_VIOLATION", None))
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn reads_the_signal_of_a_real_process() {
        let run = |script: &str| {
            Exit::of(
                Command::new("/bin/sh")
                    .args(["-c", script])
                    .status()
                    .unwrap(),
            )
        };
        assert_eq!(run("kill -SEGV $$").fault(), Some(("SIGSEGV", Some(11))));
        assert!(!run("kill -TERM $$").has_failed());
        assert_eq!(run("exit 7"), exit(None, Some(7)));
    }

    #[test]
    fn programs_belong_to_components() {
        for (process, expected) in [
            ("hexu-server", "hexu-server"),
            ("hexu-paseo-daemon", "hexu-paseo"),
            ("/opt/hexu/hexu-paseo-worker", "hexu-paseo"),
            ("hexu-paseo", "hexu-paseo"),
            (r"C:\hexu\hexu-paseo-plugin-compiler.exe", "plugin-compiler"),
            ("hexu-paseo-terminal-worker", "terminal-worker"),
            ("hexu-paseo-speech-worker", "speech-worker"),
            ("hexu-paseo-wasm", "plugin"),
            ("plugin", "plugin"),
            ("hexu-parquet", "hexu-parquet"),
            ("hexu-agent-freeze", "hexu-agent-freeze"),
        ] {
            assert_eq!(component(process), expected, "{process}");
        }
    }

    #[test]
    fn private_things_are_taken_out() {
        for (text, expected) in [
            ("open /home/ada/a b/c.txt", "open ~/a b/c.txt"),
            ("at /Users/Ada Lovelace/x.js:1:2", "at ~/x.js:1:2"),
            (r"in C:\Users\ada\hexu", r"in ~\hexu"),
            ("home is /home/ada now", "home is ~ now"),
            (
                "Authorization: Bearer abc.def",
                "Authorization: Bearer <secret>",
            ),
            (
                r#"{"password":"hunter2","port":1}"#,
                r#"{"password":"<secret>","port":1}"#,
            ),
            (
                "API_KEY=abc --token xyz ok",
                "API_KEY=<secret> --token <secret> ok",
            ),
            ("used ghp_0123456789abcdef", "used <secret>"),
            ("key 9f86d081884c7d659a2feaa0c55ad015", "key <secret>"),
            ("mail ada@example.org", "mail <email>"),
            ("open hexu://pair?offer=abc now", "open hexu://<secret> now"),
            (
                "url=https://me:pw@app.example.org/a#offer=abc",
                "url=https://app.example.org/a#<secret>",
            ),
            (
                "GET http://127.0.0.1:6767/api/health",
                "GET http://127.0.0.1:6767/api/health",
            ),
        ] {
            assert_eq!(redact(text), expected);
        }
        for text in [
            "thread 'main' panicked at src/gateway.rs:12:3",
            "hexu_server::gateway::run at ./src/gateway.rs:90:5",
            "node_modules/@getpaseo/server/dist/run.js:7:1 at 0x7f00",
            "/opt/hexu/paseo-0.23.3-porffor-linux-x64/hexu-paseo-worker",
            "2027-01-01T15:22:44.017Z info Worker exited",
        ] {
            assert_eq!(redact(text), text);
        }
    }

    #[test]
    fn a_new_version_and_other_numbers_keep_the_fingerprint() {
        let crash = Crash {
            process: "hexu-server".into(),
            is_panic: true,
            message: "index 12 of `abc`".into(),
            location: "src/gateway.rs:10:2".into(),
            frames: vec![
                "hexu_server::gateway::run::h0123456789abcdef at src/gateway.rs:10:2".into(),
            ],
            ..Crash::default()
        };
        let next = Crash {
            message: "index 7 of `x`".into(),
            location: "src/gateway.rs:99:2".into(),
            frames: vec![
                "hexu_server::gateway::run::hfedcba9876543210 at src/gateway.rs:99:2".into(),
            ],
            version: "9".into(),
            ..crash.clone()
        };
        assert_eq!(
            crash.fingerprint("hexu-server"),
            next.fingerprint("hexu-server")
        );
        let other = Crash {
            location: "src/server.rs:10:2".into(),
            ..crash.clone()
        };
        assert_ne!(
            crash.fingerprint("hexu-server"),
            other.fingerprint("hexu-server")
        );
    }

    #[test]
    fn old_records_make_room() {
        let dir = tempfile::tempdir().unwrap();
        for at in 0..MOST_RECORDS + 3 {
            let process = format!("program{}", "x".repeat(at));
            Crash {
                process,
                exit: exit(None, Some(1)),
                ..Crash::default()
            }
            .save(dir.path())
            .unwrap();
        }
        assert_eq!(records(dir.path()).len(), MOST_RECORDS);
    }

    #[test]
    fn normal_termination_exit_codes_are_not_classified_as_crashes() {
        for code in [0_i64, 3_221_225_786, -1_073_741_510, 130, 143] {
            let ex = exit(None, Some(code));
            assert!(!ex.has_failed(), "exit code {code} must not be a crash");
        }
        assert!(exit(None, Some(1)).has_failed());
        assert!(exit(None, Some(0xC000_0005)).has_failed());
        assert!(exit(None, Some(-1_073_741_819)).has_failed());

        let plugin_crash = Crash {
            process: "plugin".into(),
            plugin_id: "subscriptions".into(),
            exit: exit(None, Some(2)),
            ..Crash::default()
        };
        assert_eq!(plugin_crash.message(), "plugin subscriptions ended with exit code 2");
    }
}
