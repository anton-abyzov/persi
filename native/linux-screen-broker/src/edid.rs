//! A display's own name from its EDID block, which comes from the display and is not trusted.

/// The monitor name descriptor (type 0xFC), when it is plain text.
pub fn name(edid: &[u8]) -> Option<String> {
    let base = edid.get(..128)?;
    let text = [54, 72, 90, 108]
        .into_iter()
        .filter_map(|at| base.get(at..at + 18))
        .find(|block| block.starts_with(&[0, 0, 0, 0xFC]))?;
    let name: String = text[5..]
        .iter()
        .take_while(|byte| **byte != b'\n')
        .map(|byte| char::from(*byte))
        .filter(|c| c.is_ascii_graphic() || *c == ' ')
        .collect();
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(name: &[u8]) -> Vec<u8> {
        let mut edid = vec![0u8; 128];
        edid[90..95].copy_from_slice(&[0, 0, 0, 0xFC, 0]);
        edid[95..95 + name.len()].copy_from_slice(name);
        edid
    }

    #[test]
    fn reads_the_name_and_nothing_odd() {
        assert_eq!(
            name(&block(b"LG HDR 4K\n   ")).as_deref(),
            Some("LG HDR 4K")
        );
        assert_eq!(name(&block(b"A\x1b[31mB\xff\n")).as_deref(), Some("A[31mB"));
        assert_eq!(name(&block(b"\n")), None);
        assert_eq!(name(&[0; 128]), None);
        assert_eq!(name(&[0; 20]), None);
    }
}
