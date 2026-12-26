//! Signed media links. Video players (Chromium, ffmpeg, mpv, AVPlayer) can't send a password header when
//! they fetch a file, so each stream gets a link that carries its own proof: the password's id, the
//! Real-Debrid file and an expiry, signed with a secret that only this tunnel knows. Nothing is stored,
//! so links survive a restart of the tunnel.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

#[derive(Serialize, Deserialize, Debug, PartialEq, Eq)]
pub struct Claims {
    /// Id of the password this stream belongs to.
    pub p: String,
    /// The Real-Debrid file.
    pub u: String,
    /// Expiry, seconds since 1970.
    pub exp: u64,
    /// The device the link was made for, when the app said which.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub d: Option<String>,
    /// What the link is for: `Some("dl")` for a download (a file saved on a device), `None` for a stream.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub k: Option<String>,
}

/// `Claims::k` of a download link.
pub const DOWNLOAD: &str = "dl";

impl Claims {
    pub fn is_download(&self) -> bool {
        self.k.as_deref() == Some(DOWNLOAD)
    }
}

fn mac(secret: &[u8]) -> HmacSha256 {
    HmacSha256::new_from_slice(secret).expect("HMAC takes keys of any length")
}

pub fn sign(secret: &[u8], claims: &Claims) -> String {
    let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).expect("claims serialize"));
    let mut m = mac(secret);
    m.update(body.as_bytes());
    format!("{body}.{}", URL_SAFE_NO_PAD.encode(m.finalize().into_bytes()))
}

/// The claims when the signature is ours and the link hasn't expired.
pub fn verify(secret: &[u8], token: &str, now: u64) -> Option<Claims> {
    let (body, sig) = token.split_once('.')?;
    let sig = URL_SAFE_NO_PAD.decode(sig).ok()?;
    let mut m = mac(secret);
    m.update(body.as_bytes());
    m.verify_slice(&sig).ok()?; // constant-time
    let claims: Claims = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(body).ok()?).ok()?;
    (claims.exp > now).then_some(claims)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claims() -> Claims {
        Claims { p: "abc".into(), u: "https://20-4.download.real-debrid.com/d/X/file.mkv".into(), exp: 2_000, d: Some("dev-1".into()), k: None }
    }

    #[test]
    fn a_download_link_says_so_and_old_links_are_streams() {
        let token = sign(b"secret", &Claims { k: Some(DOWNLOAD.into()), ..claims() });
        assert!(verify(b"secret", &token, 1_000).unwrap().is_download());
        // A link made before downloads existed has no `k`.
        let old = URL_SAFE_NO_PAD.encode(br#"{"p":"abc","u":"https://x/y","exp":2000}"#);
        let mut m = mac(b"secret");
        m.update(old.as_bytes());
        let token = format!("{old}.{}", URL_SAFE_NO_PAD.encode(m.finalize().into_bytes()));
        assert!(!verify(b"secret", &token, 1_000).unwrap().is_download());
    }

    #[test]
    fn round_trip() {
        let token = sign(b"secret", &claims());
        assert_eq!(verify(b"secret", &token, 1_000), Some(claims()));
    }

    #[test]
    fn rejects_expired_wrong_secret_and_tampering() {
        let token = sign(b"secret", &claims());
        assert_eq!(verify(b"secret", &token, 2_000), None);
        assert_eq!(verify(b"other", &token, 1_000), None);
        let (body, sig) = token.split_once('.').unwrap();
        let forged = Claims { p: "abc".into(), u: "https://evil.example/x".into(), exp: 2_000, d: None, k: None };
        let forged_body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&forged).unwrap());
        assert_eq!(verify(b"secret", &format!("{forged_body}.{sig}"), 1_000), None);
        assert_eq!(verify(b"secret", &format!("{body}.AAAA"), 1_000), None);
        assert_eq!(verify(b"secret", "garbage", 1_000), None);
    }
}
