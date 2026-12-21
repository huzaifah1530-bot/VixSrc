use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::sync::Arc;
use vela_tunnel::config::Store;
use vela_tunnel::server::{self, AppState, PORT};

const HELP: &str = "Vela Tunnel

  vela-tunnel serve                 run the tunnel (port 8000) without a window; the same as no command
  vela-tunnel-app                   the window: runs the tunnel and manages passwords
  vela-tunnel pw list               show the passwords
  vela-tunnel pw add <nickname> [--cap <Mbps>] [--downloads] [--password <text>]
  vela-tunnel pw cap <nickname> <Mbps|none>
  vela-tunnel pw enable|disable <nickname>
  vela-tunnel pw downloads <nickname> <on|off>
  vela-tunnel pw devices <nickname> <number|none>   how many different devices may use it
  vela-tunnel pw rename <nickname> <new nickname>
  vela-tunnel pw reset <nickname>   make a new password for it
  vela-tunnel pw remove <nickname>
  vela-tunnel key set               save the Real-Debrid API key (it is asked for, not typed here)
  vela-tunnel key clear
  vela-tunnel admin password        set the password for the admin page (/admin on port 8000)
  vela-tunnel https set <name.duckdns.org> [--test]   get a free certificate (asks for your DuckDNS token)
  vela-tunnel https status
  vela-tunnel https remove

The pw and key commands talk to a tunnel that is already running on this PC.";

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] | ["run" | "serve"] => run().await,
        ["help" | "--help" | "-h"] => {
            println!("{HELP}");
            Ok(())
        }
        ["pw", rest @ ..] => passwords(rest).await,
        ["key", "set"] => key_set().await,
        ["admin", "password"] => admin_password().await,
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

async fn run() -> Result<()> {
    let dir = Store::default_dir();
    let store = Store::open(dir.clone())?;
    let state: Arc<AppState> = AppState::new(store, vela_tunnel::upstream::from_environment())?;
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", PORT)).await
        .with_context(|| format!("Port {PORT} is already in use. Is the tunnel already running?"))?;
    println!("Vela Tunnel is listening on port {PORT}. Settings are in {}.", dir.display());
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
    let mut req = client.request(method.parse()?, format!("http://127.0.0.1:{PORT}{path}")).header("x-vela-admin", "1");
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