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
