use hexu_origin::PublicOrigin;
use std::{env, io, net::SocketAddr};
use url::Url;

pub struct ListenerConfig {
    pub bind: Option<SocketAddr>,
    pub public_url: Option<Url>,
}

impl ListenerConfig {
    pub fn from_env(bind: Option<SocketAddr>, origins: &dyn PublicOrigin) -> io::Result<Self> {
        let public_url = match env::var("HEXU_GATEWAY_PUBLIC_URL") {
            Ok(value) => Some(origins.parse(&value).ok_or_else(invalid_public_url)?),
            Err(env::VarError::NotPresent) => None,
            Err(_) => return Err(invalid_public_url()),
        };
        Ok(Self { bind, public_url })
    }
}

fn invalid_public_url() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "HEXU_GATEWAY_PUBLIC_URL must be an HTTPS origin or a loopback HTTP origin",
    )
}
