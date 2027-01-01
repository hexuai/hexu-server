use std::{env, io, net::SocketAddr};
use url::{Host, Url};

pub struct ListenerConfig {
    pub bind: Option<SocketAddr>,
    pub public_url: Option<Url>,
}

impl ListenerConfig {
    pub fn from_env(bind: Option<SocketAddr>) -> io::Result<Self> {
        let public_url = match env::var("HEXU_GATEWAY_PUBLIC_URL") {
            Ok(value) => Some(parse_public_url(&value)?),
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

fn parse_public_url(value: &str) -> io::Result<Url> {
    let authority = value
        .split_once("://")
        .map(|(_, rest)| rest.strip_suffix('/').unwrap_or(rest))
        .filter(|host| !host.is_empty() && !host.contains(['/', '\\', '@', '?', '#']))
        .ok_or_else(invalid_public_url)?;
    if authority.ends_with(':') || value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(invalid_public_url());
    }
    let url = Url::parse(value).map_err(|_| invalid_public_url())?;
    let loopback = match url.host().ok_or_else(invalid_public_url)? {
        Host::Domain(host) => host == "localhost",
        Host::Ipv4(ip) => ip.is_loopback(),
        Host::Ipv6(ip) => ip.is_loopback(),
    };
    if (url.scheme() != "https" && !(url.scheme() == "http" && loopback)) || url.port() == Some(0) {
        return Err(invalid_public_url());
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_https_and_loopback_http_origins() {
        for (input, normalized) in [
            (
                "https://DAEMON.example.com:443/",
                "https://daemon.example.com/",
            ),
            (
                "https://daemon.example.com:9443",
                "https://daemon.example.com:9443/",
            ),
            ("http://localhost:8080", "http://localhost:8080/"),
            ("http://127.0.0.1", "http://127.0.0.1/"),
            ("http://[::1]", "http://[::1]/"),
        ] {
            assert_eq!(parse_public_url(input).unwrap().as_str(), normalized);
        }
    }

    #[test]
    fn rejects_unsafe_and_ambiguous_origins() {
        for input in [
            "",
            "daemon.example.com",
            "ftp://daemon.example.com",
            "https:///daemon.example.com",
            "http://daemon.example.com",
            "http://localhost.example.com",
            "https://a:b@daemon.example.com",
            "https://@daemon.example.com",
            "https://daemon.example.com/?",
            "https://daemon.example.com/#",
            "https://daemon.example.com/.",
            "https://daemon.example.com/proxy",
            "https://daemon.example.com:0",
            "https://daemon.example.com:",
            "https://daemon.example.com:65536",
            "https://daemon.example.com\t",
            "https://daemon.example.com\\proxy",
        ] {
            assert!(parse_public_url(input).is_err(), "{input:?}");
        }
    }
}
