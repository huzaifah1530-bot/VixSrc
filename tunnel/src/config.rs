//! What the tunnel remembers: the passwords (with their nicknames and caps) and the Real-Debrid key.
//!
//! Passwords are stored as salted SHA-256 hashes. The ones the tunnel makes are 80 random bits, so a
//! fast hash is enough; a password someone typed in themselves is held to a minimum length.

use crate::secure;
use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::RwLock;
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

pub const MIN_PASSWORD_LEN: usize = 8;
/// No letters that are easy to misread (l, o) and no 0/1.
const ALPHABET: &[u8; 32] = b"23456789abcdefghijkmnpqrstuvwxyz";

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PasswordEntry {
    pub id: String,
    pub nickname: String,
    salt: String,
    hash: String,
    /// The highest average bitrate of the files this password is offered, in megabits a second (the apps hide the
    /// rest). It doesn’t slow anything down. `None` is no limit.
    pub cap_mbps: Option<f64>,
    /// Whether this password may download files to its devices (download links, `/resolve/...?dl=1`).
    pub allow_downloads: bool,
    pub enabled: bool,
    pub created: u64,
    /// How many different devices may use this password. `None` is no limit. A device takes a place the first
    /// time it is seen and keeps it until the place is freed in the admin page.
    #[serde(default)]
    pub max_devices: Option<u32>,
}

impl PasswordEntry {
    /// Everything but the hash, for the admin API.
    pub fn public(&self) -> Value {
        json!({
            "id": self.id, "nickname": self.nickname, "capMbps": self.cap_mbps,
            "allowDownloads": self.allow_downloads, "enabled": self.enabled, "created": self.created, "maxDevices": self.max_devices,
        })
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ConfigFile {
    passwords: Vec<PasswordEntry>,
    /// Signs media links and admin sessions (base64).
    media_secret: String,
    /// The admin page's password: salted hash, like the others (base64). Empty until one is set.
    #[serde(default)]
    admin_salt: String,
    #[serde(default)]
    admin_hash: String,
    /// Whether the admin page answers from outside the home network (only ever over HTTPS).
    #[serde(default)]
    admin_remote: bool,
    /// Megabits a second the whole tunnel may send, every password together. `None` is no limit.
    #[serde(default = "default_tunnel_limit")]
    tunnel_limit_mbps: Option<f64>,
}

pub const DEFAULT_TUNNEL_LIMIT_MBPS: f64 = 500.0;

fn default_tunnel_limit() -> Option<f64> {
    Some(DEFAULT_TUNNEL_LIMIT_MBPS)
}

pub struct Store {
    dir: PathBuf,
    file: RwLock<ConfigFile>,
    rd_key: RwLock<Option<String>>,
}

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("the system has no source of randomness");
    bytes
}

/// `k7qm-9xte-w3pd-hn2c`
pub fn generate_password() -> String {
    let raw: [u8; 16] = random();
    let chars: Vec<u8> = raw.iter().map(|b| ALPHABET[(b & 31) as usize]).collect();
    chars.chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-")
}

fn hash_password(salt: &[u8], password: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(salt);
    h.update(password.as_bytes());
    h.finalize().into()
}

/// A cap must be a real number of megabits; `None` is allowed and means unlimited.
pub fn valid_cap(cap: Option<f64>) -> Result<()> {
    if let Some(c) = cap {
        if !c.is_finite() || c <= 0.0 || c > 100_000.0 {
            bail!("The cap must be a number of megabits per second above 0.");
        }
    }
    Ok(())
}

fn valid_nickname(name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 40 || name.chars().any(char::is_control) {
        bail!("A nickname is 1 to 40 characters.");
    }
    Ok(name.to_string())
}

impl Store {
    /// `%APPDATA%\VelaTunnel`, or `VELA_TUNNEL_DIR` when set.
    pub fn default_dir() -> PathBuf {
        if let Some(dir) = std::env::var_os("VELA_TUNNEL_DIR") {
            return PathBuf::from(dir);
        }
        let base = std::env::var_os("APPDATA")
            .or_else(|| std::env::var_os("XDG_CONFIG_HOME"))
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .unwrap_or_else(|| PathBuf::from("."));
        base.join("VelaTunnel")
    }

    /// The folder the settings, key and certificate are kept in.
    pub fn dir(&self) -> &std::path::Path {
        &self.dir
    }

    pub fn open(dir: PathBuf) -> Result<Store> {
        std::fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
        let path = dir.join("config.json");
        let mut file: ConfigFile = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).with_context(|| format!("reading {}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => ConfigFile::default(),
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };
        let fresh = file.media_secret.is_empty();
        if fresh {
            file.media_secret = STANDARD.encode(random::<32>());
            file.tunnel_limit_mbps = default_tunnel_limit();
        }
        let rd_key = match std::fs::read(dir.join("realdebrid.bin")) {
            Ok(bytes) => Some(String::from_utf8(secure::unprotect(&bytes)?).context("the saved Real-Debrid key is damaged")?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e).context("reading the saved Real-Debrid key"),
        };
        let store = Store { dir, file: RwLock::new(file), rd_key: RwLock::new(rd_key) };
        if fresh {
            store.save(&store.file.read().unwrap())?;
        }
        Ok(store)
    }

    fn save(&self, file: &ConfigFile) -> Result<()> {
        secure::write_private(&self.dir.join("config.json"), &serde_json::to_vec_pretty(file)?)
    }

    pub fn media_secret(&self) -> Vec<u8> {
        STANDARD.decode(&self.file.read().unwrap().media_secret).unwrap_or_default()
    }

    pub fn list(&self) -> Vec<PasswordEntry> {
        self.file.read().unwrap().passwords.clone()
    }

    pub fn get(&self, id: &str) -> Option<PasswordEntry> {
        self.file.read().unwrap().passwords.iter().find(|p| p.id == id).cloned()
    }

    /// The entry this password belongs to. Every entry is compared, so the time taken doesn't show
    /// which one matched.
    pub fn find_by_password(&self, password: &str) -> Option<PasswordEntry> {
        let file = self.file.read().unwrap();
        let mut found = None;
        for entry in &file.passwords {
            let Ok(salt) = STANDARD.decode(&entry.salt) else { continue };
            let Ok(expected) = STANDARD.decode(&entry.hash) else { continue };
            if hash_password(&salt, password).ct_eq(&expected).into() {
                found = Some(entry.clone());
            }
        }
        found
    }

    /// Adds a password and returns it with the text to give to the person (shown once, never stored).
    pub fn add(&self, nickname: &str, password: Option<&str>, cap_mbps: Option<f64>, allow_downloads: bool) -> Result<(PasswordEntry, String)> {
        let nickname = valid_nickname(nickname)?;
        valid_cap(cap_mbps)?;
        let password = match password {
            Some(p) if p.chars().count() < MIN_PASSWORD_LEN => bail!("A password needs at least {MIN_PASSWORD_LEN} characters."),
            Some(p) => p.to_string(),
            None => generate_password(),
        };
        let mut file = self.file.write().unwrap();
        if file.passwords.iter().any(|p| p.nickname.eq_ignore_ascii_case(&nickname)) {
            bail!("There is already a password called {nickname}.");
        }
        if file.passwords.iter().any(|p| {
            let (Ok(salt), Ok(hash)) = (STANDARD.decode(&p.salt), STANDARD.decode(&p.hash)) else { return false };
            bool::from(hash_password(&salt, &password).ct_eq(&hash))
        }) {
            bail!("Another password already uses that text.");
        }
        let salt: [u8; 16] = random();
        let entry = PasswordEntry {
            id: URL_SAFE_NO_PAD.encode(random::<9>()),
            nickname,
            salt: STANDARD.encode(salt),
            hash: STANDARD.encode(hash_password(&salt, &password)),
            cap_mbps,
            allow_downloads,
            enabled: true,
            created: now(),
            max_devices: None,
        };
        file.passwords.push(entry.clone());
        self.save(&file)?;
        Ok((entry, password))
    }

    /// Changes an entry's nickname, cap, download permission or on/off state.
    pub fn update(&self, id: &str, change: impl FnOnce(&mut PasswordEntry) -> Result<()>) -> Result<PasswordEntry> {
        let mut file = self.file.write().unwrap();
        let index = file.passwords.iter().position(|p| p.id == id).context("No such password.")?;
        let mut entry = file.passwords[index].clone();
        change(&mut entry)?;
        entry.nickname = valid_nickname(&entry.nickname)?;
        valid_cap(entry.cap_mbps)?;
        if entry.max_devices.is_some_and(|n| n == 0 || n > 100) {
            bail!("The device limit is between 1 and 100, or none.");
        }
        if file.passwords.iter().enumerate().any(|(i, p)| i != index && p.nickname.eq_ignore_ascii_case(&entry.nickname)) {
            bail!("There is already a password called {}.", entry.nickname);
        }
        file.passwords[index] = entry.clone();
        self.save(&file)?;
        Ok(entry)
    }

    /// Gives an entry a new random password. The old one stops working.
    pub fn reset_password(&self, id: &str) -> Result<String> {
        let password = generate_password();
        let mut file = self.file.write().unwrap();
        let entry = file.passwords.iter_mut().find(|p| p.id == id).context("No such password.")?;
        let salt: [u8; 16] = random();
        entry.salt = STANDARD.encode(salt);
        entry.hash = STANDARD.encode(hash_password(&salt, &password));
        self.save(&file)?;
        Ok(password)
    }

    pub fn remove(&self, id: &str) -> Result<()> {
        let mut file = self.file.write().unwrap();
        let before = file.passwords.len();
        file.passwords.retain(|p| p.id != id);
        if file.passwords.len() == before {
            bail!("No such password.");
        }
        self.save(&file)
    }

    pub const MIN_ADMIN_PASSWORD_LEN: usize = 10;

    pub fn admin_password_set(&self) -> bool {
        !self.file.read().unwrap().admin_hash.is_empty()
    }

    pub fn set_admin_password(&self, password: &str) -> Result<()> {
        if password.chars().count() < Self::MIN_ADMIN_PASSWORD_LEN {
            bail!("The admin password needs at least {} characters.", Self::MIN_ADMIN_PASSWORD_LEN);
        }
        let mut file = self.file.write().unwrap();
        let salt: [u8; 16] = random();
        file.admin_salt = STANDARD.encode(salt);
        file.admin_hash = STANDARD.encode(hash_password(&salt, password));
        self.save(&file)
    }

    /// Changes whenever the admin password does, so changing it ends every login that was open.
    pub fn admin_fingerprint(&self) -> String {
        self.file.read().unwrap().admin_hash.chars().take(16).collect()
    }

    pub fn check_admin_password(&self, password: &str) -> bool {
        let file = self.file.read().unwrap();
        let (Ok(salt), Ok(expected)) = (STANDARD.decode(&file.admin_salt), STANDARD.decode(&file.admin_hash)) else { return false };
        !expected.is_empty() && bool::from(hash_password(&salt, password).ct_eq(&expected))
    }

    pub fn tunnel_limit_mbps(&self) -> Option<f64> {
        self.file.read().unwrap().tunnel_limit_mbps
    }

    pub fn set_tunnel_limit_mbps(&self, limit: Option<f64>) -> Result<()> {
        valid_cap(limit)?;
        let mut file = self.file.write().unwrap();
        file.tunnel_limit_mbps = limit;
        self.save(&file)
    }

    pub fn admin_remote(&self) -> bool {
        self.file.read().unwrap().admin_remote
    }

    pub fn set_admin_remote(&self, on: bool) -> Result<()> {
        let mut file = self.file.write().unwrap();
        file.admin_remote = on;
        self.save(&file)
    }

    pub fn rd_key(&self) -> Option<String> {
        self.rd_key.read().unwrap().clone()
    }

    pub fn set_rd_key(&self, key: &str) -> Result<()> {
        secure::write_private(&self.dir.join("realdebrid.bin"), &secure::protect(key.as_bytes())?)?;
        *self.rd_key.write().unwrap() = Some(key.to_string());
        Ok(())
    }

    pub fn clear_rd_key(&self) -> Result<()> {
        match std::fs::remove_file(self.dir.join("realdebrid.bin")) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e).context("removing the saved Real-Debrid key"),
        }
        *self.rd_key.write().unwrap() = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store() -> (Store, PathBuf) {
        let dir = std::env::temp_dir().join(format!("vela-tunnel-test-{}", generate_password()));
        (Store::open(dir.clone()).unwrap(), dir)
    }

    #[test]
    fn generated_passwords_look_right() {
        let p = generate_password();
        assert_eq!(p.len(), 19);
        assert!(p.split('-').all(|g| g.len() == 4 && g.bytes().all(|b| ALPHABET.contains(&b))));
        assert_ne!(p, generate_password());
    }

    #[test]
    fn add_authenticate_and_persist() {
        let (store, dir) = temp_store();
        let (entry, password) = store.add("Mum", None, Some(10.0), false).unwrap();
        assert_eq!(store.find_by_password(&password).unwrap().id, entry.id);
        assert!(store.find_by_password("wrong").is_none());
        let reopened = Store::open(dir.clone()).unwrap();
        assert_eq!(reopened.find_by_password(&password).unwrap().cap_mbps, Some(10.0));
        assert_eq!(reopened.media_secret(), store.media_secret());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn stored_file_has_no_plain_password() {
        let (store, dir) = temp_store();
        let (_, password) = store.add("Dad", None, None, true).unwrap();
        let text = std::fs::read_to_string(dir.join("config.json")).unwrap();
        assert!(!text.contains(&password));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn rejects_bad_input() {
        let (store, dir) = temp_store();
        assert!(store.add("", None, None, false).is_err());
        assert!(store.add("A", Some("short"), None, false).is_err());
        assert!(store.add("A", None, Some(0.0), false).is_err());
        assert!(store.add("A", None, Some(f64::NAN), false).is_err());
        store.add("A", None, None, false).unwrap();
        assert!(store.add("a", None, None, false).is_err(), "nicknames are unique ignoring case");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn reset_and_remove() {
        let (store, dir) = temp_store();
        let (entry, old) = store.add("Sam", None, None, false).unwrap();
        let new = store.reset_password(&entry.id).unwrap();
        assert!(store.find_by_password(&old).is_none());
        assert!(store.find_by_password(&new).is_some());
        store.remove(&entry.id).unwrap();
        assert!(store.find_by_password(&new).is_none());
        assert!(store.remove(&entry.id).is_err());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn real_debrid_key_round_trips_and_is_not_plain_on_windows() {
        let (store, dir) = temp_store();
        store.set_rd_key("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123").unwrap();
        let reopened = Store::open(dir.clone()).unwrap();
        assert_eq!(reopened.rd_key().as_deref(), Some("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123"));
        #[cfg(windows)]
        assert!(!std::fs::read(dir.join("realdebrid.bin")).unwrap().windows(10).any(|w| w == b"ABCDEFGHIJ"));
        store.clear_rd_key().unwrap();
        assert!(Store::open(dir.clone()).unwrap().rd_key().is_none());
        std::fs::remove_dir_all(dir).ok();
    }
}
