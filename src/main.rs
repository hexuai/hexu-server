//! Extract the bundled release once and run its CLI.
use std::ffi::{OsStr, OsString};
use std::io::{self, BufReader};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::{env, fs};

#[allow(dead_code, reason = "the server uses the rest")]
mod crash;

const BUFFER_BYTES: usize = 1 << 20;
const PROGRAM: &str = if cfg!(windows) {
    "hexu-server.exe"
} else {
    "hexu-server"
};

#[cfg(not(test))]
fn main() {
    crash::install();
    let payload = include_bytes!(env!("HEXU_SERVER_PAYLOAD"));
    let id = include_str!(env!("HEXU_SERVER_PAYLOAD_ID")).trim_end_matches(['\r', '\n']);
    if let Err(error) = run(payload, id, env::args_os().skip(1).collect()) {
        eprintln!("hexu-server: {error}");
        std::process::exit(1);
    }
}

fn run(payload: &[u8], id: &str, args: Vec<OsString>) -> io::Result<()> {
    if let [arg] = args.as_slice() {
        if let Some(path) = unpack_path(arg) {
            return unpack(payload, path).map_err(|error| {
                io::Error::new(
                    error.kind(),
                    format!("cannot unpack into {}: {error}", path.display()),
                )
            });
        }
    }
    if id.len() != 16 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid release identifier",
        ));
    }
    let dir = data_dir()
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "no home folder to unpack into: set HEXU_SERVER_DIR",
            )
        })?
        .join(id);
    let program = dir.join(PROGRAM);
    match fs::metadata(&program) {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if let Err(error) = unpack(payload, &dir) {
                // A concurrent start may have installed the same release.
                fs::metadata(&program).map_err(|_| error)?;
            }
        }
        Err(error) => return Err(error),
    }
    let mut command = Command::new(&program);
    command.args(args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(command.exec())
    }
    #[cfg(not(unix))]
    {
        let status = command.status()?;
        let exit = crash::Exit::of(status);
        if exit.fault().is_some() {
            let crash = crash::Crash {
                process: "hexu-server".into(),
                exit,
                version: env!("CARGO_PKG_VERSION").into(),
                ..crash::Crash::default()
            };
            crash.report();
        }
        std::process::exit(status.code().unwrap_or(1))
    }
}

fn unpack_path(arg: &OsStr) -> Option<&Path> {
    let path = arg.as_encoded_bytes().strip_prefix(b"--unpack=")?;
    // The ASCII prefix ends at a character boundary in OsStr's encoding.
    Some(Path::new(unsafe {
        OsStr::from_encoded_bytes_unchecked(path)
    }))
}

fn data_dir() -> Option<PathBuf> {
    let value = |name| {
        env::var_os(name)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    if let Some(dir) = value("HEXU_SERVER_DIR").or_else(|| value("HEXUD_DIR")) {
        return Some(dir);
    }
    let name = if cfg!(windows) {
        "LOCALAPPDATA"
    } else {
        "XDG_DATA_HOME"
    };
    let base = value(name).or_else(|| value("HOME").map(|home| home.join(".local/share")))?;
    Some(base.join("hexu-server"))
}

fn unpack(payload: &[u8], target: &Path) -> io::Result<()> {
    absent(target)?;
    let parent = target
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".hexu-server-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o777));
    }
    let staging = builder.tempdir_in(parent)?;
    let decoder = zstd::stream::read::Decoder::new(payload)?;
    let mut archive = tar::Archive::new(BufReader::with_capacity(BUFFER_BYTES, decoder));
    archive.set_preserve_mtime(false);
    archive.unpack(staging.path())?;
    // Reject corrupt or incomplete bundles before advertising the new release.
    fs::metadata(staging.path().join(PROGRAM))?;
    publish(staging.path(), target)
}

fn absent(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "destination exists",
        )),
    }
}

fn publish(staging: &Path, target: &Path) -> io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        renameat_with(CWD, staging, CWD, target, RenameFlags::NOREPLACE)?;
        Ok(())
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        unsafe extern "system" {
            fn MoveFileW(existing_file_name: *const u16, new_file_name: *const u16) -> i32;
        }
        let wide = |path: &Path| -> Vec<u16> {
            path.as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect()
        };
        let from = wide(staging);
        let to = wide(target);
        if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        absent(target)?;
        fs::rename(staging, target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(with_program: bool) -> Vec<u8> {
        let mut tar = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(3);
        header.set_mode(0o755);
        let name = if with_program { PROGRAM } else { "readme" };
        tar.append_data(&mut header, name, &b"cli"[..]).unwrap();
        zstd::stream::encode_all(&tar.into_inner().unwrap()[..], 1).unwrap()
    }

    #[test]
    fn extracts_a_complete_bundle_and_refuses_to_replace_it() {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("a/release");
        let args = [OsString::from(format!("--unpack={}", target.display()))];
        run(&payload(true), "unused", args.to_vec()).unwrap();
        assert_eq!(fs::read(target.join(PROGRAM)).unwrap(), b"cli");
        assert_eq!(
            run(&payload(true), "unused", args.to_vec())
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read_dir(target.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn removes_staging_for_an_incomplete_bundle() {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("release");
        assert!(unpack(&payload(false), &target).is_err());
        assert!(!target.exists());
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 0);
    }

    #[test]
    fn only_one_concurrent_unpack_publishes() {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("release");
        let payload = payload(true);
        let (other, first) = std::thread::scope(|scope| {
            let other = scope.spawn(|| unpack(&payload, &target));
            let first = unpack(&payload, &target);
            (other.join().unwrap(), first)
        });
        assert_ne!(other.is_ok(), first.is_ok());
        assert_eq!(fs::read(target.join(PROGRAM)).unwrap(), b"cli");
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn preserves_symlinks_and_file_permissions() {
        let mut tar = tar::Builder::new(Vec::new());
        let mut exec = tar::Header::new_gnu();
        exec.set_size(3);
        exec.set_mode(0o755);
        tar.append_data(&mut exec, PROGRAM, &b"cli"[..]).unwrap();

        let mut data = tar::Header::new_gnu();
        data.set_size(4);
        data.set_mode(0o644);
        tar.append_data(&mut data, "sub/data.txt", &b"data"[..])
            .unwrap();

        #[cfg(unix)]
        {
            let mut link = tar::Header::new_gnu();
            link.set_entry_type(tar::EntryType::Symlink);
            link.set_size(0);
            link.set_mode(0o777);
            tar.append_link(&mut link, "bin-link", PROGRAM).unwrap();
        }

        let payload = zstd::stream::encode_all(&tar.into_inner().unwrap()[..], 1).unwrap();
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("release");
        unpack(&payload, &target).unwrap();

        assert_eq!(fs::read(target.join(PROGRAM)).unwrap(), b"cli");
        assert_eq!(fs::read(target.join("sub/data.txt")).unwrap(), b"data");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let exec_mode = fs::metadata(target.join(PROGRAM))
                .unwrap()
                .permissions()
                .mode();
            let data_mode = fs::metadata(target.join("sub/data.txt"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(exec_mode & 0o111, 0o111);
            assert_eq!(data_mode & 0o111, 0);

            let link_meta = fs::symlink_metadata(target.join("bin-link")).unwrap();
            assert!(link_meta.file_type().is_symlink());
            assert_eq!(
                fs::read_link(target.join("bin-link")).unwrap(),
                Path::new(PROGRAM)
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_to_replace_a_dangling_symlink() {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("release");
        std::os::unix::fs::symlink(directory.path().join("missing"), &target).unwrap();
        let error = unpack(&payload(true), &target).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert!(fs::symlink_metadata(&target).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn removes_staging_for_corrupt_payload() {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("release");
        let valid = payload(true);
        let truncated = &valid[..valid.len() / 2];
        assert!(unpack(truncated, &target).is_err());
        assert!(!target.exists());
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 0);
        assert!(unpack(b"not zstd", &target).is_err());
        assert!(!target.exists());
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 0);
    }

    #[test]
    fn rejects_invalid_release_identifier() {
        let error = run(&[], "not-a-hex-id", Vec::new()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }
}
