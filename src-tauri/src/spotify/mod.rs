//! Spotify integration.
//!
//! The commands here are the entire Spotify surface the webview can reach.
//! Notably absent: anything that returns a refresh token. That is the rule this
//! module exists to enforce — see `tokens.rs`.

pub mod auth;
pub mod cache;
pub mod cover;
pub mod config;
pub mod error;
pub mod helper;
pub mod pkce;
pub mod tokens;

use tauri::{AppHandle, State};

use auth::Account;
use error::AuthError;
use tokens::AccessTokenCache;

/// Run the full authorization flow. Opens the browser and blocks until the user
/// finishes or the listener times out.
#[tauri::command]
pub async fn spotify_begin_auth(
    app: AppHandle,
    cache: State<'_, AccessTokenCache>,
) -> Result<Account, AuthError> {
    auth::begin(&app, &cache).await
}

/// A short-lived access token, refreshed transparently when it has expired.
///
/// This is the only credential that ever crosses into JavaScript.
#[tauri::command]
pub async fn spotify_access_token(
    app: AppHandle,
    cache: State<'_, AccessTokenCache>,
) -> Result<String, AuthError> {
    let client_id = config::client_id(&app)
        .ok_or_else(|| AuthError::new("no_client_id", "No Spotify Client ID configured."))?;
    tokens::access_token(&cache, &client_id).await
}

/// The signed-in account, for a session that did not do the signing in.
///
/// Reaches the network, unlike `spotify_is_authenticated`, which only asks
/// whether a token is on disk. Both exist because the panel needs the cheap
/// answer to decide what to show and this one to fill the name in.
#[tauri::command]
pub async fn spotify_account(
    app: AppHandle,
    cache: State<'_, AccessTokenCache>,
) -> Result<Account, AuthError> {
    auth::account(&app, &cache).await
}

#[tauri::command]
pub fn spotify_is_authenticated() -> bool {
    tokens::is_authenticated()
}

/// Which of the scopes this app needs the stored token does not carry.
///
/// Empty means there is nothing to ask for. Anything else is a list somebody
/// has to approve again, and the drawer says so rather than letting a playlist
/// request come back 403 with no explanation attached.
#[tauri::command]
pub fn spotify_missing_scopes(app: AppHandle) -> Vec<String> {
    auth::missing_scopes(&app)
}

#[tauri::command]
pub fn spotify_sign_out(cache: State<'_, AccessTokenCache>) -> Result<(), AuthError> {
    cache.clear();
    tokens::forget()
}

/// Whether a Client ID has been configured, without revealing it.
///
/// The setup panel only needs to know if the step is done; handing the value
/// back would serve no purpose.
#[tauri::command]
pub fn spotify_has_client_id(app: AppHandle) -> bool {
    config::client_id(&app).is_some()
}

#[tauri::command]
pub fn spotify_set_client_id(app: AppHandle, client_id: String) -> Result<(), AuthError> {
    config::set_client_id(&app, &client_id)
        .map_err(|e| AuthError::new("invalid_client_id", format!("Client ID is {e}.")))
}

#[tauri::command]
pub fn spotify_clear_client_id(
    app: AppHandle,
    cache: State<'_, AccessTokenCache>,
) -> Result<(), AuthError> {
    // The tokens first. They were issued to this Client ID and cannot be
    // refreshed under any other, and left behind they kept `is_authenticated`
    // saying yes: the station went on searching Spotify with no registration
    // to search under, and the drawer went on showing an account that was no
    // longer set up.
    cache.clear();
    tokens::forget()?;
    config::clear_client_id(&app).map_err(|e| AuthError::new("keyring_failed", e))
}

/// The redirect URI the user must register. Read from Rust rather than
/// duplicated in the frontend so the copy button cannot drift from the port
/// actually being bound.
#[tauri::command]
pub fn spotify_redirect_uri() -> &'static str {
    config::REDIRECT_URI
}

/// Open the Spotify developer dashboard in the system browser.
///
/// Done here rather than through the JS opener plugin so the webview needs no
/// URL-opening permission at all: the address is a constant on this side and
/// cannot be substituted from the frontend.
#[tauri::command]
pub fn spotify_open_dashboard(app: AppHandle) -> Result<(), AuthError> {
    use tauri_plugin_opener::OpenerExt;

    app.opener()
        .open_url(config::DASHBOARD_URL, None::<&str>)
        .map_err(|e| AuthError::new("network", format!("Could not open the browser: {e}")))
}
