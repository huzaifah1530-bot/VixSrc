use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::sync::Arc;
use vela_tunnel::config::Store;
use vela_tunnel::server::{self, AppState, PORT};
use vela_tunnel::update::{self, UpdateSettings};
use vela_tunnel::upstream::Upstream;

const HELP: &str = "Vela Tunnel

  vela-tunnel serve                 run the tunnel (port 8000); the same as no command
  vela-tunnel pw list               show the passwords
  vela-tunnel pw add <nickname> [--cap <Mbps>] [--downloads] [--password <text>]
  vela-tunnel pw cap <nickname> <Mbps|none>   highest file bitrate this password is offered (doesn’t slow it)
  vela-tunnel limit <Mbps|none>     the whole tunnel’s bandwidth, every password together (500 to start)
  vela-tunnel pw enable|disable <nickname>
  vela-tunnel pw downloads <nickname> <on|off>
  vela-tunnel pw devices <nickname> <number|none>   how many different devices may use it
  vela-tunnel pw rename <nickname> <new nickname>
  vela-tunnel pw reset <nickname>   make a new password for it
  vela-tunnel pw remove <nickname>
  vela-tunnel key set               save the Real-Debrid API key (it is asked for, not typed here)
  vela-tunnel key clear
  vela-tunnel version
  vela-tunnel sign <program.exe>    (on the PC it is built on) make a .velaupdate file the admin page can install
  vela-tunnel keygen                (once, on that PC) make the key that signs updates
  vela-tunnel admin password        set the password for the admin page (/admin on port 8000)
  vela-tunnel https set <name.duckdns.org> [--test]   get a free certificate (asks for your DuckDNS token)
  vela-tunnel https status
  vela-tunnel https remove

The pw, key, admin and https commands talk to a tunnel that is already running on this PC (start it with serve in another window).
The admin page is at /admin on port 8000.";

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] | ["run" | "serve"] => run(false).await,
        // How an updated copy starts: the old one is still shutting down, so it waits for the port.
        ["serve", "--after-update"] => run(true).await,
        ["version"] => {
            println!("vela-tunnel {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        ["selftest"] => selftest().await,
        ["keygen"] => keygen(false),
        ["keygen", "--force"] => keygen(true),
        ["sign", path] => sign_file(path),
        ["help" | "--help" | "-h"] => {
            println!("{HELP}");
            Ok(())
        }
        ["pw", rest @ ..] => passwords(rest).await,
        ["key", "set"] => key_set().await,
        ["admin", "password"] => admin_password().await,
        ["limit", value] => {
            let limit = if *value == "none" { Value::Null } else { json!(value.parse::<f64>().context("Give a number of Mbps, or none.")?) };
            call("PUT", "/admin/limit", Some(json!({ "mbps": limit }))).await?;
            println!("The tunnel’s limit is now {}.", if *value == "none" { "off".to_string() } else { format!("{value} Mbps") });
            Ok(())
        }
        ["https", "set", name] => https_set(name, false).await,
        ["https", "set", name, "--test"] => https_set(name, true).await,
        ["https", "status"] => https_status().await,
        ["https", "remove"] => {
            call("DELETE", "/admin/https", None).await?;
            println!("HTTPS is off and the certificate and DuckDNS token were forgotten.");
            Ok(())
        }
        ["key", "clear"] => {
            call("DELETE", "/admin/realdebrid", None).await?;
            println!("The Real-Debrid key was removed.");
            Ok(())
        }
        // A token typed after the command would stay in the shell history and isn't what the command wants.
        ["key", "set", ..] | ["https", "set", _, _, ..] => bail!("Don't type the token after the command. Run just `vela-tunnel key set` (or `vela-tunnel https set <name.duckdns.org>`), press Enter, and paste the token when it asks."),
        _ => bail!("{HELP}"),
    }
}

async fn run(wait_for_port: bool) -> Result<()> {
    update::clean_up(&UpdateSettings::real());
    let dir = Store::default_dir();
    let store = Store::open(dir.clone())?;
    let state: Arc<AppState> = AppState::new(store, vela_tunnel::upstream::from_environment())?;
    let listener = bind(wait_for_port).await?;
    println!("Vela Tunnel is listening on port {}. Settings are in {}.", port(), dir.display());
    if state.store.rd_key().is_none() {
        println!("No Real-Debrid key yet: run `vela-tunnel key set`.");
    }
    if state.store.list().is_empty() {
        println!("No passwords yet: run `vela-tunnel pw add <nickname>`.");
    }
    tokio::select! {
        result = server::serve(listener, state) => result.context("the server stopped")?,
        _ = tokio::signal::ctrl_c() => println!("Stopping."),
    }
    Ok(())
}

/// One call to the tunnel that's running on this PC.
async fn call(method: &str, path: &str, body: Option<Value>) -> Result<Value> {
    let client = reqwest::Client::new();
    let mut req = client.request(method.parse()?, format!("http://127.0.0.1:{}{path}", port())).header("x-vela-admin", "1");
    if let Some(body) = body {
        req = req.json(&body);
    }
    let res = req.send().await.map_err(|_| anyhow::anyhow!("The tunnel isn’t running on this PC. Start it with `vela-tunnel` first."))?;
    let status = res.status();
    let json: Value = res.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        bail!("{}", json["error"]["message"].as_str().unwrap_or("The tunnel refused that."));
    }
    Ok(json)
}

fn cap_text(cap: &Value) -> String {
    cap.as_f64().map_or("unlimited".to_string(), |c| format!("{c} Mbps"))
}

/// The id of the password with this nickname (any capitalisation).
async fn id_of(nickname: &str) -> Result<String> {
    let state = call("GET", "/admin/state", None).await?;
    state["passwords"].as_array().into_iter().flatten()
        .find(|p| p["nickname"].as_str().is_some_and(|n| n.eq_ignore_ascii_case(nickname)))
        .and_then(|p| p["id"].as_str().map(str::to_string))
        .with_context(|| format!("There is no password called {nickname}."))
}

async fn passwords(args: &[&str]) -> Result<()> {
    match args {
        ["list"] => {
            let state = call("GET", "/admin/state", None).await?;
            let list = state["passwords"].as_array().cloned().unwrap_or_default();
            if list.is_empty() {
                println!("No passwords yet.");
            }
            for p in list {
                println!(
                    "{:<20} {:<10} {}{}  streams now: {}",
                    p["nickname"].as_str().unwrap_or(""),
                    cap_text(&p["capMbps"]),
                    if p["enabled"] == true { "on " } else { "OFF" },
                    if p["allowDownloads"] == true { "  downloads" } else { "" },
                    p["activeStreams"]
                );
            }
            Ok(())
        }
        ["add", nickname, rest @ ..] => {
            let mut body = json!({ "nickname": nickname, "allowDownloads": false });
            let mut it = rest.iter();
            while let Some(flag) = it.next() {
                match *flag {
                    "--cap" => body["capMbps"] = json!(it.next().context("--cap needs a number")?.parse::<f64>().context("--cap needs a number")?),
                    "--downloads" => body["allowDownloads"] = json!(true),
                    "--password" => body["password"] = json!(it.next().context("--password needs a value")?),
                    other => bail!("Unknown option {other}."),
                }
            }
            let made = call("POST", "/admin/passwords", Some(body)).await?;
            println!("Password for {nickname}: {}", made["password"].as_str().unwrap_or(""));
            println!("It is only shown now. Cap: {}.", cap_text(&made["entry"]["capMbps"]));
            Ok(())
        }
        ["cap", nickname, value] => {
            let cap = if *value == "none" { Value::Null } else { json!(value.parse::<f64>().context("Give a number of Mbps, or none.")?) };
            let id = id_of(nickname).await?;
            let e = call("PATCH", &format!("/admin/passwords/{id}"), Some(json!({ "capMbps": cap }))).await?;
            println!("{nickname} is now {}.", cap_text(&e["capMbps"]));
            Ok(())
        }
        [action @ ("enable" | "disable"), nickname] => {
            let id = id_of(nickname).await?;
            call("PATCH", &format!("/admin/passwords/{id}"), Some(json!({ "enabled": *action == "enable" }))).await?;
            println!("{nickname} is {}.", if *action == "enable" { "on" } else { "off" });
            Ok(())
        }
        ["downloads", nickname, value @ ("on" | "off")] => {
            let id = id_of(nickname).await?;
            call("PATCH", &format!("/admin/passwords/{id}"), Some(json!({ "allowDownloads": *value == "on" }))).await?;
            println!("Downloads for {nickname}: {value}.");
            Ok(())
        }
        ["devices", nickname, value] => {
            let limit = if *value == "none" { Value::Null } else { json!(value.parse::<u32>().context("Give a number of devices, or none.")?) };
            let id = id_of(nickname).await?;
            call("PATCH", &format!("/admin/passwords/{id}"), Some(json!({ "maxDevices": limit }))).await?;
            println!("Devices for {nickname}: {}.", if *value == "none" { "no limit".to_string() } else { value.to_string() });
            Ok(())
        }
        ["rename", nickname, new] => {
            let id = id_of(nickname).await?;
            call("PATCH", &format!("/admin/passwords/{id}"), Some(json!({ "nickname": new }))).await?;
            println!("{nickname} is now called {new}.");
            Ok(())
        }
        ["reset", nickname] => {
            let id = id_of(nickname).await?;
            let r = call("POST", &format!("/admin/passwords/{id}/reset"), None).await?;
            println!("New password for {nickname}: {}", r["password"].as_str().unwrap_or(""));
            println!("The old one no longer works.");
            Ok(())
        }
        ["remove", nickname] => {
            let id = id_of(nickname).await?;
            call("DELETE", &format!("/admin/passwords/{id}"), None).await?;
            println!("{nickname} was removed.");
            Ok(())
        }
        _ => bail!("{HELP}"),
    }
}

async fn key_set() -> Result<()> {
    println!("Paste your Real-Debrid API token (from real-debrid.com/apitoken), then press Enter:");
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    let account = call("PUT", "/admin/realdebrid", Some(json!({ "key": line.trim() }))).await?;
    println!("Saved. Account: {}.", account["username"].as_str().unwrap_or("unknown"));
    Ok(())
}

async fn https_set(name: &str, staging: bool) -> Result<()> {
    println!("Paste your DuckDNS token (the long code at the top of duckdns.org when signed in), then press Enter:");
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    call("PUT", "/admin/https", Some(json!({ "domain": name, "token": line.trim(), "staging": staging }))).await?;
    println!("Asking Let's Encrypt for a certificate for {name}. This takes about a minute.");
    if staging {
        println!("(This is the practice server: its certificate is not trusted by anything.)");
    }
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
        let state = call("GET", "/admin/state", None).await?;
        match state["https"]["state"].as_str() {
            Some("ready") => {
                println!("Done. https://{name}:8000 now works.");
                return Ok(());
            }
            Some("failed") => bail!("{}", state["https"]["error"].as_str().unwrap_or("The certificate request failed.")),
            _ => {}
        }
    }
    println!("Still working. Check `vela-tunnel https status` in a minute.");
    Ok(())
}

async fn https_status() -> Result<()> {
    let state = call("GET", "/admin/state", None).await?;
    let https = &state["https"];
    match https["state"].as_str() {
        Some("ready") => {
            let days = https["expires"].as_u64().map(|e| e.saturating_sub(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)) / 86400);
            println!("HTTPS is on for {}{}.", https["domain"].as_str().unwrap_or("?"), days.map(|d| format!(", the certificate is good for {d} more days")).unwrap_or_default());
            if https["testCertificate"] == true {
                println!("This is a practice certificate: nothing trusts it. Run `https set` again without --test.");
            }
        }
        Some("issuing") => println!("Getting a certificate for {}...", https["domain"].as_str().unwrap_or("?")),
        Some("failed") => println!("HTTPS failed: {}", https["error"].as_str().unwrap_or("unknown")),
        _ => println!("HTTPS is off. Turn it on with: vela-tunnel https set <name.duckdns.org>"),
    }
    Ok(())
}

async fn admin_password() -> Result<()> {
    println!("Choose a password for the admin page (10 or more characters), then press Enter:");
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    call("PUT", "/admin/password", Some(json!({ "password": line.trim() }))).await?;
    println!("Saved. Open http://<this PC's address>:8000/admin from another device on the home network and sign in with it.");
    Ok(())
}

/// Takes port 8000. After an update the old program is still letting go of it, so wait for it (up to 30 seconds).
async fn bind(wait: bool) -> Result<tokio::net::TcpListener> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let mut told = false;
    loop {
        match tokio::net::TcpListener::bind(("0.0.0.0", port())).await {
            Ok(listener) => return Ok(listener),
            Err(_) if wait && std::time::Instant::now() < deadline => {
                if !told {
                    println!("Waiting for the old tunnel to let go of port {}...", port());
                    told = true;
                }
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            }
            Err(e) => return Err(e).with_context(|| format!("Port {} is already in use. Is the tunnel already running?", port())),
        }
    }
}

/// Checks that this program can run its server: used on a new version before it replaces the running one. It
/// starts a copy on a spare port with scratch settings, and asks it for its address and the admin page.
async fn selftest() -> Result<()> {
    let dir = std::env::temp_dir().join(format!("vela-selftest-run-{}", std::process::id()));
    let result = async {
        let state = AppState::new(Store::open(dir.clone())?, Upstream::new())?;
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        tokio::spawn(server::serve(listener, state));
        let client = reqwest::Client::new();
        let root: Value = client.get(format!("http://127.0.0.1:{port}/")).send().await?.json().await?;
        anyhow::ensure!(root["app"] == "vela-tunnel", "the server answered with something else");
        let page = client.get(format!("http://127.0.0.1:{port}/admin")).send().await?.text().await?;
        anyhow::ensure!(page.contains("Vela Tunnel"), "the admin page didn't load");
        Ok::<(), anyhow::Error>(())
    }.await;
    std::fs::remove_dir_all(&dir).ok();
    result?;
    println!("selftest ok");
    Ok(())
}

/// Makes the key that signs updates. The private key is kept on this PC, encrypted for this Windows user, and the
/// public key is printed to be built into the program (src/update.rs).
fn keygen(force: bool) -> Result<()> {
    let path = update::signing_key_path();
    if path.exists() && !force {
        bail!("There is already a signing key at {}. `keygen --force` replaces it, and then every tunnel must be updated by hand once.", path.display());
    }
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|e| anyhow::anyhow!("no source of randomness: {e}"))?;
    let key = ed25519_dalek::SigningKey::from_bytes(&seed);
    std::fs::create_dir_all(path.parent().context("no folder")?)?;
    vela_tunnel::secure::write_private(&path, &vela_tunnel::secure::protect(&seed)?)?;
    println!("Signing key saved to {}. It is encrypted for this Windows user on this PC, so it can’t be copied elsewhere: if it is ever lost, copy a new program to the laptop by hand once, with a new key built in.", path.display());
    println!("Put this public key in PUBLIC_KEY in src/update.rs:");
    let bytes = key.verifying_key().to_bytes();
    println!("[{}]", bytes.iter().map(|b| b.to_string()).collect::<Vec<_>>().join(", "));
    Ok(())
}

/// Makes `vela-tunnel-<version>.velaupdate` next to a program: the program, signed.
fn sign_file(path: &str) -> Result<()> {
    let key_path = update::signing_key_path();
    let sealed = std::fs::read(&key_path).with_context(|| format!("No signing key at {}. Run `vela-tunnel keygen` first.", key_path.display()))?;
    let seed: [u8; 32] = vela_tunnel::secure::unprotect(&sealed)?.try_into().map_err(|_| anyhow::anyhow!("the signing key file is damaged"))?;
    let key = ed25519_dalek::SigningKey::from_bytes(&seed);
    let exe = std::fs::read(path).with_context(|| format!("reading {path}"))?;
    let output = std::process::Command::new(path).arg("version").output().context("running the program to read its version")?;
    let text = String::from_utf8_lossy(&output.stdout);
    let version = update::parse_version(&text).context("that program didn't say its version: is it a Vela Tunnel build?")?;
    let out = std::path::Path::new(path).with_file_name(format!("vela-tunnel-{}.{}.{}.velaupdate", version.0, version.1, version.2));
    std::fs::write(&out, update::sign(&exe, &key))?;
    println!("Signed version {}.{}.{}: {}", version.0, version.1, version.2, out.display());
    println!("Upload it in the admin page: Settings > Software update.");
    Ok(())
}

/// Port 8000. A debug build (tests only) can be moved elsewhere with VELA_TUNNEL_TEST_PORT, so tests never touch
/// a real tunnel running on the same PC. A release build always uses 8000.
fn port() -> u16 {
    #[cfg(debug_assertions)]
    if let Some(p) = std::env::var("VELA_TUNNEL_TEST_PORT").ok().and_then(|v| v.parse().ok()) {
        return p;
    }
    PORT
}