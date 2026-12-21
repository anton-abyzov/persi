//! The Persi Jarvis helper for Windows as a library, so `tests/fixtures.rs` reads the same
//! protocol code the executable runs and the desktop tests drive the same session. `main.rs`
//! holds only the process: arguments and the pipe; `runtime.rs` holds the session and the stop.

pub mod dispatch;
pub mod pipe;
pub mod protocol;
pub mod runtime;

pub mod access;
pub mod apps;
pub mod capture;
pub mod displays;
pub mod gestures;
pub mod hooks;
pub mod input;
pub mod integrity;
pub mod keys;
pub mod layout;
pub mod mask;
pub mod os;
pub mod overlay;
pub mod session;
pub mod share;
pub mod speech;
pub mod uia;
pub mod winlist;
