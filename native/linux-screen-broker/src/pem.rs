//! The host key's two files. Ed25519 keys have fixed DER prefixes (RFC 8410), so no ASN.1 code is
//! needed.
use zeroize::Zeroizing;

const PRIVATE: [u8; 16] = [
    0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20,
];
const PUBLIC: [u8; 12] = [0x30, 0x2a, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 3, 0x21, 0];
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64(bytes: &[u8], out: &mut String) {
    for chunk in bytes.chunks(3) {
        let at = |index: usize| u32::from(chunk.get(index).copied().unwrap_or(0));
        let word = at(0) << 16 | at(1) << 8 | at(2);
        for digit in 0..4 {
            let value = (word >> (18 - 6 * digit)) as usize & 63;
            out.push(if digit > chunk.len() {
                '='
            } else {
                char::from(ALPHABET[value])
            });
        }
    }
}

fn armour(label: &str, prefix: &[u8], key: &[u8; 32]) -> Zeroizing<String> {
    let der = Zeroizing::new([prefix, key].concat());
    // Room for all of it at once, so that no part of a private key is left behind by a resize.
    let mut text = Zeroizing::new(String::with_capacity(256));
    text.push_str(&format!("-----BEGIN {label} KEY-----\n"));
    base64(&der, &mut text);
    text.push_str(&format!("\n-----END {label} KEY-----\n"));
    text
}

/// PKCS #8, from the 32-byte seed.
pub fn private_key(seed: &[u8; 32]) -> Zeroizing<String> {
    armour("PRIVATE", &PRIVATE, seed)
}

/// SPKI.
pub fn public_key(key: &[u8; 32]) -> String {
    armour("PUBLIC", &PUBLIC, key).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The example keys of RFC 8410, section 10.
    #[test]
    fn matches_the_rfc() {
        let seed = [
            0xD4, 0xEE, 0x72, 0xDB, 0xF9, 0x13, 0x58, 0x4A, 0xD5, 0xB6, 0xD8, 0xF1, 0xF7, 0x69,
            0xF8, 0xAD, 0x3A, 0xFE, 0x7C, 0x28, 0xCB, 0xF1, 0xD4, 0xFB, 0xE0, 0x97, 0xA8, 0x8F,
            0x44, 0x75, 0x58, 0x42,
        ];
        assert!(
            private_key(&seed)
                .contains("\nMC4CAQAwBQYDK2VwBCIEINTuctv5E1hK1bbY8fdp+K06/nwoy/HU++CXqI9EdVhC\n")
        );
        let pair = ed25519_compact::KeyPair::from_seed(ed25519_compact::Seed::new(seed));
        assert!(
            public_key(&pair.pk)
                .contains("\nMCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=\n")
        );
    }

    #[test]
    fn base64_padding() {
        for (bytes, text) in [(&b"a"[..], "YQ=="), (b"ab", "YWI="), (b"abc", "YWJj")] {
            let mut out = String::new();
            base64(bytes, &mut out);
            assert_eq!(out, text);
        }
    }
}
