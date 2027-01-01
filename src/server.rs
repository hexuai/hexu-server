//! The unpacked service. The payload launcher in main.rs runs this binary.
mod backend;
mod capability_scope;
mod crash;
mod daemon_log;
mod gateway;
mod listener_config;

use std::{env, io, process::Command};

use backend::paseo::{Launch, PaseoBackend};

fn main() {
    crash::install();
    match run() {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("hexu-server: {error}");
            std::process::exit(1);
        }
    }
}

fn run() -> io::Result<i32> {
    let exe = env::current_exe()?;
    let args = env::args_os().skip(1).collect::<Vec<_>>();
    let options = match args.as_slice() {
        [daemon, run, rest @ ..] if daemon == "daemon" && run == "run" => Some(rest),
        [serve, rest @ ..] if serve == "serve" => Some(rest),
        _ => None,
    };
    let Some(options) = options.filter(|opts| !opts.iter().any(|a| a == "--help" || a == "-h"))
    else {
        let cli = exe.with_file_name(format!("hexu-paseo{}", env::consts::EXE_SUFFIX));
        return passthrough(Command::new(cli).args(args));
    };

    if let Some(config) = env::var_os(capability_scope::CONFIG_ENV) {
        let scope = capability_scope::CapabilityScope::load(config.as_ref()).map_err(|error| {
            io::Error::new(error.kind(), format!("capability scope config: {error}"))
        })?;
        if scope.requires_enforcement() {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "restrictive capability scopes require a capability-aware gateway",
            ));
        }
    }

    let launch = Launch::parse(exe, options)?;
    let listener = listener_config::ListenerConfig::from_env(launch.listen()?)?;
    if let Some(url) = listener.public_url {
        eprintln!("hexu-server: configured public URL {url}");
    }
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?
        .block_on(gateway::run::<PaseoBackend>(listener.bind, launch))
}

fn passthrough(cmd: &mut Command) -> io::Result<i32> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(cmd.exec())
    }
    #[cfg(not(unix))]
    Ok(cmd.status()?.code().unwrap_or(1))
}
