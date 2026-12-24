//! `KeyboardEvent.code` to Linux key codes (`linux/input-event-codes.h`): the physical key at the
//! viewer is the physical key here.

/// Every code the virtual keyboard has, and the names the rules use for them.
pub const KEYS: &[(&str, u16)] = &[
    ("Escape", 1),
    ("Digit1", 2),
    ("Digit2", 3),
    ("Digit3", 4),
    ("Digit4", 5),
    ("Digit5", 6),
    ("Digit6", 7),
    ("Digit7", 8),
    ("Digit8", 9),
    ("Digit9", 10),
    ("Digit0", 11),
    ("Minus", 12),
    ("Equal", 13),
    ("Backspace", 14),
    ("Tab", 15),
    ("KeyQ", 16),
    ("KeyW", 17),
    ("KeyE", 18),
    ("KeyR", 19),
    ("KeyT", 20),
    ("KeyY", 21),
    ("KeyU", 22),
    ("KeyI", 23),
    ("KeyO", 24),
    ("KeyP", 25),
    ("BracketLeft", 26),
    ("BracketRight", 27),
    ("Enter", 28),
    ("ControlLeft", 29),
    ("KeyA", 30),
    ("KeyS", 31),
    ("KeyD", 32),
    ("KeyF", 33),
    ("KeyG", 34),
    ("KeyH", 35),
    ("KeyJ", 36),
    ("KeyK", 37),
    ("KeyL", 38),
    ("Semicolon", 39),
    ("Quote", 40),
    ("Backquote", 41),
    ("ShiftLeft", 42),
    ("Backslash", 43),
    ("KeyZ", 44),
    ("KeyX", 45),
    ("KeyC", 46),
    ("KeyV", 47),
    ("KeyB", 48),
    ("KeyN", 49),
    ("KeyM", 50),
    ("Comma", 51),
    ("Period", 52),
    ("Slash", 53),
    ("ShiftRight", 54),
    ("NumpadMultiply", 55),
    ("AltLeft", 56),
    ("Space", 57),
    ("CapsLock", 58),
    ("F1", 59),
    ("F2", 60),
    ("F3", 61),
    ("F4", 62),
    ("F5", 63),
    ("F6", 64),
    ("F7", 65),
    ("F8", 66),
    ("F9", 67),
    ("F10", 68),
    // The Clear key of a Mac keypad is where Num Lock is.
    ("NumpadClear", 69),
    ("Numpad7", 71),
    ("Numpad8", 72),
    ("Numpad9", 73),
    ("NumpadSubtract", 74),
    ("Numpad4", 75),
    ("Numpad5", 76),
    ("Numpad6", 77),
    ("NumpadAdd", 78),
    ("Numpad1", 79),
    ("Numpad2", 80),
    ("Numpad3", 81),
    ("Numpad0", 82),
    ("NumpadDecimal", 83),
    ("IntlBackslash", 86),
    ("F11", 87),
    ("F12", 88),
    ("IntlRo", 89),
    ("NumpadEnter", 96),
    ("ControlRight", 97),
    ("NumpadDivide", 98),
    ("AltRight", 100),
    ("Home", 102),
    ("ArrowUp", 103),
    ("PageUp", 104),
    ("ArrowLeft", 105),
    ("ArrowRight", 106),
    ("End", 107),
    ("ArrowDown", 108),
    ("PageDown", 109),
    // The Help key of a Mac keyboard is where Insert is.
    ("Help", 110),
    ("Delete", 111),
    ("NumpadEqual", 117),
    ("Lang1", 122),
    ("Lang2", 123),
    ("IntlYen", 124),
    ("MetaLeft", 125),
    ("MetaRight", 126),
    ("ContextMenu", 127),
    ("F13", 183),
    ("F14", 184),
    ("F15", 185),
    ("F16", 186),
    ("F17", 187),
    ("F18", 188),
    ("F19", 189),
    ("F20", 190),
];

pub const CAPS_LOCK: u16 = 58;
const CONTROL: [u16; 2] = [29, 97];
const ALT: [u16; 2] = [56, 100];
const META: [u16; 2] = [125, 126];
const SHIFT: [u16; 2] = [42, 54];

pub fn code(name: &str) -> Option<u16> {
    KEYS.iter()
        .find(|(key, _)| *key == name)
        .map(|(_, code)| *code)
}

/// The shortcut key a Mac viewer sends no key-ups under: Command, or Control when the viewer sends
/// Command as Control.
pub fn is_shortcut(code: u16) -> bool {
    META.contains(&code) || CONTROL.contains(&code)
}

pub fn is_modifier(code: u16) -> bool {
    is_shortcut(code) || ALT.contains(&code) || SHIFT.contains(&code) || code == CAPS_LOCK
}

/// Control, Alt and a function key switch to a text console. No picture and no input reach one, so
/// a viewer that got there could not come back.
pub fn switches_terminal(code: u16, held: &[u16]) -> bool {
    let function = (59..=68).contains(&code) || matches!(code, 87 | 88);
    let holds = |pair: [u16; 2]| held.iter().any(|key| pair.contains(key));
    function && holds(CONTROL) && holds(ALT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn names_and_codes_are_unique() {
        let names: HashSet<_> = KEYS.iter().map(|(name, _)| name).collect();
        let codes: HashSet<_> = KEYS.iter().map(|(_, code)| code).collect();
        assert_eq!((names.len(), codes.len()), (KEYS.len(), KEYS.len()));
    }

    /// The same source the Mac helper's table is compared with: every key a viewer may send.
    #[test]
    fn every_key_of_the_shared_contract_is_known_except_fn() {
        let source = include_str!("../../screen-control/main.swift");
        let table = source
            .split("let keyCodes")
            .nth(1)
            .unwrap()
            .split("\n]")
            .next()
            .unwrap();
        let mac: Vec<_> = table
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .flat_map(|line| line.split('"').skip(1).step_by(2))
            .collect();
        assert!(mac.len() > 100);
        let missing: Vec<_> = mac
            .into_iter()
            .filter(|name| code(name).is_none())
            .collect();
        assert_eq!(
            missing,
            ["Fn"],
            "Linux has no Fn key: the firmware of a keyboard handles it"
        );
    }

    #[test]
    fn console_switches_are_seen_with_either_side() {
        assert!(switches_terminal(59, &[29, 56]));
        assert!(switches_terminal(88, &[97, 100, 42]));
        assert!(!switches_terminal(59, &[56]), "Alt+F1 stays");
        assert!(!switches_terminal(59, &[29]));
        assert!(
            !switches_terminal(111, &[29, 56]),
            "Control+Alt+Delete stays"
        );
        assert!(!switches_terminal(183, &[29, 56]));
    }
}
