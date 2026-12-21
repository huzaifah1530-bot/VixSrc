//! HTTPS on the tunnel's one port, with a free Let's Encrypt certificate for a DuckDNS name.
//!
//! Let's Encrypt has to be sure the name is yours. The usual way needs port 80 or 443, which the tunnel
//! doesn't have. The DNS way needs neither: the tunnel puts a short code into the name's DuckDNS record (with
//! the DuckDNS token), Let's Encrypt reads it, and the certificate is issued. The tunnel renews it by itself
//! 30 days before it expires.
//!
//! On disk (next to the passwords): `https.json` (the name), `duckdns.bin` (the token), `tls-cert.pem`, and
//! `tls-key.bin` (the certificate's private key) and `acme-account*.bin` (the Let's Encrypt account key). The
//! secrets are encrypted for this Windows user, like the Real-Debrid key.

use crate::config::now;
use crate::secure;
use anyhow::{Context, Result, anyhow, bail};
use instant_acme::{Account, AccountCredentials, AuthorizationStatus, ChallengeType, Identifier, LetsEncrypt, NewAccount, NewOrder, OrderStatus, RetryPolicy};
use rustls::ServerConfig;
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tokio_rustls::TlsAcceptor;

/// A certificate is replaced when it has less than this long left.
const RENEW_BEFORE_SECS: u64 = 30 * 24 * 3600;

#[derive(Serialize, Deserialize, Clone)]
struct Saved {
    domain: String,
    /// Let's Encrypt's practice server: its certificates are not trusted by anything. For trying this out
    /// without using up the real server's limits.
    staging: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    Off,
    Issuing,
    Ready,
    Failed(String),
}

pub struct Https {
    dir: PathBuf,
    acceptor: RwLock<Option<TlsAcceptor>>,
    saved: Mutex<Option<Saved>>,
    status: Mutex<Status>,
    expires: Mutex<Option<u64>>,
}

/// `name.duckdns.org` (one label, letters, digits and hyphens).
pub fn valid_domain(domain: &str) -> bool {
    let Some(sub) = domain.strip_suffix(".duckdns.org") else { return false };
    !sub.is_empty() && sub.len() <= 63 && !sub.starts_with('-') && !sub.ends_with('-')
        && sub.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn valid_token(token: &str) -> bool {
    (20..=64).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// A program on this PC or on the home network. Only these may use plain HTTP once HTTPS is on.
pub fn is_private(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00 || (v6.segments()[0] & 0xffc0) == 0xfe80,
    }
}

impl Https {
    pub fn load(dir: &Path) -> Arc<Https> {
        let saved = std::fs::read(dir.join("https.json")).ok().and_then(|b| serde_json::from_slice::<Saved>(&b).ok());
        let https = Arc::new(Https {
            dir: dir.to_path_buf(),
            acceptor: RwLock::new(None),
            saved: Mutex::new(saved),
            status: Mutex::new(Status::Off),
            expires: Mutex::new(None),
        });
        let chain = std::fs::read(dir.join("tls-cert.pem")).ok();
        let key = std::fs::read(dir.join("tls-key.bin")).ok().and_then(|b| secure::unprotect(&b).ok());
        if let (Some(chain), Some(key)) = (chain, key) {
            if let Err(e) = https.install_pem(&chain, &key) {
                *https.status.lock().unwrap() = Status::Failed(format!("The saved certificate can’t be used: {e}"));
            }
        }
        https
    }

    /// Starts speaking HTTPS with this certificate (and the key for it, both PEM).
    pub fn install_pem(&self, chain_pem: &[u8], key_pem: &[u8]) -> Result<()> {
        let certs = CertificateDer::pem_slice_iter(chain_pem).collect::<Result<Vec<_>, _>>().context("reading the certificate")?;
        if certs.is_empty() {
            bail!("the certificate file is empty");
        }
        let key = PrivateKeyDer::from_pem_slice(key_pem).context("reading the private key")?;
        let (_, parsed) = x509_parser::parse_x509_certificate(&certs[0]).map_err(|e| anyhow!("reading the certificate: {e}"))?;
        let expires = parsed.validity().not_after.timestamp().max(0) as u64;
        let mut config = ServerConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(certs, key)
            .context("the certificate and key don’t belong together")?;
        config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
        *self.acceptor.write().unwrap() = Some(TlsAcceptor::from(Arc::new(config)));
        *self.expires.lock().unwrap() = Some(expires);
        *self.status.lock().unwrap() = Status::Ready;
        Ok(())
    }

    pub fn acceptor(&self) -> Option<TlsAcceptor> {
        self.acceptor.read().unwrap().clone()
    }

    /// The name the certificate is for (lower case), once one is set up.
    pub fn domain(&self) -> Option<String> {
        self.saved.lock().unwrap().as_ref().map(|s| s.domain.clone())
    }

    /// With a certificate in place, plain HTTP is only for this PC and the home network.
    pub fn enabled(&self) -> bool {
        self.acceptor.read().unwrap().is_some()
    }

    pub fn status_json(&self) -> Value {
        let saved = self.saved.lock().unwrap().clone();
        let (state, error) = match &*self.status.lock().unwrap() {
            Status::Off => ("off", None),
            Status::Issuing => ("issuing", None),
            Status::Ready => ("ready", None),
            Status::Failed(e) => ("failed", Some(e.clone())),
        };
        json!({
            "state": state, "error": error,
            "domain": saved.as_ref().map(|s| s.domain.clone()),
            "testCertificate": saved.as_ref().map(|s| s.staging).unwrap_or(false),
            "expires": *self.expires.lock().unwrap(),
        })
    }

    /// Saves the name and the DuckDNS token, then gets a certificate in the background (about a minute).
    pub fn start(self: &Arc<Self>, domain: &str, token: &str, staging: bool) -> Result<()> {
        let domain = domain.trim().to_ascii_lowercase();
        let token = token.trim();
        if !valid_domain(&domain) {
            bail!("That isn’t a DuckDNS name. It looks like yourname.duckdns.org.");
        }
        if !valid_token(token) {
            bail!("That doesn’t look like a DuckDNS token (copy it from the top of duckdns.org once you’re signed in).");
        }
        {
            let mut status = self.status.lock().unwrap();
            if *status == Status::Issuing {
                bail!("A certificate is already being requested.");
            }
            *status = Status::Issuing;
        }
        let saved = Saved { domain: domain.clone(), staging };
        let write = || -> Result<()> {
            secure::write_private(&self.dir.join("duckdns.bin"), &secure::protect(token.as_bytes())?)?;
            secure::write_private(&self.dir.join("https.json"), &serde_json::to_vec_pretty(&saved)?)
        };
        if let Err(e) = write() {
            *self.status.lock().unwrap() = Status::Failed(e.to_string());
            return Err(e);
        }
        *self.saved.lock().unwrap() = Some(saved);
        let (this, token) = (self.clone(), token.to_string());
        tokio::spawn(async move { this.run(domain, token, staging).await });
        Ok(())
    }

    /// Turns HTTPS off and forgets the certificate, the token and the Let's Encrypt account.
    pub fn disable(&self) -> Result<()> {
        *self.acceptor.write().unwrap() = None;
        *self.saved.lock().unwrap() = None;
        *self.expires.lock().unwrap() = None;
        *self.status.lock().unwrap() = Status::Off;
        for name in ["https.json", "duckdns.bin", "tls-cert.pem", "tls-key.bin", "acme-account.bin", "acme-account-staging.bin"] {
            match std::fs::remove_file(self.dir.join(name)) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e).with_context(|| format!("removing {name}")),
            }
        }
        Ok(())
    }

    async fn run(self: Arc<Self>, domain: String, token: String, staging: bool) {
        let outcome = async {
            let (chain, key) = obtain(&self.dir, &domain, &token, staging).await?;
            self.install_pem(chain.as_bytes(), key.as_bytes())?;
            std::fs::write(self.dir.join("tls-cert.pem"), chain.as_bytes()).context("saving the certificate")?;
            secure::write_private(&self.dir.join("tls-key.bin"), &secure::protect(key.as_bytes())?)?;
            Ok::<(), anyhow::Error>(())
        }.await;
        match outcome {
            Ok(()) => {}
            Err(e) => {
                // A certificate that's still good keeps serving; the failure is shown next to it.
                let keep = self.enabled();
                *self.status.lock().unwrap() = Status::Failed(format!("{e:#}"));
                if keep {
                    eprintln!("Renewing the certificate failed: {e:#}");
                }
            }
        }
    }

    /// Whether a certificate should be requested now: a name is saved and the certificate is missing or old.
    fn due(&self) -> bool {
        if self.saved.lock().unwrap().is_none() || *self.status.lock().unwrap() == Status::Issuing {
            return false;
        }
        match *self.expires.lock().unwrap() {
            Some(expires) => expires.saturating_sub(now()) < RENEW_BEFORE_SECS,
            None => true,
        }
    }

    /// Checks twice a day whether the certificate needs renewing, and renews it.
    pub async fn renewals(self: Arc<Self>) {
        tokio::time::sleep(Duration::from_secs(30)).await;
        loop {
            if self.due() {
                let saved = self.saved.lock().unwrap().clone();
                let token = std::fs::read(self.dir.join("duckdns.bin")).ok().and_then(|b| secure::unprotect(&b).ok()).and_then(|b| String::from_utf8(b).ok());
                if let (Some(saved), Some(token)) = (saved, token) {
                    *self.status.lock().unwrap() = Status::Issuing;
                    self.clone().run(saved.domain, token, saved.staging).await;
                }
            }
            tokio::time::sleep(Duration::from_secs(12 * 3600)).await;
        }
    }
}

/// Sets (or, with `None`, clears) the TXT record on a DuckDNS name.
async fn duckdns_txt(client: &reqwest::Client, sub: &str, token: &str, txt: Option<&str>) -> Result<()> {
    let tail = match txt {
        Some(value) => format!("&txt={value}"),
        None => "&txt=&clear=true".to_string(),
    };
    let url = format!("https://www.duckdns.org/update?domains={sub}&token={token}&verbose=true{tail}");
    // `without_url`: the address holds the token, which must never reach a message.
    let res = client.get(url).timeout(Duration::from_secs(20)).send().await
        .map_err(|e| anyhow!("Couldn’t reach DuckDNS: {}", e.without_url()))?;
    let body = res.text().await.map_err(|e| anyhow!("DuckDNS sent something unreadable: {}", e.without_url()))?;
    if !body.trim_start().starts_with("OK") {
        bail!("DuckDNS refused the token or the name. Check that the token belongs to the account that owns {sub}.duckdns.org.");
    }
    Ok(())
}

/// Asks Let's Encrypt for a certificate for `domain`, proving the name with DuckDNS. Returns (chain, key) PEM.
async fn obtain(dir: &Path, domain: &str, token: &str, staging: bool) -> Result<(String, String)> {
    let sub = domain.strip_suffix(".duckdns.org").context("not a DuckDNS name")?.to_string();
    let client = reqwest::Client::new();
    let directory = if staging { LetsEncrypt::Staging } else { LetsEncrypt::Production }.url().to_owned();

    // The same Let's Encrypt account is reused for every renewal.
    let account_file = dir.join(if staging { "acme-account-staging.bin" } else { "acme-account.bin" });
    let saved = std::fs::read(&account_file).ok().and_then(|b| secure::unprotect(&b).ok())
        .and_then(|b| serde_json::from_slice::<AccountCredentials>(&b).ok());
    let account = match saved {
        Some(credentials) => Account::builder()?.from_credentials(credentials).await.context("opening the Let’s Encrypt account")?,
        None => {
            let (account, credentials) = Account::builder()?
                .create(&NewAccount { contact: &[], terms_of_service_agreed: true, only_return_existing: false }, directory, None)
                .await.context("creating a Let’s Encrypt account")?;
            secure::write_private(&account_file, &secure::protect(&serde_json::to_vec(&credentials)?)?)?;
            account
        }
    };

    let mut order = account.new_order(&NewOrder::new(&[Identifier::Dns(domain.to_string())])).await.context("asking Let’s Encrypt for a certificate")?;
    let mut authorizations = order.authorizations();
    while let Some(result) = authorizations.next().await {
        let mut authorization = result.context("reading Let’s Encrypt’s challenge")?;
        match authorization.status {
            AuthorizationStatus::Pending => {}
            AuthorizationStatus::Valid => continue,
            other => bail!("Let’s Encrypt can’t check this name right now ({other:?})"),
        }
        let mut challenge = authorization.challenge(ChallengeType::Dns01).context("Let’s Encrypt offered no DNS check")?;
        let code = challenge.key_authorization().dns_value();
        duckdns_txt(&client, &sub, token, Some(&code)).await?;
        // DuckDNS publishes the record within moments; give every resolver a little longer.
        tokio::time::sleep(Duration::from_secs(20)).await;
        challenge.set_ready().await.context("telling Let’s Encrypt the code is in place")?;
    }
    let status = order.poll_ready(&RetryPolicy::default()).await.context("waiting for Let’s Encrypt to check the name")?;
    // Best effort: the code is no longer needed.
    let _ = duckdns_txt(&client, &sub, token, None).await;
    if status != OrderStatus::Ready {
        bail!("Let’s Encrypt didn’t accept the name ({status:?}). Check that {domain} exists on your DuckDNS account.");
    }
    let key = order.finalize().await.context("finishing the certificate request")?;
    let chain = order.poll_certificate(&RetryPolicy::default()).await.context("collecting the certificate")?;
    Ok((chain, key))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domains() {
        assert!(valid_domain("vela-ss.duckdns.org"));
        assert!(valid_domain("a.duckdns.org"));
        for bad in ["duckdns.org", ".duckdns.org", "vela.ss.duckdns.org", "VELA.duckdns.org", "-a.duckdns.org", "a-.duckdns.org", "a_b.duckdns.org", "vela-ss.example.com", "vela-ss.duckdns.org.evil.com", ""] {
            assert!(!valid_domain(bad), "{bad}");
        }
    }

    #[test]
    fn tokens() {
        assert!(valid_token("12345678-aaaa-bbbb-cccc-1234567890ab"));
        assert!(!valid_token("short"));
        assert!(!valid_token("12345678-aaaa-bbbb-cccc-1234567890ab&domains=other"));
    }

    #[test]
    fn private_addresses() {
        for ip in ["127.0.0.1", "192.168.1.50", "10.0.0.4", "172.16.3.3", "172.31.255.1", "169.254.1.1", "::1", "fd12::1", "fe80::1", "::ffff:192.168.1.5"] {
            assert!(is_private(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["81.78.156.43", "8.8.8.8", "172.32.0.1", "2a00:1450::1", "::ffff:8.8.8.8"] {
            assert!(!is_private(ip.parse().unwrap()), "{ip}");
        }
    }
}
