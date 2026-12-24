//! persi-live-control.exe, the Persi Jarvis helper for Windows. It speaks protocol version 7 of
//! packages/shared/src/liveAgent/protocol.ts over the agent pipe (see `pipe.rs`); `runtime.rs`
//! runs the session behind `dispatch.rs` and `protocol.rs` reads each request.
//!
//! It stops on the end of stdin, of the pipe or of its parent, and on every stop reason of the
//! session, all through `runtime::Stopper::stop`: one release through the ledger, one `stop`
//! event with `released` from it, then exit, within 2 s.
//!
//! `--agent-apps` prints the app picker's one-line listing (apps.rs `agent_apps_line`) on
//! stdout and exits, with no pipe and no session, as the Mac helper's `--agent-apps` does.
//!
//! Exit codes: 0 after a stop or a listing, 2 when the pipe is missing, the listing cannot be
//! written or the arguments are wrong, 3 on a Windows older than build 19041 (os.rs), checked
//! before the pipe opens, as the Mac helper exits with 3 on an older macOS.

#![cfg_attr(windows, windows_subsystem = "windows")]

use persi_live_control::runtime::{Options as Session, Runtime};
use persi_live_control::{access, apps, os, pipe};
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

struct Options {
    parent_pid: Option<u32>,
    /// Test only: names the slot 3 transport on stderr, and writes one `permissions` event a
    /// moment after the hello reply while the reader waits, to prove both directions run at once.
    pipe_probe: bool,
    /// Test only, `--os-build <n>`: the build check reads the lower of this and the real build
    /// (`os::effective`), so it can make the helper refuse but never let an older Windows run it.
    os_build: Option<u32>,
}

fn options() -> Option<Options> {
    let mut args = std::env::args().skip(1);
    let mut agent = false;
    let mut options = Options {
        parent_pid: None,
        pipe_probe: false,
        os_build: None,
    };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--agent" => agent = true,
            "--parent-pid" => options.parent_pid = Some(args.next()?.parse().ok()?),
            "--pipe-probe" => options.pipe_probe = true,
            "--os-build" => options.os_build = Some(args.next()?.parse().ok()?),
            _ => return None,
        }
    }
    agent.then_some(options)
}

fn main() {
    if std::env::args().skip(1).eq(["--agent-apps"]) {
        use std::io::Write;
        let mut out = std::io::stdout().lock();
        let written = writeln!(out, "{}", apps::agent_apps_line()).and_then(|()| out.flush());
        std::process::exit(if written.is_ok() { 0 } else { 2 });
    }
    let Some(options) = options() else {
        std::process::exit(2)
    };
    // Before the pipe: an older Windows is refused as the Mac refuses an older macOS.
    if cfg!(windows) && os::check(|| os::effective(os::build(), options.os_build)).is_err() {
        std::process::exit(os::EXIT_UNSUPPORTED)
    }
    let (mut reader, writer, transport) = match pipe::open_from_env() {
        Ok(opened) => opened,
        Err(_) => std::process::exit(2),
    };
    if options.pipe_probe {
        use std::io::Write;
        let _ = writeln!(std::io::stderr(), "slot3: {}", transport.name());
    }
    let mut runtime = Runtime::new(
        Arc::new(writer),
        Box::new(|| std::process::exit(0)),
        Session {
            parent_pid: options.parent_pid,
            own_windows_ordinary: false,
        },
    );
    let stopper = runtime.stopper();
    {
        let stopper = stopper.clone();
        pipe::watch_liveness(move || stopper.stop("pipe_closed"));
    }
    if let Some(pid) = options.parent_pid {
        let stopper = stopper.clone();
        pipe::watch_parent(pid, move || stopper.stop("quit"));
    }

    while let Some(line) = reader.next_line() {
        let greeted = runtime.greeted();
        runtime.receive(&line);
        if options.pipe_probe && !greeted && runtime.greeted() {
            // Through the session's own writer, so nothing follows a `stop` event.
            let events = runtime.events();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                events.emit(json!({"event": "permissions", "permissions": access::report()}));
            });
        }
    }
    stopper.stop("pipe_closed");
    // The stop exits the process; this is reached only if it returned.
    std::process::exit(0)
}
