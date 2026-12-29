//! Scroll distances to wheel steps.

/// What a wheel reports for one notch, in the kernel's high-resolution unit.
pub const NOTCH: i32 = 120;
/// The most one event scrolls: 100 notches.
const MOST: f64 = 12_000.0;

/// Turns pixels or steps into wheel units and keeps the fractions for the next event. One notch is
/// 120 pixels, as browsers report it.
#[derive(Debug, Default)]
pub struct Wheel {
    fraction: (f64, f64),
    notch: (i32, i32),
}

/// What one event sends on each axis: high-resolution units, and whole notches for old programs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Turn {
    pub up: i32,
    pub right: i32,
    pub notches_up: i32,
    pub notches_right: i32,
}

fn whole(carry: &mut f64, amount: f64) -> i32 {
    let total = (*carry + amount).clamp(-MOST, MOST);
    *carry = total.fract();
    total.trunc() as i32
}

fn notches(carry: &mut i32, units: i32) -> i32 {
    *carry += units;
    let whole = *carry / NOTCH;
    *carry %= NOTCH;
    whole
}

impl Wheel {
    /// `dx` and `dy` are positive to the right and down, as a page scrolls.
    pub fn turn(&mut self, dx: f64, dy: f64, steps: bool) -> Turn {
        let unit = if steps { f64::from(NOTCH) } else { 1.0 };
        let up = whole(&mut self.fraction.0, -dy * unit);
        let right = whole(&mut self.fraction.1, dx * unit);
        Turn {
            up,
            right,
            notches_up: notches(&mut self.notch.0, up),
            notches_right: notches(&mut self.notch.1, right),
        }
    }

    /// Ends a gesture: nothing of it is added to the next one.
    pub fn end(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn down_is_a_negative_wheel_and_right_is_positive() {
        let turn = Wheel::default().turn(1.0, 2.0, true);
        assert_eq!(
            turn,
            Turn {
                up: -240,
                right: 120,
                notches_up: -2,
                notches_right: 1
            }
        );
    }

    #[test]
    fn fractions_and_part_notches_add_up() {
        let mut wheel = Wheel::default();
        let turns: Vec<_> = (0..480).map(|_| wheel.turn(0.0, -0.5, false)).collect();
        assert_eq!(turns.iter().map(|turn| turn.up).sum::<i32>(), 240);
        assert_eq!(turns.iter().map(|turn| turn.notches_up).sum::<i32>(), 2);
        assert_eq!(turns[0].up, 0);
    }

    #[test]
    fn a_huge_distance_is_cut_and_an_end_forgets_the_rest() {
        let mut wheel = Wheel::default();
        assert_eq!(wheel.turn(1e300, -1e300, false).up, 12_000);
        wheel.turn(0.9, 0.9, false);
        wheel.end();
        assert_eq!(wheel.turn(0.2, 0.2, false), Turn::default());
    }
}
