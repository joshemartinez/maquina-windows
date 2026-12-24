//! RFC 6238 time-based one-time passwords (the 6-digit codes of Google Authenticator, GitHub, banks), so a bot
//! can answer a 2FA page from the vault's saved secret. Implemented by hand (SHA-1 + HMAC) to avoid pulling
//! crypto dependencies into the app; the RFC's own test vectors pin it.

/// SHA-1 (FIPS 180-1). Only HMAC uses it, and only inside this module.
fn sha1(msg: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476, 0xC3D2_E1F0];
    let bit_len = (msg.len() as u64) * 8;
    let mut data = msg.to_vec();
    data.push(0x80);
    while data.len() % 64 != 56 {
        data.push(0);
    }
    data.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in data.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for i in 0..5 {
        out[i * 4..i * 4 + 4].copy_from_slice(&h[i].to_be_bytes());
    }
    out
}

fn hmac_sha1(key: &[u8], msg: &[u8]) -> [u8; 20] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..20].copy_from_slice(&sha1(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Vec::with_capacity(64 + msg.len());
    let mut outer = Vec::with_capacity(64 + 20);
    for b in block.iter() {
        inner.push(b ^ 0x36);
        outer.push(b ^ 0x5c);
    }
    inner.extend_from_slice(msg);
    outer.extend_from_slice(&sha1(&inner));
    sha1(&outer)
}

/// Base32 (RFC 4648, the alphabet of TOTP secrets) as raw bytes. Spaces, padding and case are ignored.
pub fn base32_decode(secret: &str) -> Result<Vec<u8>, String> {
    let mut bits = 0u32;
    let mut n = 0u32;
    let mut out = Vec::new();
    for ch in secret.chars() {
        let up = ch.to_ascii_uppercase();
        let v = match up {
            'A'..='Z' => up as u32 - 'A' as u32,
            '2'..='7' => up as u32 - '2' as u32 + 26,
            ' ' | '=' => continue,
            _ => return Err("El secreto 2FA no está en base32".into()),
        };
        bits = (bits << 5) | v;
        n += 5;
        if n >= 8 {
            n -= 8;
            out.push((bits >> n) as u8);
        }
    }
    Ok(out)
}

/// The 6-digit code of a secret at a unix moment (30-second steps, SHA-1: what every authenticator app shows).
pub fn totp(secret: &[u8], at_unix: u64) -> String {
    let counter = at_unix / 30;
    let mac = hmac_sha1(secret, &counter.to_be_bytes());
    let offset = (mac[19] & 0x0f) as usize;
    let bin = ((mac[offset] as u32 & 0x7f) << 24) | (mac[offset + 1] as u32) << 16 | (mac[offset + 2] as u32) << 8 | mac[offset + 3] as u32;
    format!("{:06}", bin % 1_000_000)
}

/// The code a page wants right now.
pub fn totp_now(secret: &[u8]) -> Result<String, String> {
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e| e.to_string())?.as_secs();
    Ok(totp(secret, at))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The RFC 6238 appendix B secrets and times, 6-digit (the last 6 of the published 8).
    #[test]
    fn rfc6238_vectors() {
        let secret = b"12345678901234567890";
        assert_eq!(totp(secret, 59), "287082");
        assert_eq!(totp(secret, 1111111109), "081804");
        assert_eq!(totp(secret, 1111111111), "050471");
        assert_eq!(totp(secret, 1234567890), "005924");
        assert_eq!(totp(secret, 2000000000), "279037");
        assert_eq!(totp(secret, 20000000000), "353130");
    }

    #[test]
    fn base32_of_the_rfc_secret() {
        assert_eq!(base32_decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ").unwrap(), b"12345678901234567890");
        // what a QR code gives: lowercase, spaces, padding
        assert_eq!(base32_decode("gezd gnbv gy3t qojq =").unwrap()[..4], b"1234"[..4]);
        assert!(base32_decode("no-base32-§").is_err());
    }

    #[test]
    fn sha1_vectors() {
        assert_eq!(hex(&sha1(b"abc")), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(hex(&sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }
}
