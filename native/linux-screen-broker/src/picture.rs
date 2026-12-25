//! Which picture may be taken, how big it is, and what is said about it.
use crate::session::{Reading, Snapshot, Who};
use serde::Deserialize;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Want {
    Desktop,
    Lock,
    Login,
}

impl Want {
    pub fn fits(self, reading: &Reading) -> bool {
        match self {
            Self::Desktop => reading.user_unlocked(),
            Self::Lock => reading.user_locked(),
            Self::Login => reading.who == Who::Greeter,
        }
    }
}

/// Whether a picture taken between two readings may leave.
pub fn may_leave(want: Want, before: &Snapshot, after: &Snapshot) -> bool {
    before.generation == after.generation && want.fits(&before.reading) && want.fits(&after.reading)
}

/// The size that fits within `max_edge` on its longer side. Never larger than the display.
pub fn fit_within(width: u32, height: u32, max_edge: u32) -> (u32, u32) {
    let longer = width.max(height);
    if longer == 0 || max_edge >= longer {
        return (width, height);
    }
    let scale = f64::from(max_edge) / f64::from(longer);
    let side = |pixels: u32| ((f64::from(pixels) * scale).round() as u32).max(1);
    (side(width), side(height))
}

/// How many samples per side the scaler takes for one output pixel, so that shrinking a lot does
/// not drop thin lines. Each sample already blends two source pixels.
pub fn taps(source: u32, target: u32) -> u32 {
    let ratio = f64::from(source) / f64::from(target.max(1));
    ((ratio / 2.0).ceil() as u32).clamp(1, 4)
}

/// Whether a picture shows something, with the limit the Mac side uses for a lock screen.
pub fn is_lit(share: f64) -> bool {
    share >= 0.02
}

/// The share of pixels that are not near black, sampled as on a Mac: every eighth each way.
pub fn non_black(rgba: &[u8], width: u32, height: u32) -> f64 {
    let (width, height) = (width as usize, height as usize);
    if width == 0 || height == 0 || rgba.len() != width * height * 4 {
        return 0.0;
    }
    let step = if width < 64 || height < 64 { 1 } else { 8 };
    let mut lit = 0usize;
    let mut samples = 0usize;
    for row in rgba.chunks_exact(width * 4).step_by(step) {
        for pixel in row.as_chunks::<4>().0.iter().step_by(step) {
            lit += usize::from(pixel[..3].iter().any(|channel| *channel > 16));
            samples += 1;
        }
    }
    lit as f64 / samples as f64
}

pub fn digest(rgba: &[u8], width: u32, height: u32) -> String {
    format!(
        "{width}x{height}:{:032x}",
        xxhash_rust::xxh3::xxh3_128(rgba)
    )
}

/// The most bytes one picture has, as on a Mac.
pub const BUDGET: usize = 3_670_016;

/// Encodes as asked, then rougher until it fits. `None` when even the roughest is too large.
pub fn within_budget<E>(
    quality: u8,
    budget: usize,
    mut encode: impl FnMut(u8) -> Result<Vec<u8>, E>,
) -> Result<Option<(Vec<u8>, u8)>, E> {
    let mut quality = quality;
    loop {
        let jpeg = encode(quality)?;
        if jpeg.len() <= budget {
            return Ok(Some((jpeg, quality)));
        }
        if quality <= 10 {
            return Ok(None);
        }
        quality = quality.saturating_sub(15).max(10);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{read, tests::facts};

    fn snapshot(who: &str, locked: bool, generation: u64) -> Snapshot {
        let uid = if who == "user" { 1000 } else { 60580 };
        Snapshot {
            reading: read(Some(&facts(uid, who, locked)), Some("tty2"), 1000),
            generation,
            switches: 1,
        }
    }

    #[test]
    fn a_picture_is_only_of_what_was_asked_for() {
        let open = snapshot("user", false, 5);
        let locked = snapshot("user", true, 5);
        let greeter = snapshot("greeter", false, 5);
        for (want, fits) in [
            (Want::Desktop, [true, false, false]),
            (Want::Lock, [false, true, false]),
            (Want::Login, [false, false, true]),
        ] {
            for (state, fits) in [&open, &locked, &greeter].into_iter().zip(fits) {
                assert_eq!(may_leave(want, state, state), fits, "{want:?}");
            }
        }
        assert!(!may_leave(Want::Desktop, &open, &locked));
    }

    #[test]
    fn a_lock_and_unlock_during_the_capture_refuses_it() {
        let (before, after) = (snapshot("user", false, 5), snapshot("user", false, 7));
        assert!(!may_leave(Want::Desktop, &before, &after));
    }

    #[test]
    fn sizes_match_the_mac() {
        assert_eq!(fit_within(3840, 2160, 1920), (1920, 1080));
        assert_eq!(fit_within(1920, 1080, 2880), (1920, 1080));
        assert_eq!(fit_within(1080, 1920, 1280), (720, 1280));
        assert_eq!(fit_within(10_000, 1, 640), (640, 1));
        assert_eq!(fit_within(0, 0, 640), (0, 0));
    }

    #[test]
    fn shrinking_more_takes_more_samples() {
        assert_eq!(
            [
                taps(3840, 3840),
                taps(3840, 1920),
                taps(3840, 1280),
                taps(7680, 640)
            ],
            [1, 1, 2, 4]
        );
        assert_eq!(taps(100, 0), 4);
    }

    #[test]
    fn black_is_measured_without_alpha() {
        assert_eq!(non_black(&[0, 0, 16, 255].repeat(100), 10, 10), 0.0);
        assert_eq!(non_black(&[0, 17, 0, 0].repeat(100), 10, 10), 1.0);
        assert_eq!(non_black(&[0; 3], 10, 10), 0.0);
    }

    #[test]
    fn a_large_picture_gets_rougher_until_it_fits() {
        let mut tried = Vec::new();
        let result = within_budget(60, 100, |quality| {
            tried.push(quality);
            Ok::<_, ()>(vec![0; usize::from(quality) * 3])
        });
        assert_eq!(result.unwrap().unwrap().1, 30);
        assert_eq!(tried, [60, 45, 30]);
        assert_eq!(within_budget(60, 1, |_| Ok::<_, ()>(vec![0; 2])), Ok(None));
    }

    #[test]
    fn the_digest_names_the_size() {
        assert_ne!(digest(&[0; 16], 2, 2), digest(&[0; 16], 4, 1));
    }
}
