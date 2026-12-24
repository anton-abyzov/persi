//! `enable` and `disable`, which a person runs through pkexec.
use super::polkit::{Process, is_silent};
use super::store::{remove, write_whole};
use super::systemd::Systemd;
use super::users;
use crate::conf::{self, Conf, Entry};
use crate::{armed, pem};
use ed25519_compact::{KeyPair, Seed};
use std::fs::{self, DirBuilder, Permissions};
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt, chown};
use std::path::Path;
use zeroize::Zeroizing;

const STATE: &str = "/var/lib/persi-screen";
const SERVICE_USER: &str = "persi-screen";
const ENABLE: &str = "dev.persi.screen.enable";

pub enum Failure {
    /// The system would approve this without asking anyone.
    Silent,
    /// Hosting is on for another user.
    OtherUser,
    Failed(String),
}

impl Failure {
    pub fn exit_code(&self) -> u8 {
        match self {
            Self::Failed(_) => 1,
            Self::Silent => 3,
            Self::OtherUser => 4,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Failed(why) => why,
            Self::Silent => "this system approves the request without asking a person",
            Self::OtherUser => "sharing is on for another user: turn it off first",
        }
    }
}

impl<E: std::fmt::Display> From<E> for Failure {
    fn from(error: E) -> Self {
        Self::Failed(error.to_string())
    }
}

/// The person who ran pkexec. pkexec sets this after it cleared the environment.
fn caller() -> Result<Entry, Failure> {
    if !rustix::process::geteuid().is_root() {
        return Err(Failure::Failed("run this through pkexec".into()));
    }
    let uid = std::env::var("PKEXEC_UID")
        .ok()
        .and_then(|uid| uid.parse().ok());
    let entry = uid.filter(|uid| *uid != 0).and_then(users::by_uid);
    entry
        .filter(|entry| conf::is_user_name(&entry.name) && entry.name != "root")
        .ok_or_else(|| Failure::Failed("run this through pkexec as an ordinary user".into()))
}

/// Refuses when polkit approves without a person, which it can be set up to do. pkexec has become
/// this program, so its parent is the program that ran it.
fn refuse_silent(uid: u32) -> Result<(), Failure> {
    let parent = rustix::process::getppid().ok_or("no parent process")?;
    let pid = parent.as_raw_nonzero().get().unsigned_abs();
    let owner = fs::metadata(format!("/proc/{pid}"))?.uid();
    let parent = Process::read(pid, uid).filter(|_| owner == uid);
    if is_silent(parent.ok_or("the program that asked is gone")?, ENABLE)? {
        return Err(Failure::Silent);
    }
    Ok(())
}

/// Makes the service's folder with a new key in it. Grants belong to a key, so the old folder goes.
fn make_state(service: &Entry) -> io::Result<String> {
    match fs::remove_dir_all(STATE) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    DirBuilder::new().mode(0o700).create(STATE)?;
    let mut seed = Zeroizing::new([0u8; 32]);
    rustix::rand::getrandom(seed.as_mut_slice(), rustix::rand::GetRandomFlags::empty())?;
    let pair = KeyPair::from_seed(Seed::new(*seed));
    let key = Path::new(STATE).join("host-key.pem");
    write_whole(&key, pem::private_key(&seed).as_bytes(), 0o600)?;
    chown(&key, Some(service.uid), Some(service.gid))?;
    // Last: until now nobody but root could reach into the folder.
    chown(STATE, Some(service.uid), Some(service.gid))?;
    Ok(pem::public_key(&pair.pk))
}

fn make_etc() -> io::Result<()> {
    let folder = Path::new(conf::PATH).parent().expect("a folder");
    match DirBuilder::new().mode(0o755).create(folder) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
        _ => {}
    }
    let meta = folder.symlink_metadata()?;
    if !meta.is_dir() || meta.uid() != 0 {
        return Err(io::Error::other("the settings folder is not root's"));
    }
    fs::set_permissions(folder, Permissions::from_mode(0o755))
}

pub fn enable() -> Result<(), Failure> {
    let user = caller()?;
    let now = fs::read_to_string(conf::PATH).ok();
    if let Some(text) = now
        && conf::parse(&text).is_none_or(|conf| conf.uid != user.uid)
    {
        return Err(Failure::OtherUser);
    }
    refuse_silent(user.uid)?;
    let service = users::by_name(SERVICE_USER)
        .filter(|entry| entry.uid != 0 && entry.gid != 0)
        .ok_or("the service's own account is missing")?;
    let systemd = Systemd::connect()?;
    systemd.stop()?;
    let turn_on = || -> Result<(), Failure> {
        make_etc()?;
        let public = make_state(&service)?;
        write_whole(Path::new(conf::PUBLIC_KEY_PATH), public.as_bytes(), 0o644)?;
        let conf = Conf {
            v: 1,
            uid: user.uid,
            user: user.name.clone(),
        };
        // The app takes this file for "on", so it comes last.
        write_whole(Path::new(conf::PATH), &serde_json::to_vec(&conf)?, 0o644)?;
        Ok(systemd.turn_on()?)
    };
    turn_on().inspect_err(|_| {
        if let Err(error) = turn_off(&systemd) {
            eprintln!("turning it off again: {}", error.message());
        }
    })
}

/// Stops the service and removes everything `enable` made. Every step is tried.
fn turn_off(systemd: &Systemd) -> Result<(), Failure> {
    let forgotten = systemd.forget().map_err(|error| error.to_string());
    let removed = forget_user().map_err(|error| error.to_string());
    let stopped = systemd.stop();
    let state = match fs::remove_dir_all(STATE) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error.to_string()),
        _ => Ok(()),
    };
    // Stopping locks what was armed. Left over, it could only be a session that ended.
    let armed = remove(Path::new(armed::PATH)).map_err(|error| error.to_string());
    for step in [stopped, removed, forgotten, state, armed] {
        step?;
    }
    Ok(())
}

/// Removes the two files that say that hosting is on.
pub fn forget_user() -> io::Result<()> {
    remove(Path::new(conf::PATH))?;
    remove(Path::new(conf::PUBLIC_KEY_PATH))
}

pub fn disable() -> Result<(), Failure> {
    caller()?;
    turn_off(&Systemd::connect()?)
}
