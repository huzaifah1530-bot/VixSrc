//! What a Vela app tells the tunnel about the device it runs on, so the tunnel can see how a password is
//! being used: on which devices, and whether it is being passed around.
//!
//! The app sends one header, `X-Vela-Device`, holding base64url JSON. The tunnel never trusts it: every field
//! is cut to a sensible length and anything unexpected is dropped. It is only ever sent to a Vela Tunnel,
//! never to Torrentio or Real-Debrid.
//!
//! The model is sent as the device's own code (`iPhone18,1`). Turning that into "iPhone 17 Pro" happens in the
//! admin page, so a new phone shows up without an app update.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const HEADER: &str = "x-vela-device";
const MAX_HEADER_BYTES: usize = 4096;

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct DeviceInfo {
    /// A random ID made once per install (on iPhone it survives deleting the app).
    pub id: String,
    /// What the owner calls it ("Sam's iPhone"), or the computer's name.
    pub name: Option<String>,
    /// The hardware's own code: `iPhone18,1`, or the computer's make and model when known.
    pub model: Option<String>,
    /// `ios`, `windows`, `macos` or `linux`.
    pub platform: Option<String>,
    /// The system and its version.
    pub os: Option<String>,
    /// The Vela version.
    pub app: Option<String>,
    pub cpu: Option<String>,
    pub cores: Option<u64>,
    /// Memory and storage, in bytes.
    pub ram: Option<u64>,
    pub disk: Option<u64>,
    /// `1206x2622@3`
    pub screen: Option<String>,
    pub lang: Option<String>,
    pub tz: Option<String>,
    /// Anything else the app sent (a few short values), kept as it came.
    pub extra: Map<String, Value>,
}

fn text(v: &Value, max: usize) -> Option<String> {
    let s = v.as_str()?;
    let cleaned: String = s.chars().filter(|c| !c.is_control()).take(max).collect();
    let cleaned = cleaned.trim().to_string();
    (!cleaned.is_empty()).then_some(cleaned)
}

fn number(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_f64().filter(|f| f.is_finite() && *f >= 0.0).map(|f| f as u64))
}

/// The device from an `X-Vela-Device` header value. None when it is missing, too big or has no usable ID.
pub fn parse_header(value: &str) -> Option<DeviceInfo> {
    if value.is_empty() || value.len() > MAX_HEADER_BYTES {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(value.trim_end_matches('=')).ok()?;
    let json: Value = serde_json::from_slice(&bytes).ok()?;
    let object = json.as_object()?;
    let id = object.get("id").and_then(|v| v.as_str())?;
    if id.len() < 8 || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return None;
    }
    let get = |key: &str, max: usize| object.get(key).and_then(|v| text(v, max));
    let mut extra = Map::new();
    if let Some(Value::Object(more)) = object.get("extra") {
        for (key, value) in more.iter().take(20) {
            let key: String = key.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').take(40).collect();
            if key.is_empty() {
                continue;
            }
            match value {
                Value::String(_) => {
                    if let Some(s) = text(value, 120) {
                        extra.insert(key, Value::String(s));
                    }
                }
                Value::Number(_) | Value::Bool(_) => {
                    extra.insert(key, value.clone());
                }
                _ => {}
            }
        }
    }
    Some(DeviceInfo {
        id: id.to_string(),
        name: get("name", 100),
        model: get("model", 80),
        platform: get("platform", 20),
        os: get("os", 80),
        app: get("app", 40),
        cpu: get("cpu", 100),
        cores: object.get("cores").and_then(number).map(|n| n.min(4096)),
        ram: object.get("ram").and_then(number),
        disk: object.get("disk").and_then(number),
        screen: get("screen", 40),
        lang: get("lang", 40),
        tz: get("tz", 60),
        extra,
    })
}

#[cfg(test)]
pub fn encode(value: &Value) -> String {
    URL_SAFE_NO_PAD.encode(serde_json::to_vec(value).unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_a_device() {
        let header = encode(&json!({
            "id": "8F3A9C2E-1B7D-4E55-A0C1-5D2E9B7A41F0", "name": "Sam’s iPhone", "model": "iPhone18,1", "platform": "ios",
            "os": "iOS 26.1", "app": "1.12.0 (410)", "ram": 12_000_000_000u64, "disk": 256_000_000_000u64, "cores": 6,
            "screen": "1206x2622@3", "lang": "en-GB", "tz": "Europe/London", "extra": { "lowPower": true, "idfv": "ABC-123", "nested": {"x": 1} }
        }));
        let d = parse_header(&header).unwrap();
        assert_eq!(d.id, "8F3A9C2E-1B7D-4E55-A0C1-5D2E9B7A41F0");
        assert_eq!(d.model.as_deref(), Some("iPhone18,1"));
        assert_eq!(d.ram, Some(12_000_000_000));
        assert_eq!(d.cores, Some(6));
        assert_eq!(d.extra.get("lowPower"), Some(&json!(true)));
        assert!(!d.extra.contains_key("nested"), "only short plain values are kept");
    }

    #[test]
    fn refuses_what_cannot_be_trusted() {
        assert!(parse_header("").is_none());
        assert!(parse_header("not base64 !!").is_none());
        assert!(parse_header(&encode(&json!({ "name": "no id" }))).is_none());
        assert!(parse_header(&encode(&json!({ "id": "short" }))).is_none());
        assert!(parse_header(&encode(&json!({ "id": "has spaces in the id here" }))).is_none());
        assert!(parse_header(&encode(&json!({ "id": "../../etc/passwd-ish-id" }))).is_none());
        assert!(parse_header(&"A".repeat(5000)).is_none());
    }

    #[test]
    fn cleans_and_limits_text() {
        let long = "x".repeat(500);
        let header = encode(&json!({ "id": "abcdef12-3456", "name": format!("a\u{0}b\nc{long}"), "cores": 99999999 }));
        let d = parse_header(&header).unwrap();
        let name = d.name.unwrap();
        assert!(name.len() <= 100 && !name.contains('\n') && !name.contains('\0'));
        assert_eq!(d.cores, Some(4096));
    }
}
