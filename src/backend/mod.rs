pub mod paseo;

use std::{io, net::SocketAddr, path::Path, process::ExitStatus};

/// Readiness snapshot reported by a backend warming up in standby mode.
#[derive(Debug, Clone)]
pub struct WarmStatus {
    pub ready: bool,
    pub fatal: bool,
    pub error: Option<String>,
    pub plugins_ready: bool,
}

/// The gateway supervises one backend. Its worker endpoint can change on reload.
pub trait Backend: Sized {
    type Config;
    fn spawn(config: Self::Config, public: Option<SocketAddr>, warm_standby: bool) -> io::Result<Self>;
    fn endpoint(&self) -> io::Result<SocketAddr>;
    async fn health_check(endpoint: SocketAddr) -> io::Result<()>;
    fn handover_token(&self) -> &str;
    async fn warm_status(endpoint: SocketAddr, token: &str) -> io::Result<WarmStatus>;
    async fn warm_ready(
        endpoint: SocketAddr,
        token: &str,
        timeout_ms: u64,
    ) -> io::Result<WarmStatus>;
    async fn activate(
        &self,
        handover_epoch: u64,
        candidate_id: &str,
        predecessor_cas_version: u64,
    ) -> io::Result<()>;
    async fn quiesce(
        &self,
        handover_epoch: u64,
        candidate_id: &str,
        predecessor_cas_version: u64,
    ) -> io::Result<()>;
    fn reload(&self) -> io::Result<()>;
    async fn shutdown(&mut self) -> io::Result<ExitStatus>;
    async fn wait(&mut self) -> io::Result<ExitStatus>;
    /// Called when the backend ended although nobody stopped it.
    fn ended(&mut self, status: ExitStatus, was_ready: bool);
    fn home(&self) -> &Path;
}
