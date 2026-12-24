//! `enable` and `disable`, which a person runs through pkexec.
use super::polkit::{Process, is_silent};
use super::relock;
use super::store::{ArmedFile, remove, write_whole};
use super::systemd::Systemd;
use super::users;
use crate::conf::{self, Conf, Entry};
use crate::pem;
use ed25519_compact::{KeyPair, Seed};
use std::fs::{self, DirBuilder, Permissions};
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt, chown};
use std::path::Path;
use zeroize::Zeroizing;

const STATE: &str = "/var/lib/persi-screen";
/// Whose the folder is, kept while sharing is off. Not in the folder: the service can write there.
const OWNER: &str = "/etc/persi/screen-host.owner";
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

/// Whether the service's folder is this user's from an earlier time. What it holds was approved by
/// that user, so for anyone else it goes.
fn is_kept(service: &Entry, uid: u32) -> bool {
    let owner = fs::read_to_string(OWNER).ok();
    let same = owner.is_some_and(|text| text.trim() == uid.to_string());
    let folder = Path::new(STATE).symlink_metadata();
    same && folder.is_ok_and(|meta| meta.is_dir() && meta.uid() == service.uid)
}

fn remove_folder(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Prepares the service's folder and puts a new key in it. Returns the public key.
fn make_state(service: &Entry, uid: u32) -> io::Result<String> {
    if !is_kept(service, uid) {
        remove(Path::new(OWNER))?;
        remove_folder(Path::new(STATE))?;
        DirBuilder::new().mode(0o700).create(STATE)?;
        chown(STATE, Some(service.uid), Some(service.gid))?;
        write_whole(Path::new(OWNER), uid.to_string().as_bytes(), 0o644, None)?;
    }
    let mut seed = Zeroizing::new([0u8; 32]);
    rustix::rand::getrandom(seed.as_mut_slice(), rustix::rand::GetRandomFlags::empty())?;
    let pair = KeyPair::from_seed(Seed::new(*seed));
    let owner = Some((service.uid, service.gid));
    let key = Path::new(STATE).join("host-key.pem");
    // The service could have put a folder in the way, which a file does not replace.
    for path in [key.with_extension("new"), key.clone()] {
        if path.symlink_metadata().is_ok_and(|meta| meta.is_dir()) {
            remove_folder(&path)?;
        }
    }
    write_whole(&key, pem::private_key(&seed).as_bytes(), 0o600, owner)?;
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
        let public = make_state(&service, user.uid)?;
        write_whole(
            Path::new(conf::PUBLIC_KEY_PATH),
            public.as_bytes(),
            0o644,
            None,
        )?;
        let conf = Conf {
            v: 1,
            uid: user.uid,
            user: user.name.clone(),
        };
        // The app takes this file for "on", so it comes last.
        write_whole(
            Path::new(conf::PATH),
            &serde_json::to_vec(&conf)?,
            0o644,
            None,
        )?;
        Ok(systemd.turn_on()?)
    };
    turn_on().inspect_err(|_| drop(turn_off(&systemd)))
}

/// Turns sharing off and locks what was opened from another device. The service's folder stays for
/// the next time. Every step is tried.
fn turn_off(systemd: &Systemd) -> Result<(), Failure> {
    let removed = forget_user().map_err(|error| error.to_string());
    let forgotten = systemd.forget().map_err(|error| error.to_string());
    let stopped = systemd.stop();
    // The unit's stop step did this already, unless it failed.
    let locked = relock::run();
    if locked.is_ok() {
        // Nobody signed in, and nobody is left to look out for it.
        ArmedFile::open().disarm();
    }
    for step in [removed, forgotten, stopped, locked] {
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
