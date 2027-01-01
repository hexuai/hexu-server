pub mod paseo;

use std::{io, net::SocketAddr, process::ExitStatus};

/// The gateway supervises one backend. Its worker endpoint can change on reload.
pub trait Backend: Sized {
    type Config;
    fn spawn(config: Self::Config, public: Option<SocketAddr>) -> io::Result<Self>;
    fn endpoint(&self) -> io::Result<SocketAddr>;
    async fn health_check(endpoint: SocketAddr) -> io::Result<()>;
    fn reload(&self) -> io::Result<()>;
    async fn shutdown(&mut self) -> io::Result<ExitStatus>;
    async fn wait(&mut self) -> io::Result<ExitStatus>;
    /// Called when the backend ended although nobody stopped it.
    fn ended(&mut self, status: ExitStatus, was_ready: bool);
}
