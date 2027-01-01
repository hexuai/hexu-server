use crate::backend::Backend;
use std::{io, net::SocketAddr, process::ExitStatus, time::Duration};
use tokio::{
    io::copy_bidirectional_with_sizes,
    net::{TcpListener, TcpSocket, TcpStream},
    task::JoinSet,
    time::{sleep, timeout},
};

const BUFFER: usize = 64 * 1024;

async fn forward(mut client: TcpStream, endpoint: SocketAddr) -> io::Result<()> {
    client.set_nodelay(true)?;
    let mut upstream = TcpStream::connect(endpoint).await?;
    upstream.set_nodelay(true)?;
    copy_bidirectional_with_sizes(&mut client, &mut upstream, BUFFER, BUFFER).await?;
    Ok(())
}

fn bind(addr: SocketAddr) -> io::Result<TcpListener> {
    let socket = if addr.is_ipv4() {
        TcpSocket::new_v4()?
    } else {
        TcpSocket::new_v6()?
    };
    // Windows SO_REUSEADDR would allow another listener on a live port.
    #[cfg(unix)]
    socket.set_reuseaddr(true)?;
    socket.bind(addr)?;
    socket.listen(1024)
}

fn exit_code(status: ExitStatus) -> i32 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    status.code().unwrap_or(1)
}

pub async fn run<B: Backend>(listen: Option<SocketAddr>, config: B::Config) -> io::Result<i32> {
    #[cfg(unix)]
    let (mut terminate, mut interrupt, mut hup) = {
        use tokio::signal::unix::{SignalKind, signal};
        (
            signal(SignalKind::terminate())?,
            signal(SignalKind::interrupt())?,
            signal(SignalKind::hangup())?,
        )
    };
    let stop = async {
        #[cfg(unix)]
        tokio::select! { _ = terminate.recv() => (), _ = interrupt.recv() => () }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
    };
    tokio::pin!(stop);

    let listener = listen.map(bind).transpose()?;
    let public = listener.as_ref().map(TcpListener::local_addr).transpose()?;
    let mut backend = B::spawn(config, public)?;
    let mut connections = JoinSet::new();
    let mut ready = public.is_none();
    let deadline = sleep(Duration::from_secs(600));
    tokio::pin!(deadline);

    let result = loop {
        let probe = if ready { None } else { backend.endpoint().ok() };
        tokio::select! {
            status = backend.wait() => {
                if let Ok(status) = status {
                    backend.ended(status, ready);
                }
                break status;
            }
            _ = &mut stop => {
                drop(listener);
                break backend.shutdown().await;
            }
            _ = async {
                #[cfg(unix)]
                hup.recv().await;
                #[cfg(not(unix))]
                std::future::pending::<()>().await;
            } => {
                if ready && let Err(e) = backend.reload() {
                    eprintln!("hexu-server: reload failed: {e}");
                }
            }
            _ = &mut deadline, if !ready => {
                drop(listener);
                backend.shutdown().await?;
                return Err(io::Error::new(io::ErrorKind::TimedOut, "backend did not become healthy"));
            }
            healthy = async {
                if let Some(addr) = probe
                    && let Ok(Ok(())) = timeout(Duration::from_secs(2), B::health_check(addr)).await {
                    return true;
                }
                sleep(Duration::from_millis(20)).await;
                false
            }, if !ready => {
                if !healthy { continue; }
                ready = true;
                eprintln!("Listening on {} (PID {})", public.unwrap(), std::process::id());
            }
            accepted = async { listener.as_ref().unwrap().accept().await }, if ready && listener.is_some() => {
                match accepted {
                    Ok((client, _)) => {
                        if let Ok(endpoint) = backend.endpoint() {
                            connections.spawn(forward(client, endpoint));
                        }
                    }
                    Err(e) => {
                        eprintln!("hexu-server: accept: {e}");
                        sleep(Duration::from_millis(100)).await;
                    }
                }
            }
            _ = connections.join_next(), if !connections.is_empty() => {}
        }
    };
    // Let in-flight responses reach clients, including a final write after EOF.
    let _ = timeout(Duration::from_secs(1), async {
        while connections.join_next().await.is_some() {}
    })
    .await;
    result.map(exit_code)
}
