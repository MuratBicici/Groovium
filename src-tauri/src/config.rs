//! The shared `config.json` in the app data directory.
//!
//! Every provider that needs per-installation configuration writes into this one
//! file. That is why it lives here rather than inside a provider module: a
//! module that serialized only its own field would wipe every other field on
//! save, because serde writes the whole document. `update` reads, mutates and
//! writes back, so the clobbering cannot happen by construction.
//!
//! Nothing here is a credential in the sense the keyring holds one. Spotify's
//! Client ID is public under PKCE. It lives here because each installation
//! registers its own, and because the repository must never contain one. The
//! ListenBrainz token, which can act as its owner, is in the keyring instead.

use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const CONFIG_FILE: &str = "config.json";

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default)]
    pub spotify_client_id: Option<String>,
    /// The scopes Spotify last reported granting, space separated.
    ///
    /// Not a credential — it is a list of permissions, readable by anyone who
    /// opens this file, and useless without the token in the keyring. It lives
    /// beside the Client ID because it belongs to that registration.
    #[serde(default)]
    pub spotify_scopes: Option<String>,
    #[serde(default)]
    pub settings: Settings,
}

/// What the person using this app chose, as opposed to what a provider needs.
///
/// Nested rather than flat so the file stays readable by eye, and so the
/// distinction between "configuration this installation was given" and
/// "preferences someone set" survives in the document itself.
///
/// Every field is optional in the sense that a missing one takes the default:
/// a config written before any of this existed still reads, and a settings file
/// from a newer build still loads on an older one.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Palette id, matching the `data-theme` values in `styles.css`. `None` is
    /// the default palette, which sets no attribute at all.
    #[serde(default)]
    pub theme: Option<String>,
    /// BCP 47-ish language tag. `None` means "follow the operating system",
    /// which is only consulted on a first run.
    #[serde(default)]
    pub language: Option<String>,
    /// Set independently of the OS `prefers-reduced-motion` setting; either one
    /// being on is enough to stop the animation.
    #[serde(default)]
    pub reduce_motion: bool,
    #[serde(default)]
    pub always_on_top: bool,
    /// Collapsed to the controls. The window plugin saves position only, so
    /// without this the window would come back full height on every launch.
    #[serde(default)]
    pub compact: bool,
    /// The Spotify drawer beside the player. Saved for the same reason
    /// `compact` is: the window plugin restores position but not size.
    #[serde(default)]
    pub drawer_open: bool,
    /// Which side of the player the drawer comes out of: `"left"` or `"right"`.
    ///
    /// A string rather than a flag, because this file is meant to be readable
    /// by the person whose file it is, and `"drawerSide": "left"` says what it
    /// means where `"drawerOnLeft": true` needs the reader to know which way
    /// round the default was. Anything unrecognised reads as the default on the
    /// way in, so a typo loses the preference rather than the window.
    #[serde(default = "right_side")]
    pub drawer_side: String,
    /// The two colours a hand-rolled palette is built from, as `#rrggbb`.
    /// Only meaningful while `theme` is `custom`, but kept either way so
    /// switching to a preset and back does not lose the choice.
    #[serde(default)]
    pub custom_primary: Option<String>,
    #[serde(default)]
    pub custom_secondary: Option<String>,
    /// Raise every contrast target by a grade, on any palette. Strengthens
    /// text and nothing else.
    #[serde(default)]
    pub boost_contrast: bool,
    /// A hairline in the accent colour around the window, replacing the black
    /// ring that separates it from the desktop.
    #[serde(default)]
    pub window_border: bool,
    /// Bars behind the deck, moving to what this app is playing.
    ///
    /// On unless turned off, including in a config written before the field
    /// existed. It listens to this app's own webview and nothing else on the
    /// machine, so there is nothing here anyone needs to opt into — and a
    /// setting that had to be found before the feature existed at all would
    /// mean most people never saw it.
    #[serde(default = "on_unless_turned_off")]
    pub visualizer: bool,
    /// Light around the window's edge, climbing with how loud the music is.
    ///
    /// Off unless asked for, unlike the visualiser. That one is behind the deck
    /// where an ornament belongs; this one is on the window's own border, and a
    /// border that started moving on its own after an update would be a change
    /// to the shape of the app rather than something added to it.
    #[serde(default)]
    pub window_glow: bool,
    /// Winter over whatever theme is chosen: snow instead of the dust, snow on
    /// the window and its buttons, lights round its edge. On unless turned
    /// off, including in a config written before the field existed — and here,
    /// like every other field, or a save through this struct would quietly
    /// drop it and winter would come back with every launch.
    #[serde(default = "on_unless_turned_off")]
    pub winter: bool,
    /// Stop drawing while the window cannot be seen: in the tray, minimised,
    /// or buried under something full-screen.
    ///
    /// On unless turned off, including in a config written before the field
    /// existed — and it has to be here at all, not only in the webview's idea
    /// of the settings: this struct is what a save goes through, and a field
    /// it does not name is dropped on the way to disk. Turned off, it came back
    /// on at every launch.
    #[serde(default = "on_unless_turned_off")]
    pub sleep_when_hidden: bool,
    /// How large the whole window is drawn, as a multiple of its designed
    /// size: 1 is as designed. The webview is zoomed by it and the window
    /// sized by it, so everything grows and shrinks together.
    #[serde(default = "as_designed")]
    pub scale: f64,
    /// Take the palette from the cover of whatever is playing.
    ///
    /// Off unless asked for. A window that repaints itself every few minutes is
    /// a thing somebody chooses, not something an update does to them — and it
    /// overrides the theme they picked, which nothing should do quietly.
    #[serde(default)]
    pub theme_from_cover: bool,
    /// How the edge light is tuned: a notch from -4 to 4, nought in the middle.
    ///
    /// Nought is what it was tuned to before there was anything to move it
    /// with, so a config from before these existed reads as unchanged.
    #[serde(default, deserialize_with = "notch")]
    pub glow_strength: i32,
    #[serde(default, deserialize_with = "notch")]
    pub glow_sensitivity: i32,
    #[serde(default, deserialize_with = "notch")]
    pub glow_speed: i32,
    #[serde(default, deserialize_with = "notch")]
    pub glow_flash: i32,
    #[serde(default, deserialize_with = "notch")]
    pub glow_flare: i32,
    /// What the edge light listens to: `"all"` of the music, or the `"bass"`
    /// alone. Anything unrecognised reads as all of it on the way in.
    #[serde(default = "all_of_it")]
    pub glow_listens: String,
    /// How the visualiser is drawn: `"grooves"`, or the `"blocks"` it used to
    /// be. Anything unrecognised reads as grooves on the way in.
    #[serde(default = "grooves")]
    pub visualizer_look: String,
    /// How a pressed song's record comes to the deck: `"meteor"`, or the
    /// `"arc"` it was always thrown in. Anything unrecognised, and a config
    /// written before there was a choice, reads as the meteor on the way in.
    #[serde(default = "meteor")]
    pub pick_animation: String,
    /// Battery saver, turned on by hand: everything that moves drawn thirty
    /// times a second instead of sixty. Off unless turned on.
    #[serde(default)]
    pub battery_saver: bool,
    /// Battery saver turned on by itself on battery power. On unless turned
    /// off, including in a config from before it existed.
    #[serde(default = "on_unless_turned_off")]
    pub battery_saver_on_battery: bool,
    /// Where a carried record's places to go appear: `"dock"`, rising at the
    /// foot of the drawer, or `"mat"`, the queue's round palette. Anything
    /// unrecognised, and a config from before the choice, reads as the dock.
    #[serde(default = "dock")]
    pub drop_zone: String,
    /// How the volume moves: "slider", a line the knob opens out into when pointed at,
    /// or "knob", turned by hand. Anything unrecognised, and an older config, reads
    /// as the slider.
    #[serde(default = "slider")]
    pub volume_style: String,
    /// Whether the equaliser is on. Off by default, and flat it stands aside.
    #[serde(default)]
    pub equaliser_on: bool,
    /// The level going in, in decibels.
    #[serde(default)]
    pub equaliser_preamp: f32,
    /// Each band, in decibels. Empty until somebody has moved one.
    #[serde(default)]
    pub equaliser_bands: Vec<f32>,
    /// The settings the listener has kept, each `{ name, bands }`. Kept as it
    /// came: their shape is the frontend's to check, as it does on loading, and
    /// a list that had changed shape should not lose the rest of the file.
    #[serde(default)]
    pub equaliser_saved: serde_json::Value,
    /// How brightly the visualiser shows through: a notch from -4 to 4, nought
    /// being the quarter it has always been drawn at.
    #[serde(default, deserialize_with = "notch")]
    pub visualizer_brightness: i32,
    /// The light behind everything: the cover's colours turning with the
    /// record, and dust over the deck. On unless turned off, as the
    /// visualiser is, including in a config written before it existed.
    #[serde(default = "on_unless_turned_off")]
    pub backdrop: bool,
    /// How it is tuned, a notch from -4 to 4 each, nought being what it
    /// shipped at: brightness, spread, speed, breath and dust.
    #[serde(default, deserialize_with = "notch")]
    pub backdrop_brightness: i32,
    #[serde(default, deserialize_with = "notch")]
    pub backdrop_spread: i32,
    #[serde(default, deserialize_with = "notch")]
    pub backdrop_speed: i32,
    #[serde(default, deserialize_with = "notch")]
    pub backdrop_breath: i32,
    #[serde(default, deserialize_with = "notch")]
    pub backdrop_dust: i32,
    /// The last version whose summary was shown on the way in. `None` means
    /// nobody has been shown anything, which is equally true of a first run and
    /// of a config written before this field existed — both get the summary
    /// once, which is the honest answer to "you have not seen this yet".
    #[serde(default)]
    pub last_seen_version: Option<String>,
    /// The version an offer to update was declined for. `None` means no offer
    /// has been turned down, which is the state every install starts in.
    #[serde(default)]
    pub declined_version: Option<String>,
    /// Lyrics are showing. Off unless turned on: they send the playing song's
    /// name to lyrics services, which nobody should find happening by surprise.
    #[serde(default)]
    pub lyrics_on: bool,
    /// Where lyrics show: `"compact"` in the player, `"full"` in the drawer.
    /// Anything unrecognised reads as compact on the way in.
    #[serde(default = "compact_place")]
    pub lyrics_place: String,
    /// Which side of the library drawer is showing: `"groovium"` for this
    /// computer's music and Groovium's playlists, `"spotify"` for Spotify.
    #[serde(default = "groovium_side")]
    pub library_tab: String,
    /// The length a focus session was last given, in minutes.
    #[serde(default = "focus_minutes")]
    pub focus_minutes: u32,
    /// The focus sound's volume, 0 to 1 of its own ceiling.
    #[serde(default = "focus_volume")]
    pub focus_volume: f64,
    /// A focus session's weather, each 0 to 1: how hard it rains, how much
    /// that changes, how often it thunders and how close.
    #[serde(default = "half")]
    pub focus_rain: f64,
    #[serde(default = "half")]
    pub focus_change: f64,
    #[serde(default = "half")]
    pub focus_thunder: f64,
    #[serde(default = "half")]
    pub focus_power: f64,
}

/// What a fresh installation is, spelled out.
///
/// Written rather than derived, because a derived one says every switch is off
/// and that is not what this app is: the visualiser is on unless somebody turns
/// it off, and a `#[serde(default)]` on the field alone would not have covered
/// a config file with no `settings` object in it at all — which is what an
/// upgrade from before any of this looks like.
impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: None,
            language: None,
            reduce_motion: false,
            always_on_top: false,
            compact: false,
            drawer_open: false,
            drawer_side: right_side(),
            custom_primary: None,
            custom_secondary: None,
            boost_contrast: false,
            window_border: false,
            visualizer: on_unless_turned_off(),
            window_glow: false,
            winter: true,
            sleep_when_hidden: true,
            scale: as_designed(),
            theme_from_cover: false,
            glow_strength: 0,
            glow_sensitivity: 0,
            glow_speed: 0,
            glow_flash: 0,
            glow_flare: 0,
            glow_listens: all_of_it(),
            visualizer_look: grooves(),
            pick_animation: meteor(),
            battery_saver: false,
            battery_saver_on_battery: on_unless_turned_off(),
            drop_zone: dock(),
            volume_style: slider(),
            equaliser_on: false,
            equaliser_preamp: 0.0,
            equaliser_bands: Vec::new(),
            equaliser_saved: serde_json::Value::Null,
            visualizer_brightness: 0,
            backdrop: on_unless_turned_off(),
            backdrop_brightness: 0,
            backdrop_spread: 0,
            backdrop_speed: 0,
            backdrop_breath: 0,
            backdrop_dust: 0,
            last_seen_version: None,
            declined_version: None,
            lyrics_on: false,
            lyrics_place: compact_place(),
            library_tab: groovium_side(),
            focus_minutes: focus_minutes(),
            focus_volume: focus_volume(),
            focus_rain: half(),
            focus_change: half(),
            focus_thunder: half(),
            focus_power: half(),
        }
    }
}

/// Serde needs a function rather than a literal for a non-`false` default.
/// The side a drawer comes out of unless somebody has said otherwise.
///
/// Right, because that is where it has always been and because a window near
/// the left edge of a screen has nowhere to grow the other way.
/// The furthest a notch goes either way.
const NOTCHES: i32 = 4;

/// A notch, out of whatever kind of number is in the file.
///
/// Read as a float and rounded, rather than demanded as an integer. These were
/// fractions for one afternoon, and a whole file that fails to parse is not a
/// setting reset — `read` throws the parsed value away on any error and falls
/// back to a default, which would take somebody's Spotify Client ID with it.
fn notch<'de, D>(deserializer: D) -> Result<i32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = f64::deserialize(deserializer)?;
    if !raw.is_finite() {
        return Ok(0);
    }
    Ok((raw.round() as i32).clamp(-NOTCHES, NOTCHES))
}

fn right_side() -> String {
    "right".to_owned()
}

fn as_designed() -> f64 {
    1.0
}

fn groovium_side() -> String {
    "groovium".to_owned()
}

fn focus_minutes() -> u32 {
    25
}

fn focus_volume() -> f64 {
    0.5
}

fn half() -> f64 {
    0.5
}

fn compact_place() -> String {
    "compact".to_owned()
}

fn all_of_it() -> String {
    "all".to_owned()
}

fn meteor() -> String {
    "meteor".into()
}

fn dock() -> String {
    "dock".into()
}

fn slider() -> String {
    "slider".into()
}

fn grooves() -> String {
    "grooves".to_owned()
}

fn on_unless_turned_off() -> bool {
    true
}


#[tauri::command]
pub fn load_settings(app: AppHandle) -> Settings {
    read(&app).settings
}

#[tauri::command]
pub fn save_settings(app: AppHandle, settings: Settings) -> Result<(), String> {
    update(&app, |config| config.settings = settings)
}

pub fn read(app: &AppHandle) -> AppConfig {
    config_path(app)
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Read, mutate, write back.
///
/// The only supported way to change the file, so a caller cannot accidentally
/// drop a field belonging to another provider.
pub fn update(app: &AppHandle, mutate: impl FnOnce(&mut AppConfig)) -> Result<(), String> {
    let mut config = read(app);
    mutate(&mut config);
    write(app, &config)
}

fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(CONFIG_FILE))
}

fn write(app: &AppHandle, config: &AppConfig) -> Result<(), String> {
    let path = config_path(app).ok_or_else(|| "No app data directory available.".to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
    }

    let json = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    // Write beside the target and rename, so a crash mid-write cannot leave a
    // truncated file that loses every provider's configuration at once.
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, json).map_err(|e| format!("Could not write config: {e}"))?;
    fs::rename(&temp, &path).map_err(|e| format!("Could not replace config: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_providers_field_does_not_erase_anothers() {
        // The reason this module exists. Two modules each serializing their own
        // struct into the same file would drop the other's field on every save.
        let stored = r#"{"spotifyClientId":"abc","spotifyScopes":"xyz"}"#;
        let mut config: AppConfig = serde_json::from_str(stored).expect("parses");

        config.spotify_scopes = Some("streaming".into());

        let written = serde_json::to_string(&config).expect("serializes");
        assert!(
            written.contains(r#""spotifyClientId":"abc""#),
            "the other field survived"
        );
        assert!(written.contains(r#""spotifyScopes":"streaming""#));
    }

    #[test]
    fn a_config_from_the_last_fm_days_still_opens() {
        // The Last.fm key was kept here until Last.fm began asking for Pro.
        // A file with it in must still parse — `read` discards the whole config
        // on any error, which would take the Spotify Client ID with it — and
        // the key is left behind the next time the file is written.
        let stored =
            r#"{"spotifyClientId":"abc","lastfmApiKey":"0123456789abcdef0123456789abcdef"}"#;
        let config: AppConfig = serde_json::from_str(stored).expect("parses");
        assert_eq!(config.spotify_client_id.as_deref(), Some("abc"));
        let written = serde_json::to_string(&config).expect("serializes");
        assert!(!written.contains("lastfmApiKey"));
    }

    #[test]
    fn a_notch_survives_having_been_a_fraction() {
        // These were nought-to-one for an afternoon. A file with the old shape
        // in it must not fail to parse: `read` discards the whole config on any
        // error, which would take somebody's Spotify Client ID with it.
        let stored = r#"{"settings":{"glowStrength":0.5,"glowSpeed":1.0}}"#;
        let config: AppConfig = serde_json::from_str(stored).expect("parses");
        assert_eq!(config.settings.glow_strength, 1);
        assert_eq!(config.settings.glow_speed, 1);
    }

    #[test]
    fn a_notch_typed_in_by_hand_is_held_to_its_range() {
        let stored = r#"{"settings":{"glowStrength":99,"glowSensitivity":-99}}"#;
        let config: AppConfig = serde_json::from_str(stored).expect("parses");
        assert_eq!(config.settings.glow_strength, 4);
        assert_eq!(config.settings.glow_sensitivity, -4);
    }

    #[test]
    fn a_config_from_before_the_drawer_had_a_side_opens_on_the_right() {
        // Where it has always been. An upgrade must not move somebody's window
        // because a field appeared.
        let config: AppConfig = serde_json::from_str(r#"{"settings":{}}"#).expect("parses");
        assert_eq!(config.settings.drawer_side, "right");
    }

    #[test]
    fn a_missing_field_reads_as_none() {
        let config: AppConfig = serde_json::from_str("{}").expect("empty object parses");
        assert!(config.spotify_client_id.is_none());
        assert!(config.spotify_scopes.is_none());
    }

    #[test]
    fn saving_a_preference_does_not_erase_a_providers_key() {
        // The same hazard as above, one level down: settings arrive from the
        // webview as a whole object, and writing them through `update` must
        // leave everything a provider put in this file alone.
        let stored = r#"{"spotifyClientId":"abc","spotifyScopes":"xyz"}"#;
        let mut config: AppConfig = serde_json::from_str(stored).expect("parses");

        config.settings = Settings {
            theme: Some("prussian-blue".into()),
            language: Some("tr".into()),
            reduce_motion: true,
            always_on_top: false,
            compact: true,
            drawer_open: true,
            drawer_side: "left".into(),
            custom_primary: Some("#2e231b".into()),
            custom_secondary: None,
            boost_contrast: true,
            window_border: false,
            visualizer: true,
            window_glow: true,
            winter: true,
            sleep_when_hidden: false,
            scale: 1.25,
            theme_from_cover: true,
            glow_strength: 3,
            glow_sensitivity: -2,
            glow_speed: 0,
            glow_flash: -1,
            glow_flare: 2,
            glow_listens: "bass".into(),
            visualizer_look: "blocks".into(),
            pick_animation: "arc".into(),
            battery_saver: true,
            battery_saver_on_battery: false,
            drop_zone: "mat".into(),
            volume_style: "slider".into(),
            equaliser_on: true,
            equaliser_preamp: -2.0,
            equaliser_bands: vec![8.0, 7.0],
            equaliser_saved: serde_json::json!([{ "name": "Gece", "bands": [1.0] }]),
            visualizer_brightness: 2,
            backdrop: false,
            backdrop_brightness: 1,
            backdrop_spread: -1,
            backdrop_speed: 4,
            backdrop_breath: 2,
            backdrop_dust: -4,
            last_seen_version: Some("1.0.4".into()),
            declined_version: Some("1.0.5".into()),
            lyrics_on: true,
            lyrics_place: "full".into(),
            library_tab: "spotify".into(),
            focus_minutes: 45,
            focus_volume: 0.3,
            focus_rain: 0.8,
            focus_change: 1.0,
            focus_thunder: 0.0,
            focus_power: 0.25,
        };

        let written = serde_json::to_string(&config).expect("serializes");
        assert!(written.contains(r#""spotifyClientId":"abc""#));
        assert!(written.contains(r#""spotifyScopes":"xyz""#));
        assert!(written.contains(r#""theme":"prussian-blue""#));
        assert!(written.contains(r#""reduceMotion":true"#));
        assert!(written.contains(r#""winter":true"#));
        assert!(written.contains(r#""compact":true"#));
        assert!(written.contains(r#""drawerOpen":true"#));
        // Two hashes: the value itself contains `"#`, which closes an
        // `r#"..."#` literal early.
        assert!(written.contains(r##""customPrimary":"#2e231b""##));
        assert!(written.contains(r#""lastSeenVersion":"1.0.4""#));
        assert!(written.contains(r#""declinedVersion":"1.0.5""#));
        assert!(written.contains(r#""sleepWhenHidden":false"#));
        assert!(written.contains(r#""scale":1.25"#));
        assert!(written.contains(r#""glowListens":"bass""#));
        assert!(written.contains(r#""visualizerLook":"blocks""#));
        assert!(written.contains(r#""visualizerBrightness":2"#));
        assert!(written.contains(r#""backdrop":false"#));
        assert!(written.contains(r#""backdropSpeed":4"#));
        assert!(written.contains(r#""backdropDust":-4"#));
    }

    #[test]
    fn a_config_from_before_the_light_behind_the_deck_has_it_on_as_it_shipped() {
        let config: AppConfig = serde_json::from_str(r#"{"settings":{}}"#).expect("parses");
        assert!(config.settings.backdrop);
        assert_eq!(config.settings.backdrop_brightness, 0);
        assert_eq!(config.settings.backdrop_speed, 0);
        // Off once somebody has said so, and a notch typed in by hand held to its range.
        let chosen: AppConfig =
            serde_json::from_str(r#"{"settings":{"backdrop":false,"backdropDust":-9}}"#).expect("parses");
        assert!(!chosen.settings.backdrop);
        assert_eq!(chosen.settings.backdrop_dust, -4);
    }

    #[test]
    fn a_config_from_before_winter_has_it_on_and_one_that_turned_it_off_keeps_it_off() {
        let config: AppConfig = serde_json::from_str(r#"{"settings":{}}"#).expect("parses");
        assert!(config.settings.winter);
        let chosen: AppConfig =
            serde_json::from_str(r#"{"settings":{"winter":false}}"#).expect("parses");
        assert!(!chosen.settings.winter);
    }

    #[test]
    fn a_config_from_before_the_dock_drops_records_on_it() {
        let config: AppConfig = serde_json::from_str(r#"{"settings":{}}"#).expect("parses");
        assert_eq!(config.settings.drop_zone, "dock");
        let chosen: AppConfig =
            serde_json::from_str(r#"{"settings":{"dropZone":"mat"}}"#).expect("parses");
        assert_eq!(chosen.settings.drop_zone, "mat");
        let written = serde_json::to_string(&chosen).expect("writes");
        assert!(written.contains(r#""dropZone":"mat""#));

        // The volume's style, the same way.
        assert_eq!(config.settings.volume_style, "slider");
        let turned: AppConfig =
            serde_json::from_str(r#"{"settings":{"volumeStyle":"knob"}}"#).expect("parses");
        assert_eq!(turned.settings.volume_style, "knob");

        // The equaliser's, the same way: off in an older config, and kept.
        assert!(!config.settings.equaliser_on);
        assert!(config.settings.equaliser_saved.is_null());
        let tuned: AppConfig = serde_json::from_str(
            r#"{"settings":{"equaliserOn":true,"equaliserPreamp":-2,"equaliserBands":[8,7],"equaliserSaved":[{"name":"Gece","bands":[1]}]}}"#,
        )
        .expect("parses");
        assert!(tuned.settings.equaliser_on);
        assert_eq!(tuned.settings.equaliser_bands, vec![8.0, 7.0]);
        let written = serde_json::to_string(&tuned).expect("writes");
        assert!(written.contains(r#""equaliserPreamp":-2"#));
        assert!(written.contains(r#""name":"Gece""#));
    }

    #[test]
    fn a_config_from_before_battery_saver_saves_only_on_battery() {
        let config: AppConfig = serde_json::from_str(r#"{"settings":{}}"#).expect("parses");
        assert!(!config.settings.battery_saver);
        assert!(config.settings.battery_saver_on_battery);
        let chosen: AppConfig = serde_json::from_str(
            r#"{"settings":{"batterySaver":true,"batterySaverOnBattery":false}}"#,
        )
        .expect("parses");
        assert!(chosen.settings.battery_saver);
        assert!(!chosen.settings.battery_saver_on_battery);
        let written = serde_json::to_string(&chosen).expect("writes");
        assert!(written.contains(r#""batterySaverOnBattery":false"#));
    }

    #[test]
    fn a_config_from_before_the_choice_drops_records_like_meteors() {
        let config: AppConfig = serde_json::from_str(r#"{"settings":{}}"#).expect("parses");
        assert_eq!(config.settings.pick_animation, "meteor");
        let chosen: AppConfig =
            serde_json::from_str(r#"{"settings":{"pickAnimation":"arc"}}"#).expect("parses");
        assert_eq!(chosen.settings.pick_animation, "arc");
        let written = serde_json::to_string(&chosen).expect("writes");
        assert!(written.contains(r#""pickAnimation":"arc""#));
    }

    #[test]
    fn a_config_from_before_the_grooves_draws_them() {
        let config: AppConfig = serde_json::from_str(r#"{"settings":{}}"#).expect("parses");
        assert_eq!(config.settings.visualizer_look, "grooves");
        let chosen: AppConfig =
            serde_json::from_str(r#"{"settings":{"visualizerLook":"blocks"}}"#).expect("parses");
        assert_eq!(chosen.settings.visualizer_look, "blocks");
        assert_eq!(config.settings.visualizer_brightness, 0);
        let bright: AppConfig =
            serde_json::from_str(r#"{"settings":{"visualizerBrightness":9}}"#).expect("parses");
        assert_eq!(bright.settings.visualizer_brightness, 4);
    }

    #[test]
    fn a_config_from_before_the_edge_light_could_listen_to_the_bass_hears_all_of_it() {
        // What it always did. The field has to exist here as well, or a save
        // through this struct drops the choice and it is back to all of it at
        // the next launch.
        let config: AppConfig = serde_json::from_str(r#"{"settings":{}}"#).expect("parses");
        assert_eq!(config.settings.glow_listens, "all");
        let chosen: AppConfig =
            serde_json::from_str(r#"{"settings":{"glowListens":"bass"}}"#).expect("parses");
        assert_eq!(chosen.settings.glow_listens, "bass");
    }

    #[test]
    fn sleeping_when_hidden_is_on_until_turned_off_and_stays_off() {
        // On for a config from before the switch existed.
        let old: AppConfig =
            serde_json::from_str(r#"{"settings":{"theme":"espresso"}}"#).expect("parses");
        assert!(old.settings.sleep_when_hidden);
        // And off, once somebody has said so, through a save and a load.
        let off: AppConfig =
            serde_json::from_str(r#"{"settings":{"sleepWhenHidden":false}}"#).expect("parses");
        assert!(!off.settings.sleep_when_hidden);
    }

    #[test]
    fn a_config_from_before_the_summary_existed_has_seen_nothing() {
        // The upgrade path for this field: an install from 1.0.3 has no
        // `lastSeenVersion`, which has to read as "nothing has been shown"
        // rather than as a parse failure that resets every other preference.
        let config: AppConfig = serde_json::from_str(
            r#"{"settings":{"theme":"espresso","reduceMotion":true}}"#,
        )
        .expect("parses");
        assert!(config.settings.last_seen_version.is_none());
        assert!(config.settings.declined_version.is_none());
        assert_eq!(config.settings.theme.as_deref(), Some("espresso"));
        assert!(config.settings.reduce_motion);
    }

    #[test]
    fn a_config_written_before_settings_existed_still_reads() {
        let config: AppConfig =
            serde_json::from_str(r#"{"spotifyClientId":"abc"}"#).expect("parses");
        // Nobody has been granted anything on this installation as far as the
        // file knows, which is how a token from before the drawer is told apart
        // from one issued under the wider grant.
        assert!(config.spotify_scopes.is_none());
        assert!(config.settings.theme.is_none());
        assert!(config.settings.language.is_none());
        assert!(!config.settings.reduce_motion);
        assert!(!config.settings.always_on_top);
        assert!(!config.settings.compact);
        assert!(config.settings.custom_primary.is_none());
        // Added after 1.0.2 shipped; `default` rather than a version bump, so
        // an existing file keeps its theme instead of being discarded over two
        // new booleans.
        assert!(!config.settings.boost_contrast);
        assert!(!config.settings.window_border);
        // Absent from an older file means on. It listens to this app and
        // nothing else, so an upgrade gets the feature rather than a switch
        // nobody knew to look for.
        assert!(config.settings.visualizer);
    }

    #[test]
    fn field_names_are_camel_case_on_disk() {
        // The file is human-editable; the names should match what the setup
        // panels and the README call them.
        let json = serde_json::to_string(&AppConfig {
            spotify_client_id: Some("a".into()),
            spotify_scopes: Some("streaming".into()),
            settings: Settings {
                reduce_motion: true,
                always_on_top: true,
                ..Settings::default()
            },
        })
        .unwrap();
        assert!(json.contains("spotifyClientId"));
        assert!(json.contains("spotifyScopes"));
        assert!(json.contains("reduceMotion"));
        assert!(json.contains("alwaysOnTop"));
    }
}
