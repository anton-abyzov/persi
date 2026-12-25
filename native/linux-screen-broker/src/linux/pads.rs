//! The virtual keyboard and pointers. The kernel removes them, and lets go of every key, when this
//! process ends in any way.
use crate::control::{Button, Pad};
use crate::keys::KEYS;
use crate::layout::{AXIS_MAX, neighbour};
use crate::wheel::Turn;
use evdev::uinput::{VirtualDevice, VirtualDeviceBuilder};
use evdev::{
    AbsInfo, AbsoluteAxisCode, AttributeSet, BusType, EventType, InputEvent, InputId, KeyCode,
    RelativeAxisCode, UinputAbsSetup,
};
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

/// How long udev may take to set up the new devices, together: the rules wait 3 seconds for both.
const SETTING_UP: Duration = Duration::from_secs(2);
/// How long the desktop takes to start listening to it after that.
const NOTICED: Duration = Duration::from_millis(250);

fn build<'a>(name: &'a str, product: u16) -> io::Result<VirtualDeviceBuilder<'a>> {
    let id = InputId::new(BusType::BUS_VIRTUAL, 0x1209, product, 1);
    Ok(VirtualDevice::builder()?.name(name).input_id(id))
}

/// Now, on the clock udev writes down, in microseconds.
fn monotonic() -> u64 {
    let now = rustix::time::clock_gettime(rustix::time::ClockId::Monotonic);
    now.tv_sec.unsigned_abs() * 1_000_000 + now.tv_nsec.unsigned_abs() / 1000
}

/// Whether udev set up the node with this number after `since`. Numbers are given out again, and the
/// record of the device before may still be there.
fn is_set_up(minor: u32, since: u64) -> bool {
    let record = std::fs::read_to_string(format!("/run/udev/data/c13:{minor}"));
    let at = record.ok().and_then(|text| {
        text.lines()
            .find_map(|line| line.strip_prefix("I:")?.parse::<u64>().ok())
    });
    at.is_some_and(|at| at >= since)
}

/// The event node of a device made after `since`, once udev is done with it.
fn node(device: &mut VirtualDevice, since: u64, deadline: Instant) -> io::Result<PathBuf> {
    loop {
        for path in device.enumerate_dev_nodes_blocking()?.flatten() {
            let meta = path.metadata();
            if meta.is_ok_and(|meta| is_set_up(rustix::fs::minor(meta.rdev()), since)) {
                return Ok(path);
            }
        }
        if Instant::now() > deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "udev did not set up the device",
            ));
        }
        thread::sleep(Duration::from_millis(10));
    }
}

/// Passwords are typed on the keyboard at the login screen. Without the rule that ships beside this
/// program, members of the group `input` could read them.
fn require_private(node: &Path) -> io::Result<()> {
    let meta = node.metadata()?;
    if meta.uid() == 0 && meta.gid() == 0 && meta.mode() & 0o777 == 0o600 {
        return Ok(());
    }
    Err(io::Error::new(
        io::ErrorKind::PermissionDenied,
        "others than root could read the virtual keyboard: is its udev rule installed?",
    ))
}

fn send(device: &mut VirtualDevice, events: &[(EventType, u16, i32)]) {
    let events: Vec<_> = events
        .iter()
        .map(|(kind, code, value)| InputEvent::new(kind.0, *code, *value))
        .collect();
    if let Err(error) = device.emit(&events) {
        eprintln!("input: {error}");
    }
}

/// The keyboard and the absolute pointer of one control run.
pub struct Pads {
    keyboard: VirtualDevice,
    pointer: VirtualDevice,
    last: Option<(i32, i32)>,
}

impl Pads {
    pub fn open() -> io::Result<Self> {
        let since = monotonic();
        let deadline = Instant::now() + SETTING_UP;
        let keys: AttributeSet<KeyCode> = KEYS.iter().map(|(_, code)| KeyCode(*code)).collect();
        let mut keyboard = build("Persi Virtual Keyboard", 1)?
            .with_keys(&keys)?
            .build()?;
        let private = node(&mut keyboard, since, deadline)?;
        require_private(&private)?;
        let buttons: AttributeSet<KeyCode> =
            [KeyCode::BTN_LEFT, KeyCode::BTN_RIGHT, KeyCode::BTN_MIDDLE]
                .into_iter()
                .collect();
        let wheels: AttributeSet<RelativeAxisCode> = [
            RelativeAxisCode::REL_WHEEL,
            RelativeAxisCode::REL_HWHEEL,
            RelativeAxisCode::REL_WHEEL_HI_RES,
            RelativeAxisCode::REL_HWHEEL_HI_RES,
        ]
        .into_iter()
        .collect();
        let axis = |code| UinputAbsSetup::new(code, AbsInfo::new(0, 0, AXIS_MAX, 0, 0, 0));
        let mut pointer = build("Persi Virtual Pointer", 2)?
            .with_keys(&buttons)?
            .with_relative_axes(&wheels)?
            .with_absolute_axis(&axis(AbsoluteAxisCode::ABS_X))?
            .with_absolute_axis(&axis(AbsoluteAxisCode::ABS_Y))?
            .build()?;
        node(&mut pointer, since, deadline)?;
        thread::sleep(NOTICED);
        require_private(&private)?;
        Ok(Self {
            keyboard,
            pointer,
            last: None,
        })
    }

    fn place(&mut self, x: i32, y: i32) {
        let absolute = EventType::ABSOLUTE;
        let (across, down) = (AbsoluteAxisCode::ABS_X.0, AbsoluteAxisCode::ABS_Y.0);
        send(
            &mut self.pointer,
            &[(absolute, across, x), (absolute, down, y)],
        );
    }
}

impl Pad for Pads {
    fn key(&mut self, code: u16, down: bool) {
        send(
            &mut self.keyboard,
            &[(EventType::KEY, code, i32::from(down))],
        );
    }

    fn button(&mut self, button: Button, down: bool) {
        let code = match button {
            Button::Left => KeyCode::BTN_LEFT,
            Button::Right => KeyCode::BTN_RIGHT,
            Button::Middle => KeyCode::BTN_MIDDLE,
        };
        send(
            &mut self.pointer,
            &[(EventType::KEY, code.0, i32::from(down))],
        );
    }

    fn point(&mut self, x: i32, y: i32) {
        // The kernel drops an axis value equal to its last one, though another device may have
        // moved the pointer since. The first point may equal the axes' starting value.
        let (last_x, last_y) = self.last.unwrap_or((0, 0));
        if last_x == x || last_y == y {
            self.place(neighbour(x), neighbour(y));
        }
        self.place(x, y);
        self.last = Some((x, y));
    }

    fn wheel(&mut self, turn: Turn) {
        let axes = [
            (RelativeAxisCode::REL_WHEEL_HI_RES, turn.up),
            (RelativeAxisCode::REL_WHEEL, turn.notches_up),
            (RelativeAxisCode::REL_HWHEEL_HI_RES, turn.right),
            (RelativeAxisCode::REL_HWHEEL, turn.notches_right),
        ];
        let events: Vec<_> = axes
            .into_iter()
            .filter(|(_, amount)| *amount != 0)
            .map(|(axis, amount)| (EventType::RELATIVE, axis.0, amount))
            .collect();
        send(&mut self.pointer, &events);
    }
}

/// A mouse that only ever nudges, to wake the display and keep it awake.
pub struct Nudger(VirtualDevice);

impl Nudger {
    pub fn open() -> io::Result<Self> {
        let since = monotonic();
        // Without a button udev does not take it for a mouse, and the desktop ignores it.
        let button: AttributeSet<KeyCode> = [KeyCode::BTN_LEFT].into_iter().collect();
        let axes: AttributeSet<RelativeAxisCode> =
            [RelativeAxisCode::REL_X, RelativeAxisCode::REL_Y]
                .into_iter()
                .collect();
        let mut device = build("Persi Virtual Waker", 3)?
            .with_keys(&button)?
            .with_relative_axes(&axes)?
            .build()?;
        node(&mut device, since, Instant::now() + SETTING_UP)?;
        thread::sleep(NOTICED);
        Ok(Self(device))
    }

    pub fn nudge(&mut self) {
        for step in [1, -1] {
            send(
                &mut self.0,
                &[(EventType::RELATIVE, RelativeAxisCode::REL_X.0, step)],
            );
        }
    }
}

/// The Caps Lock light, when a keyboard here has one.
pub fn caps_light() -> Option<bool> {
    let lights = std::fs::read_dir("/sys/class/leds").ok()?.flatten();
    let states: Vec<bool> = lights
        .filter(|light| light.file_name().to_string_lossy().ends_with("::capslock"))
        .filter_map(|light| std::fs::read_to_string(light.path().join("brightness")).ok())
        .map(|value| value.trim() != "0")
        .collect();
    (!states.is_empty()).then(|| states.contains(&true))
}
