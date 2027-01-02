//! The unpacked service. The payload launcher in main.rs runs this binary.
mod backend;
mod capability_scope;
mod crash;
mod daemon_log;
mod gateway;
mod handover;
mod listener_config;
mod systemd;

use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use backend::paseo::{Launch, PaseoBackend};

const RELEASE_TAG: Option<&str> = option_env!("HEXU_SERVER_RELEASE_TAG");

/// Keeps Windows background daemon processes detached from the calling console
/// without flashing a console window (`CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`).
#[cfg(any(windows, test))]
pub(crate) const WINDOWS_DETACHED_BACKGROUND_FLAGS: u32 = 0x0800_0000 | 0x0000_0200;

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
    let mut command_line = env::args_os();
    let invoked_as = command_line.next().unwrap_or_default();
    let args = command_line.collect::<Vec<_>>();
    let is_paseo = Path::new(&invoked_as).file_stem().is_some_and(|name| name == "paseo");
    if let [flag] = args.as_slice()
        && (flag == "--version" || flag == "-V")
        && !is_paseo
        && let Some(tag) = RELEASE_TAG.filter(|tag| !tag.is_empty())
    {
        // Installers use this command to check that the bundled backend can run.
        let status = Command::new(sibling(&exe, "hexu-paseo"))
            .arg("--version")
            .stdout(Stdio::null())
            .status()?;
        if status.success() {
            println!("{tag}");
        }
        return Ok(status.code().unwrap_or(1));
    }

    if let [daemon, sub, rest @ ..] = args.as_slice()
        && daemon == "daemon"
        && sub == "handover"
    {
        return handover::run_cli(rest);
    }

    let (name, options) = match args.as_slice() {
        [daemon, run, rest @ ..] if daemon == "daemon" && run == "run" => ("daemon run", rest),
        [serve, rest @ ..] if serve == "serve" => ("serve", rest),
        _ => {
            let cli = sibling(&exe, "hexu-paseo");
            let mut cmd = Command::new(cli);
            cmd.args(&args);
            #[cfg(windows)]
            if matches!(args.first().and_then(|s| s.to_str()), Some("daemon"))
                && matches!(
                    args.get(1).and_then(|s| s.to_str()),
                    Some("start" | "restart" | "reload")
                )
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(WINDOWS_DETACHED_BACKGROUND_FLAGS);
            }
            return passthrough(&mut cmd);
        }
    };
    if options.iter().any(|option| option == "--help" || option == "-h") {
        let program = if is_paseo { "paseo" } else { "hexu-server" };
        println!(
            r#"Usage: {program} {name} [options]

Run Hexu Server in the foreground.

Options:
  --home <path>      Daemon home (PASEO_HOME or ~/.paseo)
  --listen <target>  Listen on an address, socket, or named pipe
  --port <port>      Listen on 127.0.0.1 at this port
  -h, --help         Show this help

Without a listen option, use PASEO_LISTEN, daemon.listen in config.json,
or PORT, in that order. The default is 127.0.0.1:6767."#
        );
        return Ok(0);
    }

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

#[cfg(test)]
mod flag_tests {
    use super::WINDOWS_DETACHED_BACKGROUND_FLAGS;

    #[test]
    fn windows_detached_background_flags_avoid_mutually_exclusive_detached_process() {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        assert_eq!(
            WINDOWS_DETACHED_BACKGROUND_FLAGS,
            CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
        );
        assert_eq!(WINDOWS_DETACHED_BACKGROUND_FLAGS & DETACHED_PROCESS, 0);
    }
}
