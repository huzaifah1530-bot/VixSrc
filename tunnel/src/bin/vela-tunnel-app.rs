//! The Vela Tunnel window: it runs the tunnel (port 8000) and is where passwords, nicknames, caps and the
//! Real-Debrid key are managed, with the speed of every password that is streaming right now.
//! Closing the window stops the tunnel. `vela-tunnel serve` is the same tunnel without a window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use eframe::egui::{self, Color32, RichText};
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use vela_tunnel::config::{PasswordEntry, Store};
use vela_tunnel::server::{self, AppState, PORT};

const GOOD: Color32 = Color32::from_rgb(90, 200, 120);
const BAD: Color32 = Color32::from_rgb(235, 90, 80);
const MUTED: Color32 = Color32::from_gray(150);

enum Listening {
    Starting,
    Yes,
    No(String),
}

/// A result that a background task fills in and the window picks up on its next frame.
type Slot<T> = Arc<Mutex<Option<T>>>;

struct TunnelApp {
    state: Arc<AppState>,
    rt: Arc<tokio::runtime::Runtime>,
    listening: Arc<Mutex<Listening>>,

    // Real-Debrid key
    key_text: String,
    editing_key: bool,
    checking_key: bool,
    key_result: Slot<Result<String, String>>,
    account: Slot<String>,
    /// The account is being looked up (so it isn't asked for again every frame).
    looking_up: bool,

    // New password
    new_nickname: String,
    new_capped: bool,
    new_cap: f64,
    new_downloads: bool,
    /// A password just made: shown once, never stored in a readable form.
    reveal: Option<(String, String)>,

    // The list
    names: HashMap<String, String>,
    confirm_delete: Option<String>,
    last_bytes: HashMap<String, (u64, Instant)>,
    speeds: HashMap<String, f64>,
    message: Option<(String, bool)>,
}

impl TunnelApp {
    fn new(state: Arc<AppState>, rt: Arc<tokio::runtime::Runtime>, listening: Arc<Mutex<Listening>>) -> Self {
        let app = TunnelApp {
            state, rt, listening,
            key_text: String::new(), editing_key: false, checking_key: false,
            key_result: Slot::default(), account: Slot::default(), looking_up: false,
            new_nickname: String::new(), new_capped: true, new_cap: 10.0, new_downloads: false, reveal: None,
            names: HashMap::new(), confirm_delete: None, last_bytes: HashMap::new(), speeds: HashMap::new(), message: None,
        };
        app
    }

    fn say(&mut self, text: impl Into<String>, error: bool) {
        self.message = Some((text.into(), error));
    }

    /// Who the saved key belongs to, for the line under "Real-Debrid".
    fn look_up_account(&mut self) {
        let Some(key) = self.state.store.rd_key() else { return };
        self.looking_up = true;
        let (state, slot) = (self.state.clone(), self.account.clone());
        self.rt.spawn(async move {
            let line = match state.up.rd_user(&key).await {
                Ok(u) => format!("{} ({})", u.username.unwrap_or_else(|| "unknown".into()), if u.kind.as_deref() == Some("premium") { "premium" } else { "no premium time" }),
                Err(e) => e.message,
            };
            *slot.lock().unwrap() = Some(line);
        });
    }

    fn save_key(&mut self) {
        let key = self.key_text.trim().to_string();
        if key.len() < 20 || key.len() > 100 || !key.bytes().all(|b| b.is_ascii_alphanumeric()) {
            self.say("That doesn’t look like a Real-Debrid API token.", true);
            return;
        }
        self.checking_key = true;
        let (state, slot) = (self.state.clone(), self.key_result.clone());
        self.rt.spawn(async move {
            let result = match state.up.rd_user(&key).await {
                Ok(u) => state.store.set_rd_key(&key)
                    .map(|_| format!("{} ({})", u.username.unwrap_or_else(|| "unknown".into()), if u.kind.as_deref() == Some("premium") { "premium" } else { "no premium time" }))
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e.message),
            };
            *slot.lock().unwrap() = Some(result);
        });
    }

    /// Picks up what background tasks found.
    fn collect(&mut self) {
        let result = self.key_result.lock().unwrap().take();
        if let Some(result) = result {
            self.checking_key = false;
            match result {
                Ok(account) => {
                    *self.account.lock().unwrap() = Some(account);
                    self.looking_up = true;
                    self.key_text.clear();
                    self.editing_key = false;
                    self.say("Real-Debrid key saved.", false);
                }
                Err(e) => self.say(e, true),
            }
        }
    }

    /// Megabits a second each password is sending, from how its byte count moved since the last look.
    fn refresh_speeds(&mut self, entries: &[PasswordEntry]) {
        let now = Instant::now();
        for e in entries {
            let bytes = self.state.stat(&e.id).bytes.load(Ordering::Relaxed);
            match self.last_bytes.get(&e.id) {
                Some((before, at)) if now.duration_since(*at) >= Duration::from_secs(1) => {
                    let secs = now.duration_since(*at).as_secs_f64();
                    self.speeds.insert(e.id.clone(), bytes.saturating_sub(*before) as f64 * 8.0 / 1e6 / secs);
                    self.last_bytes.insert(e.id.clone(), (bytes, now));
                }
                None => {
                    self.last_bytes.insert(e.id.clone(), (bytes, now));
                }
                _ => {}
            }
        }
    }

    fn change(&mut self, id: &str, what: impl FnOnce(&mut PasswordEntry) -> anyhow::Result<()>) {
        match self.state.store.update(id, what) {
            Ok(entry) => self.state.apply_cap(&entry),
            Err(e) => self.say(e.to_string(), true),
        }
    }

    fn header(&mut self, ui: &mut egui::Ui) {
        let (text, colour) = match &*self.listening.lock().unwrap() {
            Listening::Starting => ("Starting…".to_string(), MUTED),
            Listening::Yes => (format!("Running on port {PORT}"), GOOD),
            Listening::No(why) => (why.clone(), BAD),
        };
        ui.horizontal(|ui| {
            ui.heading("Vela Tunnel");
            ui.label(RichText::new(text).color(colour));
        });
        ui.label(RichText::new(format!("Forward port {PORT} on your router to this PC. In Vela, enter this PC’s address and one of the passwords below.")).color(MUTED));
    }

    fn real_debrid(&mut self, ui: &mut egui::Ui) {
        ui.add_space(10.0);
        ui.strong("Real-Debrid");
        let saved = self.state.store.rd_key().is_some();
        // A key saved from the command line while the window is open is picked up here.
        if saved && !self.looking_up && self.account.lock().unwrap().is_none() {
            self.look_up_account();
        }
        if saved && !self.editing_key {
            ui.horizontal(|ui| {
                let account = self.account.lock().unwrap().clone();
                ui.label(RichText::new(format!("Key saved. Account: {}", account.as_deref().unwrap_or("checking…"))).color(GOOD));
                if ui.button("Replace").clicked() {
                    self.editing_key = true;
                }
                if ui.button("Remove").clicked() {
                    match self.state.store.clear_rd_key() {
                        Ok(()) => {
                            *self.account.lock().unwrap() = None;
                            self.looking_up = false;
                            self.say("Real-Debrid key removed. Nobody can stream until a new one is saved.", false);
                        }
                        Err(e) => self.say(e.to_string(), true),
                    }
                }
            });
        } else {
            ui.horizontal(|ui| {
                ui.add(egui::TextEdit::singleline(&mut self.key_text).password(true).hint_text("Real-Debrid API token (real-debrid.com/apitoken)").desired_width(340.0));
                if ui.add_enabled(!self.checking_key && !self.key_text.trim().is_empty(), egui::Button::new(if self.checking_key { "Checking…" } else { "Save key" })).clicked() {
                    self.save_key();
                }
                if saved && ui.button("Cancel").clicked() {
                    self.editing_key = false;
                    self.key_text.clear();
                }
            });
            ui.label(RichText::new("The key stays on this PC, encrypted for your Windows account. Vela never gets it.").color(MUTED));
        }
    }

    fn add_form(&mut self, ui: &mut egui::Ui) {
        ui.add_space(10.0);
        ui.strong("Add a password");
        ui.horizontal(|ui| {
            ui.add(egui::TextEdit::singleline(&mut self.new_nickname).hint_text("Nickname (who it’s for)").desired_width(170.0));
            ui.checkbox(&mut self.new_capped, "Limit to");
            ui.add_enabled(self.new_capped, egui::DragValue::new(&mut self.new_cap).range(0.5..=10_000.0).speed(0.25).suffix(" Mbps"));
            ui.checkbox(&mut self.new_downloads, "Can download");
            if ui.add_enabled(!self.new_nickname.trim().is_empty(), egui::Button::new("Add")).clicked() {
                let cap = self.new_capped.then_some(self.new_cap);
                match self.state.store.add(&self.new_nickname, None, cap, self.new_downloads) {
                    Ok((entry, password)) => {
                        self.reveal = Some((entry.nickname, password));
                        self.new_nickname.clear();
                        self.message = None;
                    }
                    Err(e) => self.say(e.to_string(), true),
                }
            }
        });
    }

    fn reveal_box(&mut self, ui: &mut egui::Ui) {
        let Some((nickname, password)) = self.reveal.clone() else { return };
        ui.add_space(8.0);
        egui::Frame::group(ui.style()).show(ui, |ui| {
            ui.label(format!("Password for {nickname} (shown only now, so copy it before closing this):"));
            ui.horizontal(|ui| {
                ui.label(RichText::new(&password).monospace().size(20.0).color(GOOD));
                if ui.button("Copy").clicked() {
                    ui.ctx().copy_text(password.clone());
                }
                if ui.button("Done").clicked() {
                    self.reveal = None;
                }
            });
        });
    }

    fn list(&mut self, ui: &mut egui::Ui) {
        let entries = self.state.store.list();
        self.refresh_speeds(&entries);
        ui.add_space(10.0);
        ui.strong("Passwords");
        if entries.is_empty() {
            ui.label(RichText::new("None yet. Add one above.").color(MUTED));
            return;
        }
        egui::ScrollArea::vertical().auto_shrink([false, true]).show(ui, |ui| {
            egui::Grid::new("passwords").num_columns(7).spacing([14.0, 8.0]).striped(true).show(ui, |ui| {
                for title in ["Nickname", "Limit", "", "Downloads", "On", "Streaming now", ""] {
                    ui.label(RichText::new(title).color(MUTED));
                }
                ui.end_row();
                for e in &entries {
                    self.row(ui, e);
                    ui.end_row();
                }
            });
        });
    }

    fn row(&mut self, ui: &mut egui::Ui, e: &PasswordEntry) {
        // Nickname: edited in place, saved when the box loses focus.
        let name = self.names.entry(e.id.clone()).or_insert_with(|| e.nickname.clone());
        let response = ui.add_sized([170.0, 22.0], egui::TextEdit::singleline(name));
        if response.lost_focus() {
            let wanted = name.trim().to_string();
            self.names.remove(&e.id);
            if wanted != e.nickname {
                self.change(&e.id, |p| { p.nickname = wanted; Ok(()) });
            }
        }

        // Cap: a switch and a number of megabits.
        let mut capped = e.cap_mbps.is_some();
        let mut cap = e.cap_mbps.unwrap_or(10.0);
        let switched = ui.checkbox(&mut capped, "").changed();
        let number = ui.add_enabled(capped, egui::DragValue::new(&mut cap).range(0.5..=10_000.0).speed(0.25).suffix(" Mbps"));
        if switched || number.drag_stopped() || number.lost_focus() {
            self.change(&e.id, |p| { p.cap_mbps = capped.then_some(cap); Ok(()) });
        }

        let mut downloads = e.allow_downloads;
        if ui.checkbox(&mut downloads, "").changed() {
            self.change(&e.id, |p| { p.allow_downloads = downloads; Ok(()) });
        }
        let mut enabled = e.enabled;
        if ui.checkbox(&mut enabled, "").changed() {
            self.change(&e.id, |p| { p.enabled = enabled; Ok(()) });
        }

        let stat = self.state.stat(&e.id);
        let active = stat.active.load(Ordering::Relaxed);
        let speed = self.speeds.get(&e.id).copied().unwrap_or(0.0);
        let sent = stat.bytes.load(Ordering::Relaxed) as f64 / 1e9;
        if active > 0 {
            ui.label(RichText::new(format!("{active} stream{}  {speed:.1} Mbps", if active == 1 { "" } else { "s" })).color(GOOD));
        } else {
            ui.label(RichText::new(if sent > 0.0 { format!("idle  ({sent:.2} GB so far)") } else { "idle".into() }).color(MUTED));
        }

        ui.horizontal(|ui| {
            if self.confirm_delete.as_deref() == Some(&e.id) {
                if ui.button(RichText::new("Delete it").color(BAD)).clicked() {
                    match self.state.store.remove(&e.id) {
                        Ok(()) => self.say(format!("{} was deleted.", e.nickname), false),
                        Err(err) => self.say(err.to_string(), true),
                    }
                    self.confirm_delete = None;
                }
                if ui.button("Keep").clicked() {
                    self.confirm_delete = None;
                }
            } else {
                if ui.button("New password").on_hover_text("Makes a new password for this person. The old one stops working.").clicked() {
                    match self.state.store.reset_password(&e.id) {
                        Ok(password) => self.reveal = Some((e.nickname.clone(), password)),
                        Err(err) => self.say(err.to_string(), true),
                    }
                }
                if ui.button("Delete").clicked() {
                    self.confirm_delete = Some(e.id.clone());
                }
            }
        });
    }
}

impl eframe::App for TunnelApp {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        self.collect();
        // Speeds and "streaming now" move on their own.
        ui.ctx().request_repaint_after(Duration::from_millis(500));
        egui::CentralPanel::default().show(ui, |ui| {
            self.header(ui);
            self.real_debrid(ui);
            self.add_form(ui);
            self.reveal_box(ui);
            if let Some((text, error)) = self.message.clone() {
                ui.add_space(6.0);
                ui.horizontal(|ui| {
                    ui.label(RichText::new(text).color(if error { BAD } else { GOOD }));
                    if ui.small_button("x").clicked() {
                        self.message = None;
                    }
                });
            }
            self.list(ui);
        });
    }
}

fn main() -> eframe::Result {
    let dir = Store::default_dir();
    let store = match Store::open(dir.clone()) {
        Ok(store) => store,
        Err(e) => {
            // No console in the release build: the window is the only place to say it.
            return eframe::run_native("Vela Tunnel", eframe::NativeOptions::default(), Box::new(move |_| Ok(Box::new(Broken(format!("Couldn’t open the settings in {}: {e}", dir.display()))))));
        }
    };
    let rt = Arc::new(tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("async runtime"));
    let state = AppState::new(store, vela_tunnel::upstream::from_environment());
    let listening = Arc::new(Mutex::new(Listening::Starting));
    {
        let (state, listening) = (state.clone(), listening.clone());
        rt.spawn(async move {
            match tokio::net::TcpListener::bind(("0.0.0.0", PORT)).await {
                Ok(listener) => {
                    *listening.lock().unwrap() = Listening::Yes;
                    if let Err(e) = server::serve(listener, state).await {
                        *listening.lock().unwrap() = Listening::No(format!("The server stopped: {e}"));
                    }
                }
                Err(e) => *listening.lock().unwrap() = Listening::No(format!("Port {PORT} is in use or blocked ({e}). Is the tunnel already running?")),
            }
        });
    }
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default().with_title("Vela Tunnel").with_inner_size([860.0, 600.0]).with_min_inner_size([700.0, 420.0]),
        ..Default::default()
    };
    eframe::run_native("Vela Tunnel", options, Box::new(move |cc| {
        cc.egui_ctx.set_visuals(egui::Visuals::dark());
        Ok(Box::new(TunnelApp::new(state, rt, listening)))
    }))
}

/// Shown when the settings can't be opened.
struct Broken(String);
impl eframe::App for Broken {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default().show(ui, |ui| {
            ui.heading("Vela Tunnel can’t start");
            ui.label(RichText::new(&self.0).color(BAD));
        });
    }
}
