//! Plays the rules' side of the link from a script, to drive the broker without the app:
//!
//!   persi-screen-broker run /path/to/rules_side /path/to/script
//!
//! Script lines (`#` starts a comment):
//!   send TYPE [JSON]        one message, TYPE in hex
//!   repeat COUNT MS JSON    a picture request COUNT times, MS apart, with "id" filled in
//!   unlock FILE             an unlock line with the password in FILE
//!   save FOLDER             keep later pictures there (they show the screen: mind the folder)
//!   wait MS                 go on reading for a while
//! What the broker sends is printed, one line each. The end of the script closes the link.
use persi_screen_broker::frame::{self, Frame};
use serde_json::Value;
use std::fs::File;
use std::os::fd::FromRawFd;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};
use std::{env, fs, io, thread};

fn print(started: Instant, frame: &Frame, folder: &Option<String>, count: usize) {
    let at = started.elapsed().as_millis();
    let payload = frame.payload.as_slice();
    if frame.kind != frame::PICTURE {
        let text = String::from_utf8_lossy(payload);
        println!("{at} {:02x} {text}", frame.kind);
        return;
    }
    let Some((header, jpeg)) = frame::split_picture(payload) else {
        return println!("{at} 90 malformed");
    };
    let header = String::from_utf8_lossy(header);
    println!("{at} 90 {header} jpeg={}", jpeg.len());
    if let Some(folder) = folder.as_ref().filter(|_| !jpeg.is_empty()) {
        let _ = fs::write(format!("{folder}/{count:04}.jpg"), jpeg);
    }
}

fn unlock_line(file: &str) -> io::Result<Vec<u8>> {
    let password = fs::read(file)?;
    let password = password.trim_ascii_end();
    let mut record = [0u8; 256];
    record[0] = password.len() as u8;
    record[1..=password.len()].copy_from_slice(password);
    let hex: String = record.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!(r#"{{"t":"unlock","h":"{hex}"}}"#).into_bytes())
}

fn main() -> io::Result<()> {
    let script = env::args().nth(1).expect("a script");
    let script = fs::read_to_string(script)?;
    // SAFETY: the broker passes the link as file descriptor 3, and nothing else here uses it.
    let mut link = UnixStream::from(unsafe { std::os::fd::OwnedFd::from_raw_fd(3) });
    let mut reading = link.try_clone()?;
    let started = Instant::now();
    let (folders, folder) = std::sync::mpsc::channel::<String>();
    thread::spawn(move || {
        let (mut keep, mut count) = (None, 0);
        while let Ok(Some(frame)) = frame::read(&mut reading, frame::TO_RULES_MAX) {
            keep = folder.try_iter().last().or(keep);
            print(started, &frame, &keep, count);
            count += 1;
        }
        println!("{} link closed", started.elapsed().as_millis());
        std::process::exit(0);
    });
    let mut send =
        |kind: u8, payload: &[u8]| frame::write(&mut link, kind, &[payload], frame::TO_BROKER_MAX);
    let mut next = 1u64;
    let pause = |ms: &str| thread::sleep(Duration::from_millis(ms.parse().unwrap_or(0)));
    for line in script.lines().filter(|line| !line.starts_with('#')) {
        let (word, rest) = line.split_once(' ').unwrap_or((line, ""));
        match word {
            "send" => {
                let (kind, payload) = rest.split_once(' ').unwrap_or((rest, ""));
                let kind = u8::from_str_radix(kind, 16).expect("a hex type");
                send(kind, payload.as_bytes())?;
            }
            "repeat" => {
                let mut parts = rest.splitn(3, ' ');
                let mut part = || parts.next().expect("COUNT MS JSON");
                let (count, ms, ask) = (part(), part(), part());
                let mut ask: Value = serde_json::from_str(ask)?;
                for _ in 0..count.parse().unwrap_or(0) {
                    ask["id"] = next.into();
                    next += 1;
                    send(frame::TAKE_PICTURE, ask.to_string().as_bytes())?;
                    pause(ms);
                }
            }
            "unlock" => send(frame::LINE, &unlock_line(rest)?)?,
            "save" => {
                File::create(format!("{rest}/.keep"))?;
                let _ = folders.send(rest.to_owned());
            }
            "wait" => pause(rest),
            _ => {}
        }
    }
    Ok(())
}
