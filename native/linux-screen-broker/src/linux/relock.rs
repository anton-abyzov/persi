//! `relock-if-armed`: what systemd runs after the service ended in any way.
use super::locker::{SETTLE, lock};
use super::logind::Logind;
use super::seat::Seat;
use super::store::ArmedFile;
use crate::armed::Armed;
use crate::conf;
use crate::session::Who;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

const PATIENCE: Duration = Duration::from_secs(20);

pub fn run() -> Result<(), String> {
    let mut file = ArmedFile::open();
    let Some(armed) = file.get().cloned() else {
        return Ok(());
    };
    let logind = Logind::connect().map_err(|error| error.to_string())?;
    let conf = std::fs::read_to_string(conf::PATH).ok();
    let uid = conf
        .and_then(|text| conf::parse(&text))
        .map_or(0, |conf| conf.uid);
    let seat = Seat::new(logind, uid, Box::new(|| {}));
    let session = match armed {
        Armed::Session(id) => id,
        Armed::Login => {
            let now = seat.fresh().reading;
            match now.session.filter(|_| now.who == Who::User) {
                Some(id) => id,
                // Nobody signed in yet. The service looks again when it is back.
                None => return Ok(()),
            }
        }
    };
    // An unlock may have been asked for just before the end, so the lock has to hold for a while.
    if lock(&seat, &session, PATIENCE, SETTLE, &AtomicBool::new(false)) {
        file.disarm();
        Ok(())
    } else {
        Err("the session could not be locked".into())
    }
}
