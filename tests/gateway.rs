#![cfg(unix)]

use rustix::process::{Pid, Signal, kill_process, test_kill_process};
use std::{
    fs, net::SocketAddr, os::unix::fs::PermissionsExt, path::Path, process::Stdio, time::Duration,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream, UnixListener, UnixStream},
    process::{Child, Command},
    time::{sleep, timeout},
};

const LIMIT: Duration = Duration::from_secs(5);
const SERVER: &str = env!("CARGO_BIN_EXE_hexu-server");

fn handover_header<'a>(req: &'a str, name: &str) -> &'a str {
    req.lines()
        .filter_map(|line| line.split_once(": "))
        .find(|(header, _)| header.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim())
        .unwrap()
}

fn mock_handover_ack(req: &str, response: &str) -> String {
    let flag = if response.contains(r#"{"activated":true}"#) {
        "activated"
    } else if response.contains(r#"{"quiesced":true}"#) {
        "quiesced"
    } else {
        return response.to_owned();
    };
    let epoch: u64 = handover_header(req, "X-Hexu-Handover-Epoch")
        .parse()
        .unwrap();
    let candidate = handover_header(req, "X-Hexu-Handover-Candidate");
    let predecessor: u64 = handover_header(req, "X-Hexu-Handover-Predecessor-Cas")
        .parse()
        .unwrap();
    let ack = serde_json::json!({
        flag: true,
        "handoverEpoch": epoch,
        "candidateId": candidate,
        "predecessorCasVersion": predecessor,
        "casVersion": predecessor + 1,
    });
    format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{ack}")
}

fn script(path: &Path, code: &str) {
    fs::write(path, format!("#!/bin/sh\n{code}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn command(dir: &Path) -> Command {
    let bin = dir.join("hexu-server");
    if !bin.exists() && fs::hard_link(SERVER, &bin).is_err() {
        fs::copy(SERVER, &bin).unwrap();
    }
    let mut cmd = Command::new(bin);
    cmd.env_clear()
        .current_dir(dir)
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .kill_on_drop(true);
    cmd
}

#[tokio::test]
async fn cli_exec_preserves_pid_arguments_stdio_and_status() {
    let dir = tempfile::tempdir().unwrap();
    script(
        &dir.path().join("hexu-paseo"),
        r#"
echo "$$|$1|$2|$3"
echo passthrough >&2
exit 42"#,
    );
    for args in [
        ["daemon", "start", "--json"],
        ["daemon", "status", "--json"],
        ["agent", "send", "a b"],
        ["daemon", "status", "--help"],
    ] {
        let child = command(dir.path())
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id().unwrap();
        let output = child.wait_with_output().await.unwrap();
        assert_eq!(output.status.code(), Some(42));
        assert_eq!(
            output.stdout,
            format!("{pid}|{}\n", args.join("|")).as_bytes()
        );
        assert_eq!(output.stderr, b"passthrough\n");
    }
}

#[tokio::test]
async fn version_distinguishes_the_gateway_release_from_the_backend_alias() {
    let dir = tempfile::tempdir().unwrap();
    let backend = dir.path().join("hexu-paseo");
    script(&backend, "test \"$1\" = --version && echo 0.23.3");
    let gateway = command(dir.path()).arg("--version").output().await.unwrap();
    let tag = option_env!("HEXU_SERVER_RELEASE_TAG").filter(|tag| !tag.is_empty());
    assert!(gateway.status.success(), "{gateway:?}");
    assert_eq!(String::from_utf8_lossy(&gateway.stdout).trim(), tag.unwrap_or("0.23.3"));

    let alias = dir.path().join("paseo");
    std::os::unix::fs::symlink("hexu-server", &alias).unwrap();
    let alias_output = Command::new(alias).arg("--version").env_clear().output().await.unwrap();
    assert!(alias_output.status.success(), "{alias_output:?}");
    assert_eq!(alias_output.stdout, b"0.23.3\n");

    script(&backend, "echo 'backend could not start' >&2; exit 42");
    let failure = command(dir.path()).arg("--version").output().await.unwrap();
    assert_eq!(failure.status.code(), Some(42));
    assert!(failure.stdout.is_empty(), "{failure:?}");
    assert_eq!(failure.stderr, b"backend could not start\n");
}

#[tokio::test]
async fn foreground_help_describes_the_gateway_without_a_backend() {
    let dir = tempfile::tempdir().unwrap();
    for command_name in ["daemon run", "serve"] {
        for flag in ["--help", "-h"] {
            let output = command(dir.path())
                .args(command_name.split_whitespace())
                .arg(flag)
                .output()
                .await
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            assert!(output.stderr.is_empty(), "{output:?}");
            let help = String::from_utf8(output.stdout).unwrap();
            assert!(help.contains(&format!("hexu-server {command_name} [options]")));
            for option in ["--home", "--listen", "--port", "PASEO_LISTEN", "daemon.listen"] {
                assert!(help.contains(option), "{help}");
            }
        }
    }
}

#[tokio::test]
async fn a_linked_server_runs_the_programs_beside_its_target() {
    let dir = tempfile::tempdir().unwrap();
    script(&dir.path().join("hexu-paseo"), "echo \"cli $1\"");
    drop(command(dir.path()));
    let bin = dir.path().join("bin");
    fs::create_dir(&bin).unwrap();
    let link = bin.join("hexu-server");
    std::os::unix::fs::symlink("../hexu-server", &link).unwrap();
    let output = Command::new(link)
        .arg("pair")
        .env_clear()
        .env("HOME", dir.path())
        .output()
        .await
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert_eq!(output.stdout, b"cli pair\n");
}

struct Server {
    child: Child,
    home: TempDir,
    public: SocketAddr,
    backend: TcpListener,
}

async fn read(path: &Path) -> String {
    timeout(LIMIT, async {
        loop {
            if let Ok(text) = fs::read_to_string(path)
                && !text.is_empty()
            {
                return text.trim().to_owned();
            }
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap()
}

impl Server {
    async fn start() -> Self {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path();
        let backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let private = backend.local_addr().unwrap();
        fs::write(
            dir.join("config.json"),
            r#"{"daemon":{"listen":"127.0.0.1:0"}}"#,
        )
        .unwrap();
        // The shell plays only the supervisor. Keep the TCP peer in this test
        // so we can control when it answers health checks and closes each half.
        script(
            &dir.join("hexu-paseo-daemon"),
            r#"
trap '/bin/cat replacement > "$HEXU_GATEWAY_PORT_FILE"; echo reload > reloaded' HUP
trap 'echo stopped > stopped; exit 0' TERM
echo $$ > supervisor
echo "$PRIVATE" > "$HEXU_GATEWAY_PORT_FILE"
echo "$HEXU_SERVER_RELEASE_TAG" > release-tag
echo "$HEXU_GATEWAY_LISTEN" > public
while kill -0 "$HEXU_GATEWAY_PID" 2>/dev/null; do /bin/sleep 0.05; done
"#,
        );
        let child = command(dir)
            .args(["daemon", "run", "--home"])
            .arg(dir)
            .env("PRIVATE", private.port().to_string())
            .env("HEXU_SERVER_RELEASE_TAG", "not-the-build-tag")
            .spawn()
            .unwrap();
        let public = read(&dir.join("public")).await.parse().unwrap();
        assert_ne!(private, public);
        assert_eq!(
            read(&dir.join("release-tag")).await,
            option_env!("HEXU_SERVER_RELEASE_TAG").unwrap_or_default()
        );
        Self {
            child,
            home,
            public,
            backend,
        }
    }

    async fn ready(&self) {
        let (mut socket, _) = timeout(LIMIT, self.backend.accept())
            .await
            .unwrap()
            .unwrap();
        let request = b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
        let mut got = vec![0; request.len()];
        socket.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, request);
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
    }

    fn signal(&self, signal: Signal) {
        kill_process(
            Pid::from_raw(self.child.id().unwrap() as i32).unwrap(),
            signal,
        )
        .unwrap();
    }

    async fn supervisor(&self) -> Pid {
        Pid::from_raw(
            read(&self.home.path().join("supervisor"))
                .await
                .parse()
                .unwrap(),
        )
        .unwrap()
    }

    async fn stop(mut self, signal: Signal) {
        let supervisor = self.supervisor().await;
        self.signal(signal);
        assert!(
            timeout(LIMIT, self.child.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
        assert_eq!(read(&self.home.path().join("stopped")).await, "stopped");
        assert_eq!(test_kill_process(supervisor), Err(rustix::io::Errno::SRCH));
    }
}

#[tokio::test]
async fn readiness_upgrade_binary_half_close_and_reload() {
    let server = Server::start().await;
    timeout(LIMIT, async {
        let mut client = TcpStream::connect(server.public).await.unwrap();
        let request = b"GET /ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n";
        let response = b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n";
        client.write_all(request).await.unwrap();
        server.ready().await;
        let (mut peer, _) = server.backend.accept().await.unwrap();
        let mut got = vec![0; request.len()];
        peer.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, request);
        peer.write_all(response).await.unwrap();
        let mut got = vec![0; response.len()];
        client.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, response);
        // Masked binary frame, then a half-close. The response must still arrive.
        let frame = [0x82,0x83,1,2,3,4,0,0xff,0x80];
        client.write_all(&frame).await.unwrap();
        client.shutdown().await.unwrap();
        let mut data = Vec::new();
        peer.read_to_end(&mut data).await.unwrap();
        assert_eq!(data, frame);
        let response = [0x82,3,1,0xfd,0x83];
        peer.write_all(&response).await.unwrap();
        peer.shutdown().await.unwrap();
        data.clear();
        client.read_to_end(&mut data).await.unwrap();
        assert_eq!(data, response);
        let replacement = TcpListener::bind("127.0.0.1:0").await.unwrap();
        fs::write(server.home.path().join("replacement"), replacement.local_addr().unwrap().port().to_string()).unwrap();
        server.signal(Signal::HUP);
        assert_eq!(read(&server.home.path().join("reloaded")).await, "reload");
        let mut client = TcpStream::connect(server.public).await.unwrap();
        let (mut worker, _) = replacement.accept().await.unwrap();
        let health = b"GET /health HTTP/1.0\r\n\r\n";
        client.write_all(health).await.unwrap();
        let mut got = vec![0; health.len()];
        worker.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, health);
    }).await.unwrap();
    server.stop(Signal::TERM).await;
}

#[tokio::test]
async fn concurrent_large_streams_and_backpressure() {
    let server = Server::start().await;
    server.ready().await;
    timeout(Duration::from_secs(15), async {
        let mut jobs = tokio::task::JoinSet::new();
        for id in 0..12 {
            let mut client = TcpStream::connect(server.public).await.unwrap();
            let (mut backend, _) = server.backend.accept().await.unwrap();
            jobs.spawn(async move {
                let data = vec![id; 1024 * 1024 + 7];
                let (mut reader, mut writer) = client.split();
                let (mut input, mut output) = backend.split();
                let mut received = Vec::new();
                tokio::join!(
                    async {
                        writer.write_all(&data).await.unwrap();
                        writer.shutdown().await.unwrap();
                    },
                    async {
                        tokio::io::copy(&mut input, &mut output).await.unwrap();
                        output.shutdown().await.unwrap();
                    },
                    async {
                        reader.read_to_end(&mut received).await.unwrap();
                    }
                );
                assert_eq!(data, received);
            });
        }
        jobs.join_all().await;
    })
    .await
    .unwrap();
    server.stop(Signal::INT).await;
}

#[tokio::test]
async fn crash_during_readiness_is_propagated() {
    let mut server = Server::start().await;
    kill_process(server.supervisor().await, Signal::KILL).unwrap();
    let status = timeout(LIMIT, server.child.wait()).await.unwrap().unwrap();
    assert_eq!(status.code(), Some(137));
    assert!(TcpStream::connect(server.public).await.is_err());
}

/// The crash records, once the server has ended.
fn crashes(home: &Path) -> Vec<serde_json::Value> {
    let files = fs::read_dir(home.join("crashes")).into_iter().flatten();
    files
        .map(|entry| serde_json::from_slice(&fs::read(entry.unwrap().path()).unwrap()).unwrap())
        .collect()
}

#[tokio::test]
async fn a_fault_of_the_backend_leaves_a_record() {
    let mut server = Server::start().await;
    server.ready().await;
    drop(TcpStream::connect(server.public).await.unwrap());
    let pid = server.supervisor().await;
    // The worker says why before the supervisor goes too.
    fs::write(
        server.home.path().join("daemon.log"),
        concat!(
            r#"{"pid":7,"daemonVersion":"0.23.3","msg":"Hello"}"#,
            "\nbad object, token=hunter2\n",
            r#"{"name":"DaemonRunner","msg":"Worker exited","code":null,"signal":"SIGSEGV"}"#,
            "\n"
        ),
    )
    .unwrap();
    kill_process(pid, Signal::ABORT).unwrap();
    let status = timeout(LIMIT, server.child.wait()).await.unwrap().unwrap();
    assert_eq!(status.code(), Some(134));
    let mut records = crashes(server.home.path());
    records.sort_by_key(|record| record["process"].to_string());
    let [supervisor, worker] = records.as_slice() else {
        panic!("{records:?}")
    };
    assert_eq!(supervisor["process"], "hexu-paseo-daemon");
    assert_eq!(supervisor["signal"], "SIGABRT");
    assert_eq!(supervisor["pid"], pid.as_raw_nonzero().get());
    assert_eq!(worker["process"], "hexu-paseo-worker");
    assert_eq!((&worker["signal"], &worker["version"]), (&"SIGSEGV".into(), &"0.23.3".into()));
    for record in &records {
        assert_eq!(record["component"], "hexu-paseo");
        let log = record["logTail"].to_string();
        assert!(log.contains("bad object, token=<secret>"), "{log}");
    }
}

#[tokio::test]
async fn a_requested_stop_leaves_no_record() {
    let mut server = Server::start().await;
    server.ready().await;
    drop(TcpStream::connect(server.public).await.unwrap());
    server.signal(Signal::TERM);
    let status = timeout(LIMIT, server.child.wait()).await.unwrap().unwrap();
    assert!(status.success());
    assert_eq!(crashes(server.home.path()), Vec::<serde_json::Value>::new());
}

#[tokio::test]
async fn terminate_during_readiness_reaps_supervisor() {
    Server::start().await.stop(Signal::TERM).await;
}

#[tokio::test]
async fn reload_routes_new_connections_without_interrupting_established_streams() {
    let server = Server::start().await;
    server.ready().await;
    timeout(LIMIT, async {
        let mut existing = TcpStream::connect(server.public).await.unwrap();
        let (mut old_worker, _) = server.backend.accept().await.unwrap();

        let replacement = TcpListener::bind("127.0.0.1:0").await.unwrap();
        fs::write(
            server.home.path().join("replacement"),
            replacement.local_addr().unwrap().port().to_string(),
        )
        .unwrap();
        server.signal(Signal::HUP);
        assert_eq!(read(&server.home.path().join("reloaded")).await, "reload");

        let mut new_client = TcpStream::connect(server.public).await.unwrap();
        let (mut new_worker, _) = replacement.accept().await.unwrap();
        for (client, worker, marker) in [
            (&mut existing, &mut old_worker, b"old"),
            (&mut new_client, &mut new_worker, b"new"),
        ] {
            client.write_all(marker).await.unwrap();
            let mut actual = [0; 3];
            worker.read_exact(&mut actual).await.unwrap();
            assert_eq!(&actual, marker);
            worker.write_all(marker).await.unwrap();
            client.read_exact(&mut actual).await.unwrap();
            assert_eq!(&actual, marker);
        }
    })
    .await
    .unwrap();
    server.stop(Signal::TERM).await;
}

#[tokio::test]
async fn shutdown_drains_the_last_reply_and_closes_the_public_listener() {
    let server = Server::start().await;
    server.ready().await;
    let mut client = TcpStream::connect(server.public).await.unwrap();
    let (mut worker, _) = timeout(LIMIT, server.backend.accept()).await.unwrap().unwrap();
    let public = server.public;
    let stopped = server.home.path().join("stopped");
    let ((), ()) = tokio::join!(server.stop(Signal::INT), async {
        timeout(LIMIT, async {
            assert_eq!(read(&stopped).await, "stopped");
            assert!(TcpStream::connect(public).await.is_err());
            client.shutdown().await.unwrap();
            assert_eq!(worker.read(&mut [0]).await.unwrap(), 0);
            worker.write_all(b"final reply").await.unwrap();
            worker.shutdown().await.unwrap();
            let mut data = Vec::new();
            client.read_to_end(&mut data).await.unwrap();
            assert_eq!(data, b"final reply");
        })
        .await
        .unwrap();
    });
}

#[tokio::test]
async fn unix_listener_stays_owned_by_the_backend() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let path = dir.join("backend.sock");
    let listener = UnixListener::bind(&path).unwrap();
    script(
        &dir.join("hexu-paseo-daemon"),
        r#"
test -z "${HEXU_GATEWAY_LISTEN+x}" && test -z "${HEXU_GATEWAY_PORT_FILE+x}" || exit 2
trap 'echo stopped > stopped; exit 0' TERM
echo "$PASEO_LISTEN" > listen
while kill -0 "$HEXU_GATEWAY_PID" 2>/dev/null; do /bin/sleep 0.05; done
"#,
    );
    let address = format!("unix://{}", path.display());
    let mut child = command(dir)
        .args(["daemon", "run", "--listen", &address])
        .spawn()
        .unwrap();
    assert_eq!(read(&dir.join("listen")).await, address);

    timeout(LIMIT, async {
        let mut client = UnixStream::connect(&path).await.unwrap();
        let (mut peer, _) = listener.accept().await.unwrap();
        client.write_all(b"local").await.unwrap();
        let mut data = [0; 5];
        peer.read_exact(&mut data).await.unwrap();
        assert_eq!(&data, b"local");
        peer.write_all(b"ready").await.unwrap();
        client.read_exact(&mut data).await.unwrap();
        assert_eq!(&data, b"ready");
    })
    .await
    .unwrap();

    kill_process(Pid::from_raw(child.id().unwrap() as i32).unwrap(), Signal::TERM).unwrap();
    assert!(timeout(LIMIT, child.wait()).await.unwrap().unwrap().success());
    assert_eq!(read(&dir.join("stopped")).await, "stopped");
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "loopback benchmark, run in release mode"]
async fn benchmark() {
    use std::time::Instant;
    let server = Server::start().await;
    server.ready().await;
    let status =
        fs::read_to_string(format!("/proc/{}/status", server.child.id().unwrap())).unwrap();
    let rss = status.lines().find(|s| s.starts_with("VmRSS:")).unwrap();
    println!("idle gateway {rss}");
    for (label, addr) in [
        ("direct", server.backend.local_addr().unwrap()),
        ("gateway", server.public),
    ] {
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.set_nodelay(true).unwrap();
        let (mut peer, _) = server.backend.accept().await.unwrap();
        peer.set_nodelay(true).unwrap();
        const WARMUP: usize = 1000;
        const N: usize = 20000;
        const BYTES: usize = 512 * 1024 * 1024;
        let echo = tokio::spawn(async move {
            let mut msg = [0; 64];
            for _ in 0..N + WARMUP {
                peer.read_exact(&mut msg).await.unwrap();
                peer.write_all(&msg).await.unwrap();
            }
            let mut buf = vec![0; 65536];
            for _ in 0..BYTES / buf.len() {
                peer.read_exact(&mut buf).await.unwrap();
            }
            peer.write_all(&[1]).await.unwrap();
        });
        let mut samples = Vec::with_capacity(N);
        let mut msg = [42; 64];
        for i in 0..WARMUP + N {
            let t = Instant::now();
            client.write_all(&msg).await.unwrap();
            client.read_exact(&mut msg).await.unwrap();
            if i >= WARMUP {
                samples.push(t.elapsed().as_secs_f64() * 1e6);
            }
        }
        samples.sort_by(f64::total_cmp);
        let buf = vec![1; 65536];
        let t = Instant::now();
        for _ in 0..BYTES / buf.len() {
            client.write_all(&buf).await.unwrap();
        }
        client.read_u8().await.unwrap();
        let rate = BYTES as f64 / t.elapsed().as_secs_f64() / 1e6;
        println!(
            "{label}: median {:.2} us, p99 {:.2} us, {rate:.1} MB/s",
            samples[N / 2],
            samples[N * 99 / 100]
        );
        echo.await.unwrap();
    }
    server.stop(Signal::TERM).await;
}

#[tokio::test]
async fn rejects_invalid_public_url_before_launching_backend() {
    let home = tempfile::tempdir().unwrap();
    let output = command(home.path())
        .args(["serve", "--listen", "127.0.0.1:0"])
        .env("HEXU_GATEWAY_PUBLIC_URL", "http://daemon.example.com")
        .output()
        .await
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("HEXU_GATEWAY_PUBLIC_URL"));
}

#[tokio::test]
async fn startup_rejects_invalid_or_unenforceable_capability_scopes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("scopes.json");
    for (contents, error) in [
        (None, "capability scope config:"),
        (Some("{}"), "expected defaultAllow and capabilities"),
        (
            Some(r#"{"defaultAllow":true,"capabilities":{"files.write":false}}"#),
            "restrictive capability scopes require a capability-aware gateway",
        ),
    ] {
        if let Some(contents) = contents {
            fs::write(&path, contents).unwrap();
        }
        let output = timeout(
            LIMIT,
            command(dir.path())
                .env("HEXU_CAPABILITY_SCOPE_CONFIG", &path)
                .args(["serve", "--listen", "127.0.0.1:0"])
                .output(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&output.stderr).contains(error));
    }
}

#[tokio::test]
async fn warm_handover_transfers_listener_fd_and_notifies_systemd() {
    use std::os::unix::net::UnixDatagram;

    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let notify_path = dir.join("notify.sock");
    let notify_rx = UnixDatagram::bind(&notify_path).unwrap();
    notify_rx.set_nonblocking(true).unwrap();

    let v1_dir = dir.join("v1");
    let v2_dir = dir.join("v2");
    fs::create_dir_all(&v1_dir).unwrap();
    fs::create_dir_all(&v2_dir).unwrap();

    // Two mock backend TCP servers (v1 and v2) that answer health/warm endpoints and echo their version.
    let v1_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let v1_port = v1_backend.local_addr().unwrap().port();
    let v2_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let v2_port = v2_backend.local_addr().unwrap().port();

    let spawn_mock_worker = |listener: TcpListener, tag: &'static str| {
        let receipt_path = dir.join("handover-commit.json");
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let receipt_path = receipt_path.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let Ok(n) = sock.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let resp = if req.starts_with("GET /api/internal/warm-status ")
                        || req.starts_with("GET /api/internal/warm-ready")
                    {
                        r#"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"ready":true,"standby":true,"activated":false,"fatal":false,"plugins":{"ready":true}}"#.replace("\\r\\n", "\r\n")
                    } else if req.starts_with("POST /api/internal/warm-activate ") {
                        let receipt: serde_json::Value =
                            serde_json::from_slice(&fs::read(receipt_path).unwrap()).unwrap();
                        assert_eq!(receipt["status"], "committed");
                        assert_eq!(
                            receipt["candidateId"],
                            handover_header(&req, "X-Hexu-Handover-Candidate")
                        );

                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"activated\":true}".to_owned()
                    } else if req.starts_with("POST /api/internal/warm-quiesce ") {
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"quiesced\":true}".to_owned()
                    } else if req.starts_with("GET /api/health ") {
                        "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                            .to_owned()
                    } else {
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{tag}",
                            tag.len()
                        )
                    };
                    let _ = sock
                        .write_all(mock_handover_ack(&req, resp.as_ref()).as_bytes())
                        .await;
                });
            }
        })
    };
    let _t1 = spawn_mock_worker(v1_backend, "v1");
    let _t2 = spawn_mock_worker(v2_backend, "v2");

    for (folder, port) in [(&v1_dir, v1_port), (&v2_dir, v2_port)] {
        if fs::hard_link(SERVER, folder.join("hexu-server")).is_err() {
            fs::copy(SERVER, folder.join("hexu-server")).unwrap();
        }
        script(
            &folder.join("hexu-paseo-daemon"),
            &format!(
                r#"
trap 'exit 0' TERM
echo "{port}" > "$HEXU_GATEWAY_PORT_FILE"
echo "$HEXU_GATEWAY_LISTEN" > "{}/public"
while kill -0 "$HEXU_GATEWAY_PID" 2>/dev/null; do /bin/sleep 0.05; done
"#,
                folder.display()
            ),
        );
    }

    let mut old_child = Command::new(v1_dir.join("hexu-server"))
        .env_clear()
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .env("NOTIFY_SOCKET", &notify_path)
        .args(["daemon", "run", "--home"])
        .arg(dir)
        .args(["--listen", "127.0.0.1:0"])
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let old_pid = old_child.id().unwrap();
    let public: SocketAddr = read(&v1_dir.join("public")).await.parse().unwrap();

    // Wait for handover.json to be published by v1.
    let _ = read(&dir.join("handover.json")).await;

    // Verify v1 serves traffic.
    let fetch_tag = |addr: SocketAddr| async move {
        let mut s = TcpStream::connect(addr).await.unwrap();
        s.write_all(b"GET /who HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut resp = String::new();
        s.read_to_string(&mut resp).await.unwrap();
        resp
    };
    assert!(fetch_tag(public).await.ends_with("v1"));

    // Trigger warm handover from v1 -> v2.
    let output = Command::new(v2_dir.join("hexu-server"))
        .env_clear()
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .args(["daemon", "handover", "--home"])
        .arg(dir)
        .arg("--binary")
        .arg(v2_dir.join("hexu-server"))
        .arg("--json")
        .output()
        .await
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["previousPid"], old_pid);
    let new_pid = reply["newPid"].as_u64().unwrap() as u32;
    assert_ne!(new_pid, old_pid);
    let committed_epoch = reply["handoverEpoch"].as_u64().unwrap();
    assert!(committed_epoch >= 2);
    let committed_candidate = reply["candidateId"].as_str().unwrap();
    assert!(!committed_candidate.is_empty());

    // Durable owner-swap CAS commit receipt must exist and match
    // (handoverEpoch, candidateId, predecessorCasVersion, casVersion, ownerPid).
    let receipt: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("handover-commit.json")).unwrap()).unwrap();
    assert_eq!(receipt["status"], "committed");
    assert_eq!(receipt["handoverEpoch"], committed_epoch);
    assert_eq!(receipt["candidateId"], committed_candidate);
    assert_eq!(receipt["predecessorCasVersion"], reply["predecessorCasVersion"]);
    assert_eq!(receipt["casVersion"], reply["casVersion"]);
    assert_eq!(receipt["ownerPid"], new_pid);

    // Old gateway exits cleanly with code 0.
    let old_status = timeout(LIMIT, old_child.wait()).await.unwrap().unwrap();
    assert!(old_status.success(), "{old_status:?}");

    // Same public socket now serves v2 with zero EADDRINUSE / ECONNREFUSED.
    assert!(fetch_tag(public).await.ends_with("v2"));

    // Verify systemd notify received MAINPID=<new_pid>.
    let mut datagrams = Vec::new();
    let mut buf = [0u8; 256];
    while let Ok(n) = notify_rx.recv(&mut buf) {
        datagrams.push(String::from_utf8_lossy(&buf[..n]).into_owned());
    }
    assert!(
        datagrams
            .iter()
            .any(|d| d.contains(&format!("MAINPID={new_pid}"))),
        "expected MAINPID={new_pid} in {datagrams:?}"
    );

    // Clean up v2 gateway.
    kill_process(Pid::from_raw(new_pid as i32).unwrap(), Signal::TERM).unwrap();
}

#[tokio::test]
async fn warm_handover_rolls_back_with_zero_downtime_when_replacement_crashes() {
    let server = Server::start().await;
    server.ready().await;
    let dir = server.home.path();
    let _ = read(&dir.join("handover.json")).await;

    // Keep an active client connected throughout the failed handover.
    let mut live_client = TcpStream::connect(server.public).await.unwrap();
    let (mut live_worker, _) = timeout(LIMIT, server.backend.accept()).await.unwrap().unwrap();

    // Inject a broken replacement binary that crashes immediately.
    let broken = dir.join("broken-hexu-server");
    script(&broken, "echo 'simulated startup crash' >&2; exit 42");

    let output = command(dir)
        .args(["daemon", "handover", "--home"])
        .arg(dir)
        .arg("--binary")
        .arg(&broken)
        .arg("--json")
        .output()
        .await
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["rolledBack"], true);
    assert_eq!(reply["activePid"], server.child.id().unwrap());

    // Pre-commit rollback leaves existing connections completely unaffected.
    live_client.write_all(b"alive").await.unwrap();
    let mut buf = [0u8; 5];
    live_worker.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"alive");
    live_worker.write_all(b"still").await.unwrap();
    live_client.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"still");

    server.stop(Signal::TERM).await;
}

#[tokio::test]
async fn concurrent_handover_reports_busy_without_rollback() {
    let server = Server::start().await;
    server.ready().await;
    let dir = server.home.path();
    let _ = read(&dir.join("handover.json")).await;
    let slow = dir.join("slow-hexu-server");
    script(
        &slow,
        "echo warming > started; while [ ! -f release ]; do sleep 0.02; done; exit 42",
    );
    let first = command(dir)
        .args(["daemon", "handover", "--binary"])
        .arg(&slow)
        .arg("--json")
        .spawn()
        .unwrap();
    let _ = read(&dir.join("started")).await;
    let output = command(dir)
        .args(["daemon", "handover", "--json"])
        .output()
        .await
        .unwrap();
    let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["state"], "warming");
    assert_eq!(reply["busy"], true);
    assert_eq!(reply["rolledBack"], false);
    fs::write(dir.join("release"), "").unwrap();
    assert!(
        !timeout(LIMIT, first.wait_with_output())
            .await
            .unwrap()
            .unwrap()
            .status
            .success()
    );
    server.stop(Signal::TERM).await;
}

#[tokio::test]
async fn warm_handover_propagates_quiesce_error_and_marks_degraded_without_activating_standby() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let v1_dir = dir.join("v1");
    let v2_dir = dir.join("v2");
    fs::create_dir_all(&v1_dir).unwrap();
    fs::create_dir_all(&v2_dir).unwrap();

    let v1_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let v1_port = v1_backend.local_addr().unwrap().port();
    let v2_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let v2_port = v2_backend.local_addr().unwrap().port();
    let v2_activations = Arc::new(AtomicUsize::new(0));
    let v2_activations_clone = v2_activations.clone();

    let _t1 = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = v1_backend.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.starts_with("POST /api/internal/warm-quiesce ") {
                    "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"quiesced\":false,\"error\":\"flush disk error\"}"
                } else if req.starts_with("GET /api/health ") {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nv1"
                };
                let _ = sock
                    .write_all(mock_handover_ack(&req, resp.as_ref()).as_bytes())
                    .await;
            });
        }
    });

    let _t2 = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = v2_backend.accept().await else {
                break;
            };
            let acts = v2_activations_clone.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.starts_with("GET /api/internal/warm-status ")
                    || req.starts_with("GET /api/internal/warm-ready")
                {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"ready\":true,\"standby\":true,\"activated\":false,\"fatal\":false,\"plugins\":{\"ready\":true}}"
                } else if req.starts_with("POST /api/internal/warm-activate ") {
                    acts.fetch_add(1, Ordering::SeqCst);
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"activated\":true}"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nv2"
                };
                let _ = sock
                    .write_all(mock_handover_ack(&req, resp.as_ref()).as_bytes())
                    .await;
            });
        }
    });

    for (folder, port) in [(&v1_dir, v1_port), (&v2_dir, v2_port)] {
        if fs::hard_link(SERVER, folder.join("hexu-server")).is_err() {
            fs::copy(SERVER, folder.join("hexu-server")).unwrap();
        }
        script(
            &folder.join("hexu-paseo-daemon"),
            &format!(
                r#"
trap 'exit 0' TERM
echo "{port}" > "$HEXU_GATEWAY_PORT_FILE"
echo "$HEXU_GATEWAY_LISTEN" > "{}/public"
while kill -0 "$HEXU_GATEWAY_PID" 2>/dev/null; do /bin/sleep 0.05; done
"#,
                folder.display()
            ),
        );
    }

    let mut old_child = Command::new(v1_dir.join("hexu-server"))
        .env_clear()
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .args(["daemon", "run", "--home"])
        .arg(dir)
        .args(["--listen", "127.0.0.1:0"])
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let _ = read(&v1_dir.join("public")).await;
    let _ = read(&dir.join("handover.json")).await;

    let output = Command::new(v2_dir.join("hexu-server"))
        .env_clear()
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .args(["daemon", "handover", "--home"])
        .arg(dir)
        .arg("--binary")
        .arg(v2_dir.join("hexu-server"))
        .arg("--json")
        .output()
        .await
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["state"], "degraded");
    assert_eq!(reply["rolledBack"], false);
    assert_eq!(reply["restartRequired"], true);
    assert!(
        reply["error"].as_str().unwrap_or("").contains("quiesce"),
        "{reply}"
    );
    assert_eq!(v2_activations.load(Ordering::SeqCst), 0);
    let owner: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("handover-commit.json")).unwrap()).unwrap();
    assert_eq!(owner["status"], "committed");
    assert_eq!(owner["ownerPid"], old_child.id().unwrap());
    assert_eq!(owner["casVersion"], 1);

    kill_process(
        Pid::from_raw(old_child.id().unwrap() as i32).unwrap(),
        Signal::TERM,
    )
    .unwrap();
    let _ = timeout(LIMIT, old_child.wait()).await;
}

#[tokio::test]
async fn warm_handover_resolves_missed_ack_via_durable_commit_receipt_and_epoch() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let v1_dir = dir.join("v1");
    let v2_dir = dir.join("v2");
    fs::create_dir_all(&v1_dir).unwrap();
    fs::create_dir_all(&v2_dir).unwrap();

    let v1_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let v1_port = v1_backend.local_addr().unwrap().port();
    let v2_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let v2_port = v2_backend.local_addr().unwrap().port();

    let _t1 = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = v1_backend.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.starts_with("POST /api/internal/warm-quiesce ") {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"quiesced\":true}"
                } else if req.starts_with("GET /api/health ") {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nv1"
                };
                let _ = sock
                    .write_all(mock_handover_ack(&req, resp.as_ref()).as_bytes())
                    .await;
            });
        }
    });

    // v2 activation deliberately exceeds HEXU_HANDOVER_ACK_TIMEOUT_MS (200ms) so the
    // old gateway misses the direct ACK and must resolve via durable commit receipt + epoch.
    let _t2 = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = v2_backend.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.starts_with("GET /api/internal/warm-status ")
                    || req.starts_with("GET /api/internal/warm-ready")
                {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"ready\":true,\"standby\":true,\"activated\":false,\"fatal\":false,\"plugins\":{\"ready\":true}}"
                } else if req.starts_with("POST /api/internal/warm-activate ") {
                    sleep(Duration::from_millis(380)).await;
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"activated\":true}"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nv2"
                };
                let _ = sock
                    .write_all(mock_handover_ack(&req, resp.as_ref()).as_bytes())
                    .await;
            });
        }
    });

    for (folder, port) in [(&v1_dir, v1_port), (&v2_dir, v2_port)] {
        if fs::hard_link(SERVER, folder.join("hexu-server")).is_err() {
            fs::copy(SERVER, folder.join("hexu-server")).unwrap();
        }
        script(
            &folder.join("hexu-paseo-daemon"),
            &format!(
                r#"
trap 'exit 0' TERM
echo "{port}" > "$HEXU_GATEWAY_PORT_FILE"
echo "$HEXU_GATEWAY_LISTEN" > "{}/public"
while kill -0 "$HEXU_GATEWAY_PID" 2>/dev/null; do /bin/sleep 0.05; done
"#,
                folder.display()
            ),
        );
    }

    let mut old_child = Command::new(v1_dir.join("hexu-server"))
        .env_clear()
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .env("HEXU_HANDOVER_ACK_TIMEOUT_MS", "200")
        .args(["daemon", "run", "--home"])
        .arg(dir)
        .args(["--listen", "127.0.0.1:0"])
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let public: SocketAddr = read(&v1_dir.join("public")).await.parse().unwrap();
    let _ = read(&dir.join("handover.json")).await;

    let output = Command::new(v2_dir.join("hexu-server"))
        .env_clear()
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .args(["daemon", "handover", "--home"])
        .arg(dir)
        .arg("--binary")
        .arg(v2_dir.join("hexu-server"))
        .arg("--json")
        .output()
        .await
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["resolvedViaCommitReceipt"], true);
    let new_pid = reply["newPid"].as_u64().unwrap() as u32;

    let old_status = timeout(LIMIT, old_child.wait()).await.unwrap().unwrap();
    assert!(old_status.success(), "{old_status:?}");

    // v2 owns the listener and serves requests cleanly.
    let mut s = TcpStream::connect(public).await.unwrap();
    s.write_all(b"GET /who HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut resp = String::new();
    s.read_to_string(&mut resp).await.unwrap();
    assert!(resp.ends_with("v2"), "{resp}");

    kill_process(Pid::from_raw(new_pid as i32).unwrap(), Signal::TERM).unwrap();
}

#[tokio::test]
async fn warm_handover_drains_inflight_connections_before_shutting_down_old_backend() {
    use tokio::sync::Notify;
    use std::sync::Arc;

    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let v1_dir = dir.join("v1");
    let v2_dir = dir.join("v2");
    fs::create_dir_all(&v1_dir).unwrap();
    fs::create_dir_all(&v2_dir).unwrap();

    let v1_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let v1_port = v1_backend.local_addr().unwrap().port();
    let v2_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let v2_port = v2_backend.local_addr().unwrap().port();

    let slow_entered = Arc::new(Notify::new());
    let slow_release = Arc::new(Notify::new());
    let slow_entered_clone = slow_entered.clone();
    let slow_release_clone = slow_release.clone();

    let _t1 = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = v1_backend.accept().await else {
                break;
            };
            let entered = slow_entered_clone.clone();
            let release = slow_release_clone.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.starts_with("GET /slow ") {
                    entered.notify_one();
                    release.notified().await;
                    let _ = sock
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nslow-ok",
                        )
                        .await;
                    return;
                }
                let resp = if req.starts_with("POST /api/internal/warm-quiesce ") {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"quiesced\":true}"
                } else if req.starts_with("GET /api/health ") {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nv1"
                };
                let _ = sock
                    .write_all(mock_handover_ack(&req, resp.as_ref()).as_bytes())
                    .await;
            });
        }
    });

    let _t2 = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = v2_backend.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.starts_with("GET /api/internal/warm-status ")
                    || req.starts_with("GET /api/internal/warm-ready")
                {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"ready\":true,\"standby\":true,\"activated\":false,\"fatal\":false,\"plugins\":{\"ready\":true}}"
                } else if req.starts_with("POST /api/internal/warm-activate ") {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"activated\":true}"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nv2"
                };
                let _ = sock
                    .write_all(mock_handover_ack(&req, resp.as_ref()).as_bytes())
                    .await;
            });
        }
    });

    for (folder, port) in [(&v1_dir, v1_port), (&v2_dir, v2_port)] {
        if fs::hard_link(SERVER, folder.join("hexu-server")).is_err() {
            fs::copy(SERVER, folder.join("hexu-server")).unwrap();
        }
        script(
            &folder.join("hexu-paseo-daemon"),
            &format!(
                r#"
trap 'echo stopped > "{0}/stopped"; exit 0' TERM
echo "{port}" > "$HEXU_GATEWAY_PORT_FILE"
echo "$HEXU_GATEWAY_LISTEN" > "{0}/public"
while kill -0 "$HEXU_GATEWAY_PID" 2>/dev/null; do /bin/sleep 0.05; done
"#,
                folder.display()
            ),
        );
    }

    let mut old_child = Command::new(v1_dir.join("hexu-server"))
        .env_clear()
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .env("HEXU_HANDOVER_DRAIN_TIMEOUT_MS", "3000")
        .args(["daemon", "run", "--home"])
        .arg(dir)
        .args(["--listen", "127.0.0.1:0"])
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let public: SocketAddr = read(&v1_dir.join("public")).await.parse().unwrap();
    let _ = read(&dir.join("handover.json")).await;

    // Start an in-flight request against v1 BEFORE handover.
    let mut slow_client = TcpStream::connect(public).await.unwrap();
    slow_client
        .write_all(b"GET /slow HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    timeout(LIMIT, slow_entered.notified()).await.unwrap();

    // Commit warm handover while /slow is still in flight.
    let output = Command::new(v2_dir.join("hexu-server"))
        .env_clear()
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .args(["daemon", "handover", "--home"])
        .arg(dir)
        .arg("--binary")
        .arg(v2_dir.join("hexu-server"))
        .arg("--json")
        .output()
        .await
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], true);
    let new_pid = reply["newPid"].as_u64().unwrap() as u32;

    // While /slow is still draining, old backend MUST NOT have received SIGTERM yet!
    sleep(Duration::from_millis(150)).await;
    assert!(
        !v1_dir.join("stopped").exists(),
        "old backend shut down BEFORE in-flight draining connection finished"
    );

    // Release /slow; client must receive the full response, THEN old backend shuts down.
    slow_release.notify_one();
    let mut slow_resp = String::new();
    timeout(LIMIT, slow_client.read_to_string(&mut slow_resp))
        .await
        .unwrap()
        .unwrap();
    assert!(slow_resp.ends_with("slow-ok"), "{slow_resp}");

    assert_eq!(read(&v1_dir.join("stopped")).await, "stopped");
    let old_status = timeout(LIMIT, old_child.wait()).await.unwrap().unwrap();
    assert!(old_status.success(), "{old_status:?}");

    kill_process(Pid::from_raw(new_pid as i32).unwrap(), Signal::TERM).unwrap();
}

#[tokio::test]
async fn warm_handover_post_quiesce_activation_failure_reports_degraded_not_rolled_back() {
    assert_retirement_after_cutover(false).await;
}

#[tokio::test]
async fn superseded_gateway_retires_and_closes_public_listener() {
    assert_retirement_after_cutover(true).await;
}

async fn assert_retirement_after_cutover(superseded: bool) {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let v1_dir = dir.join("v1");
    let v2_dir = dir.join("v2");
    fs::create_dir_all(&v1_dir).unwrap();
    fs::create_dir_all(&v2_dir).unwrap();

    let v1_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let v1_port = v1_backend.local_addr().unwrap().port();
    let v2_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let v2_port = v2_backend.local_addr().unwrap().port();

    let receipt_path = dir.join("handover-commit.json");
    let _t1 = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = v1_backend.accept().await else {
                break;
            };
            let receipt_path = receipt_path.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.starts_with("POST /api/internal/warm-quiesce ") {
                    if superseded {
                        let predecessor: u64 =
                            handover_header(&req, "X-Hexu-Handover-Predecessor-Cas")
                                .parse()
                                .unwrap();
                        let epoch: u64 = handover_header(&req, "X-Hexu-Handover-Epoch")
                            .parse()
                            .unwrap();
                        let other = serde_json::json!({
                            "status": "committed", "handoverEpoch": epoch, "candidateId": "other",
                            "casVersion": predecessor + 1, "predecessorCasVersion": predecessor,
                            "ownerEpoch": epoch, "ownerCandidateId": "other", "ownerPid": 12345,
                        });
                        fs::write(receipt_path, other.to_string()).unwrap();
                    }

                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"quiesced\":true}"
                } else if req.starts_with("GET /api/health ") {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nv1"
                };
                let _ = sock
                    .write_all(mock_handover_ack(&req, resp.as_ref()).as_bytes())
                    .await;
            });
        }
    });

    // v2 warms up cleanly, then fails POST /api/internal/warm-activate AFTER v1 already quiesced.
    let _t2 = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = v2_backend.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.starts_with("GET /api/internal/warm-status ")
                    || req.starts_with("GET /api/internal/warm-ready")
                {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"ready\":true,\"standby\":true,\"activated\":false,\"fatal\":false,\"plugins\":{\"ready\":true}}"
                } else if req.starts_with("POST /api/internal/warm-activate ") {
                    "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"activated\":false,\"error\":\"owner.sock bind failed\"}"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nv2"
                };
                let _ = sock
                    .write_all(mock_handover_ack(&req, resp.as_ref()).as_bytes())
                    .await;
            });
        }
    });

    for (folder, port) in [(&v1_dir, v1_port), (&v2_dir, v2_port)] {
        if fs::hard_link(SERVER, folder.join("hexu-server")).is_err() {
            fs::copy(SERVER, folder.join("hexu-server")).unwrap();
        }
        script(
            &folder.join("hexu-paseo-daemon"),
            &format!(
                r#"
trap 'exit 0' TERM
echo "{port}" > "$HEXU_GATEWAY_PORT_FILE"
echo "$HEXU_GATEWAY_LISTEN" > "{}/public"
while kill -0 "$HEXU_GATEWAY_PID" 2>/dev/null; do /bin/sleep 0.05; done
"#,
                folder.display()
            ),
        );
    }

    let mut old_child = Command::new(v1_dir.join("hexu-server"))
        .env_clear()
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .args(["daemon", "run", "--home"])
        .arg(dir)
        .args(["--listen", "127.0.0.1:0"])
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let public: SocketAddr = read(&v1_dir.join("public")).await.trim().parse().unwrap();
    let _ = read(&dir.join("handover.json")).await;

    let output = Command::new(v2_dir.join("hexu-server"))
        .env_clear()
        .env("HOME", dir)
        .env("HEXU_HOME", dir)
        .env("PASEO_HOME", dir)
        .env("TMPDIR", dir)
        .args(["daemon", "handover", "--home"])
        .arg(dir)
        .arg("--binary")
        .arg(v2_dir.join("hexu-server"))
        .arg("--json")
        .output()
        .await
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["state"], "degraded");
    assert_eq!(reply["rolledBack"], false);
    assert_eq!(reply["restartRequired"], true);
    // Ownership remains committed even though the replacement did not become ready.
    let receipt: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("handover-commit.json")).unwrap()).unwrap();
    assert_eq!(receipt["status"], "committed");
    let status = timeout(LIMIT, old_child.wait()).await.unwrap().unwrap();
    if superseded {
        assert!(
            reply["error"].as_str().unwrap().contains("superseded"),
            "{reply}"
        );
        assert!(status.success());
    } else {
        assert!(
            reply["error"]
                .as_str()
                .unwrap()
                .contains("owner.sock bind failed"),
            "{reply}"
        );
        assert_eq!(status.code(), Some(1));
    }
    assert!(TcpStream::connect(public).await.is_err());
}
