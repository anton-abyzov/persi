//! `/etc/persi/screen-host.conf`: the one enrolled user.
use serde::{Deserialize, Serialize};

pub const PATH: &str = "/etc/persi/screen-host.conf";
pub const PUBLIC_KEY_PATH: &str = "/etc/persi/screen-host.pub";

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Conf {
    pub v: u32,
    pub uid: u32,
    pub user: String,
}

/// A name that PAM and the shell tools take as one plain word.
pub fn is_user_name(name: &str) -> bool {
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '@');
    (1..=64).contains(&name.len()) && !name.starts_with(['-', '.']) && name.chars().all(plain)
}

pub fn parse(text: &str) -> Option<Conf> {
    let conf: Conf = serde_json::from_str(text).ok()?;
    (conf.v == 1 && conf.uid != 0 && conf.user != "root" && is_user_name(&conf.user))
        .then_some(conf)
}

/// The user in one `getent passwd` line: its name and number.
pub fn passwd_entry(line: &str) -> Option<(&str, u32)> {
    let mut fields = line.trim_end().split(':');
    let name = fields.next()?;
    let uid = fields.nth(1)?.parse().ok()?;
    Some((name, uid))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_plain_user_that_is_not_root() {
        let conf = parse(r#"{"v":1,"uid":1000,"user":"alex"}"#).unwrap();
        assert_eq!((conf.uid, conf.user.as_str()), (1000, "alex"));
        for bad in [
            r#"{"v":2,"uid":1000,"user":"alex"}"#,
            r#"{"v":1,"uid":0,"user":"alex"}"#,
            r#"{"v":1,"uid":1000,"user":"root"}"#,
            r#"{"v":1,"uid":-1,"user":"alex"}"#,
            r#"{"v":1,"uid":1000,"user":"-a"}"#,
            r#"{"v":1,"uid":1000,"user":"a b"}"#,
            r#"{"v":1,"uid":1000,"user":""}"#,
            r#"{"v":1,"uid":1000,"user":"alex","extra":1}"#,
            r#"{"v":1,"uid":1000}"#,
            "",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn passwd_lines() {
        assert_eq!(
            passwd_entry("alex:x:1000:1000:Alex:/home/alex:/bin/bash\n"),
            Some(("alex", 1000))
        );
        assert_eq!(passwd_entry("alex:x"), None);
        assert_eq!(passwd_entry(""), None);
    }
}
