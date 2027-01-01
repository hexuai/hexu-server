//! The unpacked service. The payload launcher in main.rs runs this binary.
mod backend;
mod capability_scope;
mod crash;
mod daemon_log;
mod gateway;
mod gateway_plugins;
mod listener_config;

use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::Command,
};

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
    let exe = real_path(env::current_exe()?);
    let args = env::args_os().skip(1).collect::<Vec<_>>();
    let options = match args.as_slice() {
        [daemon, run, rest @ ..] if daemon == "daemon" && run == "run" => Some(rest),
        [serve, rest @ ..] if serve == "serve" => Some(rest),
        _ => None,
    };
    let Some(options) = options.filter(|opts| !opts.iter().any(|a| a == "--help" || a == "-h"))
    else {
        let cli = sibling(&exe, "hexu-paseo");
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
    let plugins = gateway_plugins::Plugins::start()?;
    let listener = listener_config::ListenerConfig::from_env(launch.listen()?, plugins.origin()?)?;
    if let Some(url) = listener.public_url {
        eprintln!("hexu-server: configured public URL {url}");
    }
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?
        .block_on(gateway::run::<PaseoBackend>(listener.bind, launch))
}

/// macOS reports the path that started the program, which can be a link outside the release folder.
fn real_path(exe: PathBuf) -> PathBuf {
    // Windows runs no links here, and its canonical paths have a prefix that some programs reject.
    if cfg!(windows) {
        return exe;
    }
    fs::canonicalize(&exe).unwrap_or(exe)
}

fn sibling(exe: &Path, name: &str) -> PathBuf {
    exe.with_file_name(format!("{name}{}", env::consts::EXE_SUFFIX))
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn a_linked_executable_finds_the_programs_of_its_release() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let release = root.join("opt/hexu/release-1");
        fs::create_dir_all(&release).unwrap();
        fs::create_dir(root.join("bin")).unwrap();
        fs::write(release.join("hexu-server"), "").unwrap();
        symlink("release-1", root.join("opt/hexu/current")).unwrap();
        let link = root.join("bin/hexu-server");
        symlink(root.join("opt/hexu/current/hexu-server"), &link).unwrap();

        let exe = real_path(link);
        assert_eq!(sibling(&exe, "hexu-paseo"), release.join("hexu-paseo"));
        assert_eq!(
            sibling(&exe, "hexu-paseo-daemon"),
            release.join("hexu-paseo-daemon")
        );
        let gone = root.join("gone/hexu-server");
        assert_eq!(real_path(gone.clone()), gone);
    }
}
