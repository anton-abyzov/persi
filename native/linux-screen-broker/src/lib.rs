//! The privileged half of Shared Desktop hosting on Linux.
//!
//! The modules at this level decide and never touch the machine, so their tests run on any system.
//! `linux` does the work: the display, the virtual input devices, logind, polkit and PAM.
pub mod approval;
pub mod armed;
pub mod conf;
pub mod control;
pub mod desk;
pub mod edid;
pub mod frame;
pub mod gate;
pub mod hold;
pub mod inbound;
pub mod keys;
pub mod layout;
pub mod locking;
pub mod owed;
pub mod pem;
pub mod picture;
pub mod session;
pub mod unlock;
pub mod wheel;

#[cfg(target_os = "linux")]
pub mod linux;
