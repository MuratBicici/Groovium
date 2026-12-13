// Keep the console window from appearing alongside the widget on Windows
// release builds. Debug builds keep it so `println!` and panics stay visible.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod clipboard;
mod config;
mod deezer;
mod equaliser;
mod keyring;
mod library;
mod listenbrainz;
mod logging;
mod lyrics;
mod media;
mod metadata;
mod netease;
mod network;
mod onscreen;
mod playlists;
mod report;
mod session;
mod shell;
mod shortcuts;
mod smtc;
mod songs;
mod spotify;
mod taskbar;
mod tray;
mod visualizer;
mod youtube_music;

use tauri::{Emitter, Manager, WindowEvent};

fn main() {
    logging::record_panics();

    tauri::Builder::default()
        // Must be registered first so a second launch is intercepted before it
        // does any other setup work.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // The widget is already running — surface it instead of starting
            // a second copy that would fight over the media keys.
            tray::show_window(app);
            // And if it was started to open a song ("Open with", a double
            // click), this copy plays it. The first argument is the program.
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let ids = library::open_with(&app, args.into_iter().skip(1));
                if !ids.is_empty() {
                    let _ = app.emit("library:opened", ids);
                }
            });
        }))
        // Remember where the user put the widget. Position and size — see
        // `shell::PLACE_FLAGS` for why the size has to be saved even though the
        // frontend overwrites it a moment later, and `shell::PLACE_FILE` for
        // why it is kept somewhere new. When it is written is this app's job
        // rather than the plugin's: see `shell::Placekeeper`.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(shell::PLACE_FLAGS)
                .with_filename(shell::PLACE_FILE)
                .build(),
        )
        // Early, so what the other plugins say while starting has somewhere to
        // go. After single-instance: a second launch that is turned away
        // should not write a line saying it started.
        .plugin(logging::plugin())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(library::ImportControl::default())
        .manage(library::PickedPaths::default())
        .manage(library::Opened::default())
        .manage(songs::Songs::default())
        .manage(spotify::tokens::AccessTokenCache::default())
        .manage(spotify::helper::Helper::default())
        .manage(shell::ClickArea::default())
        .manage(shell::Placekeeper::default())
        .manage(equaliser::Equaliser::default())
        .manage(visualizer::Running::default())
        .manage(lyrics::LyricsCache::default())
        .manage(lyrics::manual::Candidates::default())
        .manage(lyrics::timings::TimingsLock::default())
        .setup(|app| {
            // Before anything is shown. The window has a frame of its own that
            // this app draws over, and the corners are where that shows.
            if let Some(window) = app.get_webview_window("main") {
                shell::undress(&window.as_ref().window());
                // Like, previous, play and next under its preview on the taskbar.
                taskbar::attach(app.handle(), &window);
                // And Windows' own media controls: the volume-key box, the lock screen.
                smtc::attach(app.handle(), &window.as_ref().window());
            }
            log::info!("Groovium {} started", app.package_info().version);
            shell::forget_old_place(app.handle());
            // Windows remembers a session's level, so a run that ended badly
            // would otherwise leave this app silent from here on.
            equaliser::start(&app.state::<equaliser::Equaliser>());
            // Nothing should be drawn for a window buried under something
            // else; the webview cannot see that from the inside.
            onscreen::watch(app.handle().clone());
            // Nor whether there is any internet: virtual adapters keep the
            // webview sure there is.
            network::watch(app.handle().clone());
            tray::create(app.handle())?;
            // Never fatal: media keys may already be held by another app.
            shortcuts::register(app.handle());
            // Started to open a song: linked now, played once the webview asks.
            let opened = library::open_with(app.handle(), std::env::args().skip(1));
            app.state::<library::Opened>().hold(opened);
            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Closing hides to the tray rather than quitting, so playback
            // survives dismissing the window. Quit lives in the tray menu.
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = window.hide();
                // The window can now sit in the tray for days, and whatever
                // ends the process after that is unlikely to be a clean exit.
                shell::write_place(window.app_handle());
            }
            // Dragged, or moved by the drawer changing sides. Written down once
            // it stops rather than sixty times a second while it goes.
            WindowEvent::Moved(_) => shell::place_changed(window.app_handle()),
            // Files dragged in from outside, to add.
            WindowEvent::DragDrop(drop) => library::on_drag_drop(window.app_handle(), drop),
            _ => {}
        })
        // No credential-store commands here on purpose. Reading a stored secret
        // by name used to be callable from the webview; it is now Rust-internal
        // (`keyring.rs`), so a refresh token has no path out of this process.
        .invoke_handler(tauri::generate_handler![
            visualizer::visualizer_start,
            visualizer::visualizer_stop,
            songs::songs_address,
            library::library_load,
            library::library_pick_files,
            library::library_pick_folder,
            library::library_import,
            library::library_link,
            library::library_copy_in,
            library::library_take_opened,
            library::library_cancel_import,
            library::library_remove,
            library::library_update_track,
            library::library_set_cover,
            library::library_set_lyrics,
            library::library_clear_lyrics,
            library::library_set_lyrics_timing,
            library::library_store_dir,
            playlists::playlists_load,
            playlists::playlist_create,
            playlists::playlist_delete,
            playlists::playlist_rename,
            playlists::playlist_move_item,
            playlists::playlist_set_cover,
            playlists::playlist_add_item,
            playlists::playlist_remove_item,
            config::load_settings,
            tray::set_tray_labels,
            taskbar::taskbar_state,
            taskbar::taskbar_thumbnail,
            taskbar::taskbar_preview_asked,
            taskbar::taskbar_preview_mode,
            smtc::smtc_state,
            smtc::smtc_cover,
            config::save_settings,
            session::load_session,
            session::save_session,
            spotify::spotify_begin_auth,
            spotify::spotify_access_token,
            spotify::spotify_account,
            spotify::spotify_is_authenticated,
            spotify::spotify_missing_scopes,
            spotify::spotify_sign_out,
            spotify::spotify_has_client_id,
            spotify::spotify_set_client_id,
            spotify::spotify_clear_client_id,
            spotify::spotify_redirect_uri,
            spotify::spotify_open_dashboard,
            spotify::cache::spotify_cache_read,
            spotify::cache::spotify_cache_write,
            spotify::cache::spotify_cache_clear,
            spotify::cover::spotify_pick_cover_image,
            spotify::helper::spotify_helper_start,
            spotify::helper::spotify_helper_say,
            listenbrainz::listenbrainz_has_token,
            listenbrainz::listenbrainz_set_token,
            listenbrainz::listenbrainz_clear_token,
            listenbrainz::listenbrainz_open_account,
            listenbrainz::station_similar_tracks,
            listenbrainz::listenbrainz_artist_candidates,
            listenbrainz::listenbrainz_artist_tags,
            listenbrainz::listenbrainz_tag_tracks,
            deezer::deezer_artist_top,
            lyrics::get_lyrics,
            lyrics::manual::search_lyrics,
            lyrics::manual::lyrics_candidate,
            lyrics::timings::lyrics_timings_load,
            lyrics::timings::lyrics_timing_keep,
            lyrics::timings::lyrics_timings_merge,
            lyrics::timings::lyrics_timings_export,
            lyrics::timings::lyrics_timings_import,
            lyrics::chosen::lyrics_choose,
            lyrics::chosen::lyrics_unchoose,
            audio::audio_backend_available,
            shell::place_window,
            clipboard::clipboard_text,
            shell::set_click_area,
            report::logs_open_folder,
            report::report_problem,
            network::network_internet,
            equaliser::equaliser_set,
            equaliser::equaliser_run,
            equaliser::equaliser_feed,
            equaliser::equaliser_take_over,
            equaliser::equaliser_release_tab,
            equaliser::equaliser_hold_tab,
            equaliser::equaliser_hand_back,
            equaliser::equaliser_stats,
        ])
        .build(tauri::generate_context!())
        .expect("error while running Groovium")
        .run(|app, event| {
            // Whatever is closing it. The session's level is kept by Windows
            // and this webview's name may be shared with other apps.
            if let tauri::RunEvent::Exit = event {
                equaliser::finish(&app.state::<equaliser::Equaliser>());
                spotify::helper::finish(&app.state::<spotify::helper::Helper>());
            }
        });
}
