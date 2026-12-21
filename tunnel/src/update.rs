//! Updating the tunnel from the admin page.
//!
//! An upload that installs a program would let anyone who got into the admin page run anything on the laptop.
//! So the tunnel only installs builds that are **signed**: the file must carry a signature made with a private
//! key that never leaves the PC the tunnel is built on, and the matching public key is built into the tunnel
//! (`PUBLIC_KEY`). A stolen admin password can install nothing the owner didn't sign.
//!
//! A `.velaupdate` file is the new program followed by its 64-byte signature and the 8 bytes `VELASIG1`.
//! Installing it:
//!   1. check the signature;
//!   2. write the program next to the running one and run its `selftest` (it starts a copy of the server on a
//!      spare port and answers a request) and `version`;
//!   3. refuse a version that isn't newer (unless told otherwise);
//!   4. rename the running program to `*.old.exe` (Windows allows renaming a running program) and put the new
//!      one in its place;
//!   5. start the new program in a new window and stop this one. The new one waits for port 8000 to be free.
//! The old program stays, so the admin page can roll back.

use anyhow::{Context, Result, bail};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const MAGIC: &[u8; 8] = b"VELASIG1";
const DOMAIN: &[u8] = b"vela-tunnel-update-v1\0";
const SIGNATURE_LEN: usize = 64;
/// Biggest update file the admin page accepts.
pub const MAX_BYTES: usize = 80 * 1024 * 1024;

/// The public half of the key that signs updates. The private half is on the PC the tunnel is built on.
pub const PUBLIC_KEY: [u8; 32] = [106, 67, 38, 249, 29, 58, 130, 47, 207, 211, 141, 14, 170, 234, 111, 237, 50, 223, 49, 58, 154, 254, 200, 66, 55, 234, 122, 73, 63, 3, 69, 74];

#[derive(Clone)]
pub struct UpdateSettings {
    pub public_key: [u8; 32],
    /// The program that is running (what an update replaces).
    pub exe: PathBuf,
    /// Whether to start the new program and stop this one (off in tests).
    pub restart: bool,
}

impl UpdateSettings {
    pub fn real() -> UpdateSettings {
        UpdateSettings { public_key: PUBLIC_KEY, exe: std::env::current_exe().unwrap_or_else(|_| PathBuf::from("vela-tunnel.exe")), restart: true }
    }

    fn sibling(&self, tag: &str) -> PathBuf {
        let stem = self.exe.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "vela-tunnel".into());
        let ext = self.exe.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
        self.exe.with_file_name(format!("{stem}.{tag}{ext}"))
    }

    pub fn old_path(&self) -> PathBuf {
        self.sibling("old")
    }

    pub fn new_path(&self) -> PathBuf {
        self.sibling("new")
    }

    pub fn rollback_available(&self) -> bool {
        self.old_path().exists()
    }
}

// ---- signing (on the PC the tunnel is built on)

pub fn sign(exe: &[u8], key: &SigningKey) -> Vec<u8> {
    let mut message = DOMAIN.to_vec();
    message.extend_from_slice(exe);
    let signature = key.sign(&message);
    let mut out = Vec::with_capacity(exe.len() + SIGNATURE_LEN + MAGIC.len());
    out.extend_from_slice(exe);
    out.extend_from_slice(&signature.to_bytes());
    out.extend_from_slice(MAGIC);
    out
}

/// The program inside an update file, once its signature checks out.
pub fn verify<'a>(file: &'a [u8], public_key: &[u8; 32]) -> Result<&'a [u8]> {
    if file.len() < MAGIC.len() + SIGNATURE_LEN + 1024 || !file.ends_with(MAGIC) {
        bail!("That isn’t an update file for the tunnel (.velaupdate).");
    }
    let (rest, _) = file.split_at(file.len() - MAGIC.len());
    let (exe, signature) = rest.split_at(rest.len() - SIGNATURE_LEN);
    let signature = Signature::from_slice(signature).context("the signature is damaged")?;
    let key = VerifyingKey::from_bytes(public_key).context("this tunnel has no valid update key built in")?;
    let mut message = DOMAIN.to_vec();
    message.extend_from_slice(exe);
    key.verify_strict(&message, &signature)
        .map_err(|_| anyhow::anyhow!("This update isn’t signed with the key this tunnel trusts, so it was not installed."))?;
    Ok(exe)
}

// ---- installing

/// `0.2.1` as numbers, from `vela-tunnel 0.2.1` (anything after a `-` is ignored).
pub fn parse_version(text: &str) -> Option<(u32, u32, u32)> {
    let word = text.split_whitespace().last()?;
    let mut parts = word.split('-').next()?.split('.').map(|p| p.parse::<u32>().ok());
    Some((parts.next()??, parts.next()??, parts.next()??))
}

pub fn current_version() -> (u32, u32, u32) {
    parse_version(env!("CARGO_PKG_VERSION")).unwrap_or((0, 0, 0))
}

/// Runs a program with these arguments and waits at most `limit` for it. Returns its output when it succeeds.
fn run(exe: &Path, args: &[&str], limit: Duration) -> Result<String> {
    let mut child = Command::new(exe).args(args)
        .env("VELA_TUNNEL_DIR", std::env::temp_dir().join(format!("vela-selftest-{}", std::process::id())))
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn().context("starting the new program")?;
    let started = Instant::now();
    loop {
        match child.try_wait()? {
            Some(status) => {
                let output = child.wait_with_output()?;
                let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !status.success() {
                    bail!("{} {}: {}", exe.file_name().unwrap_or_default().to_string_lossy(), args.join(" "), String::from_utf8_lossy(&output.stderr).trim());
                }
                return Ok(text);
            }
            None if started.elapsed() > limit => {
                let _ = child.kill();
                bail!("The new program didn’t answer `{}` in time.", args.join(" "));
            }
            None => std::thread::sleep(Duration::from_millis(100)),
        }
    }
}

pub struct Staged {
    pub version: (u32, u32, u32),
    pub path: PathBuf,
}

/// Checks an update file and gets it ready next to the running program. Nothing is replaced yet.
pub fn stage(file: &[u8], settings: &UpdateSettings, allow_older: bool) -> Result<Staged> {
    let exe = verify(file, &settings.public_key)?;
    if cfg!(windows) && !exe.starts_with(b"MZ") {
        bail!("The signed file isn’t a Windows program.");
    }
    let path = settings.new_path();
    std::fs::write(&path, exe).with_context(|| format!("saving the update next to the tunnel ({}). Is that folder writable?", path.display()))?;
    let check = || -> Result<(u32, u32, u32)> {
        run(&path, &["selftest"], Duration::from_secs(30)).context("The new program failed its self-test, so it was not installed")?;
        let version = parse_version(&run(&path, &["version"], Duration::from_secs(10))?).context("The new program didn’t say its version")?;
        if version <= current_version() && !allow_older {
            bail!("That is version {}.{}.{}, and this tunnel is already {}.{}.{}. Tick “allow an older version” to install it anyway.",
                version.0, version.1, version.2, current_version().0, current_version().1, current_version().2);
        }
        Ok(version)
    };
    match check() {
        Ok(version) => Ok(Staged { version, path }),
        Err(e) => {
            let _ = std::fs::remove_file(&path);
            Err(e)
        }
    }
}

/// Swaps the staged program in. The running one is kept as `*.old.exe`.
pub fn commit(staged: &Staged, settings: &UpdateSettings) -> Result<()> {
    swap(&staged.path, settings)
}

/// Puts the previous program back.
pub fn rollback(settings: &UpdateSettings) -> Result<()> {
    let old = settings.old_path();
    if !old.exists() {
        bail!("There is no earlier version to go back to.");
    }
    // The running program becomes the "old" one, so rolling back twice returns to this version.
    let parked = settings.sibling("swap");
    std::fs::rename(&old, &parked).context("moving the earlier version aside")?;
    swap(&parked, settings)
}

fn swap(new: &Path, settings: &UpdateSettings) -> Result<()> {
    let (current, old) = (&settings.exe, settings.old_path());
    let _ = std::fs::remove_file(&old);
    std::fs::rename(current, &old).context("moving the running program aside")?;
    if let Err(e) = std::fs::rename(new, current) {
        // Put things back so the tunnel is whole.
        let _ = std::fs::rename(&old, current);
        return Err(e).context("putting the new program in place");
    }
    Ok(())
}

/// Starts the program at `exe` in a window of its own (it waits for this one to give up port 8000), ready for
/// this process to exit.
pub fn start_new(exe: &Path) -> Result<()> {
    let mut command = Command::new(exe);
    command.args(["serve", "--after-update"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        command.creation_flags(CREATE_NEW_CONSOLE);
    }
    command.stdin(Stdio::null()).spawn().context("starting the updated program")?;
    Ok(())
}

/// Removes what an earlier update left half-done.
pub fn clean_up(settings: &UpdateSettings) {
    let _ = std::fs::remove_file(settings.new_path());
    let _ = std::fs::remove_file(settings.sibling("swap"));
}

// ---- the signing key (on the PC the tunnel is built on)

pub fn signing_key_path() -> PathBuf {
    let base = std::env::var_os("APPDATA").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config"))).unwrap_or_else(|| PathBuf::from("."));
    base.join("VelaTunnelSigning").join("update-signing-key.bin")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32])
    }

    fn fake_exe() -> Vec<u8> {
        let mut v = b"MZ".to_vec();
        v.extend((0..4000u32).map(|i| (i % 251) as u8));
        v
    }

    #[test]
    fn a_signed_file_verifies_and_gives_back_the_program() {
        let exe = fake_exe();
        let file = sign(&exe, &key(1));
        assert_eq!(verify(&file, &key(1).verifying_key().to_bytes()).unwrap(), exe.as_slice());
    }

    #[test]
    fn nothing_else_gets_through() {
        let exe = fake_exe();
        let trusted = key(1).verifying_key().to_bytes();
        // Signed by someone else.
        assert!(verify(&sign(&exe, &key(2)), &trusted).is_err());
        // The program changed after it was signed.
        let mut tampered = sign(&exe, &key(1));
        tampered[100] ^= 1;
        assert!(verify(&tampered, &trusted).is_err());
        // The signature changed.
        let mut bad_sig = sign(&exe, &key(1));
        let n = bad_sig.len();
        bad_sig[n - MAGIC.len() - 5] ^= 1;
        assert!(verify(&bad_sig, &trusted).is_err());
        // No signature at all: a plain program, or too short, or the marker without a program.
        assert!(verify(&exe, &trusted).is_err());
        assert!(verify(b"VELASIG1", &trusted).is_err());
        assert!(verify(&[], &trusted).is_err());
        // A signature made for something else (another purpose) isn't accepted: the prefix is part of what is signed.
        let plain = key(1).sign(&exe).to_bytes();
        let mut forged = exe.clone();
        forged.extend_from_slice(&plain);
        forged.extend_from_slice(MAGIC);
        assert!(verify(&forged, &trusted).is_err());
    }

    #[test]
    fn versions() {
        assert_eq!(parse_version("vela-tunnel 0.2.1"), Some((0, 2, 1)));
        assert_eq!(parse_version("vela-tunnel 1.10.3-beta"), Some((1, 10, 3)));
        assert_eq!(parse_version("0.1.0"), Some((0, 1, 0)));
        assert_eq!(parse_version("vela-tunnel dev"), None);
        assert!((0, 2, 1) > (0, 2, 0) && (0, 10, 0) > (0, 9, 9));
    }

    #[test]
    fn swapping_keeps_the_old_one_and_rolls_back() {
        let dir = std::env::temp_dir().join(format!("vela-swap-{}", crate::config::generate_password()));
        std::fs::create_dir_all(&dir).unwrap();
        let settings = UpdateSettings { public_key: PUBLIC_KEY, exe: dir.join("vela-tunnel.exe"), restart: false };
        std::fs::write(&settings.exe, b"version one").unwrap();
        std::fs::write(settings.new_path(), b"version two").unwrap();
        commit(&Staged { version: (0, 0, 2), path: settings.new_path() }, &settings).unwrap();
        assert_eq!(std::fs::read(&settings.exe).unwrap(), b"version two");
        assert_eq!(std::fs::read(settings.old_path()).unwrap(), b"version one");
        assert!(settings.rollback_available());
        rollback(&settings).unwrap();
        assert_eq!(std::fs::read(&settings.exe).unwrap(), b"version one");
        assert_eq!(std::fs::read(settings.old_path()).unwrap(), b"version two", "rolling back again returns to the newer one");
        std::fs::remove_dir_all(dir).ok();
        assert!(UpdateSettings { public_key: PUBLIC_KEY, exe: PathBuf::from("nowhere/vela-tunnel.exe"), restart: false }.old_path().ends_with("vela-tunnel.old.exe"));
    }
}
