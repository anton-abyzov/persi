//! Where the displays are, and where a point on them falls on the virtual pointer.
//!
//! The kernel knows each display's mode but not how the desktop arranges and scales them. The
//! session agent reports that. It runs as the desktop user, so its report is checked against the
//! kernel's modes and dropped whole when anything does not fit.
use serde::{Deserialize, Serialize};

/// The virtual pointer's axes run from 0 to this.
pub const AXIS_MAX: i32 = 65_535;
const FARTHEST: i32 = 100_000;

/// A connected display, as the kernel sees it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Output {
    /// The kernel's connector name, like `HDMI-A-1`.
    pub id: String,
    pub label: String,
    pub width: u32,
    pub height: u32,
    /// The desktop uses it. One that is only plugged in is not part of the arrangement.
    pub lit: bool,
}

/// One display of the desktop's arrangement, as the session agent reports it.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Placed {
    pub connector: String,
    pub x: i32,
    pub y: i32,
    pub scale: f64,
    pub transform: u32,
    pub primary: bool,
    /// Whether positions are in scaled units (GNOME's logical layout) or in pixels.
    pub logical: bool,
}

/// A display as the rules are told of it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Display {
    pub id: String,
    pub label: String,
    pub primary: bool,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub scale: f64,
}

/// The rectangle around all displays, which the virtual pointer's axes cover.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Extent {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Layout {
    pub displays: Vec<Display>,
    /// `None` when it is not known where the displays are: then no pointer event is sent.
    pub extent: Option<Extent>,
    /// A display is connected that cannot be copied here.
    pub unsupported: bool,
}

/// What the graphics side knows of the displays.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Outputs {
    pub shown: Vec<Output>,
    /// Another graphics card has a display too. It is not in `shown`.
    pub elsewhere: bool,
    pub unsupported: bool,
}

impl Layout {
    pub fn message(&self) -> serde_json::Value {
        let reason = match (self.unsupported, self.displays.is_empty()) {
            (true, _) => Some("unsupported"),
            (false, true) => Some("no_display"),
            (false, false) => None,
        };
        serde_json::json!({"displays": self.displays, "reason": reason})
    }
}

/// Mutter names an HDMI type A connector `HDMI-1`, the kernel `HDMI-A-1`.
fn same_connector(kernel: &str, desktop: &str) -> bool {
    kernel == desktop || kernel.replacen("HDMI-A-", "HDMI-", 1) == desktop
}

fn extent(displays: &[Display]) -> Option<Extent> {
    let x = displays.iter().map(|d| d.x).min()?;
    let y = displays.iter().map(|d| d.y).min()?;
    let right = displays.iter().map(|d| d.x + d.width).max()?;
    let bottom = displays.iter().map(|d| d.y + d.height).max()?;
    Some(Extent {
        x,
        y,
        width: right - x,
        height: bottom - y,
    })
}

fn place(outputs: &[Output], placed: &Placed) -> Option<Display> {
    let output = outputs
        .iter()
        .find(|output| same_connector(&output.id, &placed.connector))?;
    let sound = placed.transform == 0
        && (0.5..=8.0).contains(&placed.scale)
        && (0..=FARTHEST).contains(&placed.x)
        && (0..=FARTHEST).contains(&placed.y);
    let size = |pixels: u32| match placed.logical {
        true => (f64::from(pixels) / placed.scale).round() as i32,
        false => pixels as i32,
    };
    sound.then(|| Display {
        id: output.id.clone(),
        label: output.label.clone(),
        primary: placed.primary,
        x: placed.x,
        y: placed.y,
        width: size(output.width),
        height: size(output.height),
        scale: placed.scale,
    })
}

fn overlap(a: &Display, b: &Display) -> bool {
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

fn same_place(a: &Display, b: &Display) -> bool {
    (a.x, a.y, a.width, a.height) == (b.x, b.y, b.width, b.height)
}

fn reported(outputs: &[Output], placed: &[Placed]) -> Option<Vec<Display>> {
    let mut displays: Vec<Display> = Vec::new();
    for placed in placed {
        let mut new = place(outputs, placed)?;
        if displays.iter().any(|other| other.id == new.id) {
            return None;
        }
        // Mirrored displays share one place. Only the first of them is called the primary one.
        let mirror = displays.iter().find(|other| same_place(other, &new));
        if mirror.is_some_and(|other| other.primary == new.primary) {
            new.primary = false;
        } else if displays.iter().any(|other| overlap(other, &new)) {
            return None;
        }
        displays.push(new);
    }
    // A report from before a display was switched on would put the pointer in the wrong place.
    let whole = outputs
        .iter()
        .all(|output| !output.lit || displays.iter().any(|display| display.id == output.id));
    let one = displays.iter().filter(|display| display.primary).count() == 1;
    (whole && one).then_some(displays)
}

/// The layout from the kernel's displays and the agent's report, when there is one.
///
/// Without a report one display needs none: any unit that covers it is right. A report that does
/// not fit says that something is not known here, and several displays without one could be anywhere.
/// Then no pointer event is sent, because a guess would click the wrong place.
pub fn arrange(outputs: &Outputs, placed: Option<&[Placed]>) -> Layout {
    let unsupported = outputs.unsupported;
    let known = placed.and_then(|placed| reported(&outputs.shown, placed));
    if let Some(displays) = known {
        let extent = extent(&displays);
        return Layout {
            displays,
            extent,
            unsupported,
        };
    }
    let alone = placed.is_none() && !outputs.elsewhere;
    let mut x = 0;
    let displays: Vec<_> = outputs
        .shown
        .iter()
        .enumerate()
        .map(|(at, output)| {
            let left = x;
            x += output.width as i32;
            Display {
                id: output.id.clone(),
                label: output.label.clone(),
                primary: at == 0,
                x: left,
                y: 0,
                width: output.width as i32,
                height: output.height as i32,
                scale: 1.0,
            }
        })
        .collect();
    let extent = extent(&displays).filter(|_| alone && displays.len() == 1);
    Layout {
        displays,
        extent,
        unsupported,
    }
}

/// One axis: the smallest value that the desktop reads back as this position or a hair past it,
/// so that it never lands on the pixel before.
fn axis(position: f64, start: i32, size: i32) -> i32 {
    let share = (position - f64::from(start)) / f64::from(size.max(1));
    let value = (share * f64::from(AXIS_MAX + 1)).ceil();
    (value as i32).clamp(0, AXIS_MAX)
}

/// A point in layout units on the virtual pointer's axes.
pub fn axes(x: f64, y: f64, extent: &Extent) -> (i32, i32) {
    (
        axis(x, extent.x, extent.width),
        axis(y, extent.y, extent.height),
    )
}

/// A value next to this one. The kernel drops a position equal to the last one, so this goes first
/// when the same point is asked for again.
pub fn neighbour(value: i32) -> i32 {
    if value > 0 { value - 1 } else { value + 1 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(outputs: &[Output]) -> Outputs {
        Outputs {
            shown: outputs.to_vec(),
            ..Outputs::default()
        }
    }

    fn output(id: &str, width: u32, height: u32) -> Output {
        Output {
            id: id.into(),
            label: format!("{id} label"),
            width,
            height,
            lit: true,
        }
    }

    fn placed(connector: &str, x: i32, y: i32, scale: f64, primary: bool) -> Placed {
        Placed {
            connector: connector.into(),
            x,
            y,
            scale,
            transform: 0,
            primary,
            logical: true,
        }
    }

    #[test]
    fn one_display_needs_no_report() {
        let layout = arrange(&shown(&[output("HDMI-A-1", 3840, 2160)]), None);
        assert_eq!(
            layout.extent,
            Some(Extent {
                x: 0,
                y: 0,
                width: 3840,
                height: 2160
            })
        );
        assert_eq!(
            layout.message().to_string(),
            r#"{"displays":[{"height":2160,"id":"HDMI-A-1","label":"HDMI-A-1 label","primary":true,"scale":1.0,"width":3840,"x":0,"y":0}],"reason":null}"#
        );
    }

    #[test]
    fn a_report_gives_logical_units() {
        let outputs = [output("HDMI-A-1", 3840, 2160), output("DP-2", 1920, 1200)];
        let report = [
            placed("DP-2", 0, 0, 1.0, false),
            placed("HDMI-1", 1920, 100, 2.0, true),
        ];
        let layout = arrange(&shown(&outputs), Some(&report));
        let main = &layout.displays[1];
        assert_eq!(
            (main.x, main.width, main.scale, main.primary),
            (1920, 1920, 2.0, true)
        );
        assert_eq!(
            layout.extent,
            Some(Extent {
                x: 0,
                y: 0,
                width: 3840,
                height: 1200
            })
        );
    }

    #[test]
    fn a_report_that_does_not_fit_is_dropped_whole_and_the_pointer_stays_off() {
        let outputs = [output("DP-1", 1920, 1080), output("DP-2", 1920, 1080)];
        let good = [
            placed("DP-1", 0, 0, 1.0, true),
            placed("DP-2", 1920, 0, 1.0, false),
        ];
        assert!(arrange(&shown(&outputs), Some(&good)).extent.is_some());
        let mut bad = vec![vec![], vec![placed("DP-9", 0, 0, 1.0, true)]];
        for change in [
            |p: &mut Placed| p.x = 1000,
            |p: &mut Placed| p.x = -1,
            |p: &mut Placed| p.scale = f64::NAN,
            |p: &mut Placed| p.scale = 0.0,
            |p: &mut Placed| p.transform = 1,
            |p: &mut Placed| p.primary = true,
            |p: &mut Placed| p.connector = "DP-1".into(),
            |p: &mut Placed| p.y = i32::MAX,
        ] {
            let mut report = good.clone();
            change(&mut report[1]);
            bad.push(report.into());
        }
        for report in bad {
            let layout = arrange(&shown(&outputs), Some(&report));
            assert_eq!(layout.displays.len(), 2);
            assert_eq!(layout.extent, None, "{report:?}");
        }
    }

    #[test]
    fn a_report_must_name_every_display_in_use() {
        let mut outputs = shown(&[output("DP-1", 1920, 1080), output("DP-2", 1920, 1080)]);
        let report = [placed("DP-1", 0, 0, 1.0, true)];
        assert_eq!(arrange(&outputs, Some(&report)).extent, None);
        outputs.shown[1].lit = false;
        assert!(arrange(&outputs, Some(&report)).extent.is_some());
    }

    #[test]
    fn mirrored_displays_share_a_place() {
        let outputs = shown(&[output("DP-1", 1920, 1080), output("DP-2", 1920, 1080)]);
        let both = |second: bool| {
            [
                placed("DP-1", 0, 0, 1.0, true),
                placed("DP-2", 0, 0, 1.0, second),
            ]
        };
        let layout = arrange(&outputs, Some(&both(true)));
        assert_eq!(layout.extent.map(|extent| extent.width), Some(1920));
        let primary: Vec<_> = layout.displays.iter().map(|d| d.primary).collect();
        assert_eq!(primary, [true, false]);
        // Two places that are the same but do not agree make no sense.
        assert_eq!(arrange(&outputs, Some(&both(false))).extent, None);
    }

    #[test]
    fn no_display_says_so() {
        assert_eq!(
            arrange(&shown(&[]), None).message().to_string(),
            r#"{"displays":[],"reason":"no_display"}"#
        );
        let unusable = Outputs {
            unsupported: true,
            ..shown(&[])
        };
        assert_eq!(
            arrange(&unusable, None).message().to_string(),
            r#"{"displays":[],"reason":"unsupported"}"#
        );
    }

    #[test]
    fn one_display_with_a_report_that_does_not_fit_gets_no_pointer() {
        let one = shown(&[output("DP-1", 1920, 1080)]);
        let mut turned = placed("DP-1", 0, 0, 1.0, true);
        turned.transform = 1;
        let elsewhere = placed("DP-9", 1920, 0, 1.0, false);
        let both = vec![placed("DP-1", 0, 0, 1.0, true), elsewhere];
        for report in [vec![turned], both, vec![]] {
            assert_eq!(arrange(&one, Some(&report)).extent, None, "{report:?}");
        }
        let another_card = Outputs {
            elsewhere: true,
            ..one
        };
        assert_eq!(arrange(&another_card, None).extent, None);
    }

    /// The desktop turns a value back into a position as `value * size / (max + 1)`.
    #[test]
    fn every_pixel_maps_back_to_itself() {
        for size in [1280, 1920, 2560, 3840, 7680] {
            let extent = Extent {
                x: -100,
                y: 0,
                width: size,
                height: size,
            };
            for pixel in 0..size {
                let (x, _) = axes(f64::from(pixel - 100), 0.0, &extent);
                let back = f64::from(x) * f64::from(size) / f64::from(AXIS_MAX + 1);
                assert_eq!(back.floor() as i32, pixel, "{size}");
            }
        }
    }

    #[test]
    fn points_outside_and_nonsense_land_on_an_edge() {
        let extent = Extent {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        assert_eq!(axes(-50.0, 5000.0, &extent), (0, AXIS_MAX));
        assert_eq!(axes(f64::NAN, f64::INFINITY, &extent), (0, AXIS_MAX));
        assert_eq!(
            (neighbour(0), neighbour(7), neighbour(AXIS_MAX)),
            (1, 6, AXIS_MAX - 1)
        );
    }
}
