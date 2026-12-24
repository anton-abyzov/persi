//! Reads what the display hardware shows, without ever driving it.
use crate::edid;
use crate::layout::Output;
use drm::control::{Device as Control, connector, crtc, framebuffer, plane, property};
use drm::{ClientCapability, Device};
use std::cell::RefCell;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::path::PathBuf;

const CLASS: &str = "/sys/class/drm";

/// A graphics card. Nothing here needs or keeps the right to change the display.
pub struct Card {
    file: File,
    name: String,
    /// Property names by handle. They are the same for every object of a card.
    names: RefCell<HashMap<property::Handle, String>>,
}

impl AsFd for Card {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.file.as_fd()
    }
}
impl Device for Card {}
impl Control for Card {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Primary,
    Cursor,
    Overlay,
}

/// One hardware plane that is on a display.
#[derive(Clone, Debug)]
pub struct Plane {
    pub kind: Kind,
    pub framebuffer: framebuffer::Handle,
    /// Where it is on the display, in pixels: left, top, width, height.
    pub place: [f32; 4],
    /// Which part of the framebuffer it shows, in pixels: left, top, width, height.
    pub source: [f32; 4],
    pub alpha: f32,
    order: u64,
}

/// What one display shows now.
#[derive(Clone, Debug)]
pub struct Scene {
    pub width: u32,
    pub height: u32,
    /// From back to front.
    pub planes: Vec<Plane>,
}

impl Scene {
    /// The framebuffer that says whose picture this is. A cursor plane says nothing: a new session
    /// sets it while the primary plane still shows the session before.
    pub fn primary(&self) -> Option<u32> {
        let primary = self
            .planes
            .iter()
            .find(|plane| plane.kind == Kind::Primary)?;
        Some(primary.framebuffer.into())
    }
}

/// A framebuffer's memory, shared for reading.
pub struct Shared {
    pub width: u32,
    pub height: u32,
    pub format: u32,
    pub modifier: Option<u64>,
    /// Handle, offset and pitch of each memory plane.
    pub parts: Vec<(OwnedFd, u32, u32)>,
}

type Values = HashMap<String, u64>;

fn cards() -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(CLASS)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| {
            name.strip_prefix("card")
                .is_some_and(|rest| rest.bytes().all(|byte| byte.is_ascii_digit()))
        })
        .collect();
    names.sort();
    names
}

/// Everything about the connectors that changes when a display is plugged in, replaced or
/// switched on. It is
/// read from sysfs, so no device is opened for it.
pub fn signature() -> String {
    let mut entries: Vec<PathBuf> = fs::read_dir(CLASS)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.join("status").exists())
        .collect();
    entries.sort();
    let mut all = String::new();
    for path in entries {
        all.push_str(&path.to_string_lossy());
        for file in ["status", "enabled", "modes"] {
            all.push_str(&fs::read_to_string(path.join(file)).unwrap_or_default());
        }
    }
    all
}

/// The cards that have a connected display, from sysfs. Writeback connectors show nothing.
pub fn cards_with_displays() -> Vec<String> {
    let has_display = |card: &String| {
        let entries = fs::read_dir(CLASS).into_iter().flatten().flatten();
        entries
            .filter(|entry| {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                name.strip_prefix(card.as_str())
                    .is_some_and(|rest| rest.starts_with('-') && !rest.starts_with("-Writeback"))
            })
            .filter_map(|entry| fs::read_to_string(entry.path().join("status")).ok())
            .any(|status| status.trim() == "connected")
    };
    cards().into_iter().filter(has_display).collect()
}

impl Card {
    fn open(name: &str) -> io::Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(format!("/dev/dri/{name}"))?;
        let card = Self {
            file,
            name: name.to_owned(),
            names: RefCell::default(),
        };
        // Root becomes the card's master when there is none. Giving that up at once keeps the
        // desktop able to take it. It fails when this is not the master, which is what is wanted.
        let _ = card.release_master_lock();
        card.set_client_capability(ClientCapability::UniversalPlanes, true)?;
        card.set_client_capability(ClientCapability::Atomic, true)?;
        // The cards of virtual machines name their pointer's plane only to who asks for this. The
        // others know nothing of it and refuse.
        let _ = card.set_client_capability(ClientCapability::CursorPlaneHotspot, true);
        Ok(card)
    }

    /// The card that a display is connected to, preferring one that shows something.
    pub fn find() -> Option<Self> {
        let mut found = None;
        for card in cards().iter().filter_map(|name| Self::open(name).ok()) {
            let outputs = card.connected();
            if outputs.iter().any(|(_, crtc)| crtc.is_some()) {
                return Some(card);
            }
            if !outputs.is_empty() && found.is_none() {
                found = Some(card);
            }
        }
        found
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// The node to draw with: the card's render node, or the card itself.
    pub fn render_node(&self) -> io::Result<File> {
        let siblings = fs::read_dir(format!("{CLASS}/{}/device/drm", self.name));
        let node = siblings.into_iter().flatten().flatten().find_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            name.starts_with("renderD").then_some(name)
        });
        match node {
            Some(name) => OpenOptions::new()
                .read(true)
                .write(true)
                .open(format!("/dev/dri/{name}")),
            None => self.file.try_clone(),
        }
    }

    /// The card itself, opened anew: what draws with it then shares no buffer handles with this.
    pub fn card_node(&self) -> io::Result<File> {
        Ok(Self::open(&self.name)?.file)
    }

    fn values<T: drm::control::ResourceHandle>(&self, object: T) -> io::Result<Values> {
        let mut names = self.names.borrow_mut();
        let mut values = Values::new();
        for (handle, value) in self.get_properties(object)? {
            if let std::collections::hash_map::Entry::Vacant(slot) = names.entry(handle) {
                let info = self.get_property(handle)?;
                slot.insert(info.name().to_string_lossy().into_owned());
            }
            values.insert(names[&handle].clone(), value);
        }
        Ok(values)
    }

    fn connected(&self) -> Vec<(connector::Info, Option<crtc::Handle>)> {
        let handles = self.resource_handles();
        let connectors = handles.iter().flat_map(|handles| handles.connectors());
        connectors
            .filter_map(|handle| {
                // Without a probe: probing would make the display flicker on some hardware.
                let info = self.get_connector(*handle, false).ok()?;
                let real = info.state() == connector::State::Connected
                    && !matches!(info.interface(), connector::Interface::Writeback);
                let crtc = self.values(*handle).ok()?.get("CRTC_ID").copied();
                let crtc = crtc.and_then(|id| drm::control::from_u32(id as u32));
                real.then_some((info, crtc))
            })
            .collect()
    }

    /// The connected displays. A blanked one keeps the size it had.
    pub fn outputs(&self, before: &[Output]) -> Vec<Output> {
        let size = |info: &connector::Info, crtc: Option<crtc::Handle>, id: &str| {
            let mode = crtc
                .and_then(|crtc| self.get_crtc(crtc).ok()?.mode())
                .map(|mode| mode.size());
            let last = || {
                let output = before.iter().find(|output| output.id == id)?;
                Some((output.width as u16, output.height as u16))
            };
            let preferred = || info.modes().first().map(|mode| mode.size());
            mode.or_else(last).or_else(preferred)
        };
        self.connected()
            .into_iter()
            .filter_map(|(info, crtc)| {
                let id = info.to_string();
                let (width, height) = size(&info, crtc, &id)?;
                let lit = crtc.is_some();
                let blob = self.values(info.handle()).ok()?.get("EDID").copied();
                let label = blob
                    .filter(|blob| *blob != 0)
                    .and_then(|blob| edid::name(&self.get_property_blob(blob).ok()?));
                Some(Output {
                    label: label.unwrap_or_else(|| id.clone()),
                    id,
                    width: width.into(),
                    height: height.into(),
                    lit,
                })
            })
            .collect()
    }

    /// What a display shows. `None` when it is blanked, gone, or drawn in a way this cannot copy.
    pub fn scene(&self, display: &str) -> Option<Scene> {
        let (_, crtc) = self
            .connected()
            .into_iter()
            .find(|(info, _)| info.to_string() == display)?;
        let crtc = crtc?;
        if self.values(crtc).ok()?.get("ACTIVE") != Some(&1) {
            return None;
        }
        let (width, height) = self.get_crtc(crtc).ok()?.mode()?.size();
        let mut planes = Vec::new();
        for handle in self.plane_handles().ok()? {
            let info = self.get_plane(handle).ok()?;
            if let (true, Some(framebuffer)) = (info.crtc() == Some(crtc), info.framebuffer()) {
                planes.push(self.plane(handle, framebuffer)?);
            }
        }
        planes.sort_by_key(|plane| plane.order);
        Some(Scene {
            width: width.into(),
            height: height.into(),
            planes,
        })
    }

    fn plane(&self, handle: plane::Handle, framebuffer: framebuffer::Handle) -> Option<Plane> {
        let values = self.values(handle).ok()?;
        let get = |name: &str| values.get(name).copied();
        let kind = match get("type")? {
            1 => Kind::Primary,
            2 => Kind::Cursor,
            _ => Kind::Overlay,
        };
        // Bit 0 is "not rotated, not mirrored".
        if get("rotation").is_some_and(|rotation| rotation != 1) {
            return None;
        }
        let signed = |name: &str| get(name).map(|value| value as i32 as f32);
        let whole = |name: &str| get(name).map(|value| value as f32);
        // Source values are 16.16 fixed point.
        let fixed = |name: &str| get(name).map(|value| (value as f64 / 65_536.0) as f32);
        Some(Plane {
            kind,
            framebuffer,
            place: [
                signed("CRTC_X")?,
                signed("CRTC_Y")?,
                whole("CRTC_W")?,
                whole("CRTC_H")?,
            ],
            source: [
                fixed("SRC_X")?,
                fixed("SRC_Y")?,
                fixed("SRC_W")?,
                fixed("SRC_H")?,
            ],
            alpha: get("alpha").map_or(1.0, |alpha| alpha as f32 / 65_535.0),
            order: get("zpos").unwrap_or(match kind {
                Kind::Primary => 0,
                Kind::Overlay => 1,
                Kind::Cursor => 2,
            }),
        })
    }

    /// Shares a framebuffer's memory. Needs `CAP_SYS_ADMIN`: without it the kernel names no memory.
    pub fn share(&self, handle: framebuffer::Handle) -> Result<Shared, String> {
        let info = self
            .get_planar_framebuffer(handle)
            .map_err(|error| format!("framebuffer: {error}"))?;
        let buffers = info.buffers();
        let parts = (0..4)
            .map_while(|at| buffers[at].map(|buffer| (at, buffer)))
            .map(|(at, buffer)| {
                let fd = self.buffer_to_prime_fd(buffer, rustix::fs::OFlags::CLOEXEC.bits())?;
                Ok((fd, info.offsets()[at], info.pitches()[at]))
            })
            .collect::<io::Result<Vec<_>>>();
        // The kernel gives out one reference per different buffer, also when sharing failed.
        for (at, buffer) in buffers.iter().enumerate() {
            if let Some(buffer) = buffer.filter(|_| !buffers[..at].contains(buffer)) {
                let _ = self.close_buffer(buffer);
            }
        }
        let parts = parts.map_err(|error| format!("share: {error}"))?;
        if parts.is_empty() {
            return Err("no memory named".into());
        }
        let (width, height) = info.size();
        Ok(Shared {
            width,
            height,
            format: info.pixel_format() as u32,
            modifier: info.modifier().map(u64::from),
            parts,
        })
    }
}
