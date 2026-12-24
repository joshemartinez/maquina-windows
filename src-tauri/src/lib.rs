pub mod ai_ops;
pub mod agent_chat;
#[cfg(target_os = "linux")]
mod linux_webviews;
pub mod agent_pilot;
pub mod user_vault;
pub mod provider_catalog;
pub mod marketplace_files;
pub mod market_data;
pub mod cli_management;
pub mod cli_chat;
pub mod cli_catalog;
pub mod pack_ops;
pub mod memory_cleaner;
pub mod web_servers;
pub mod studio;
mod browser;
mod browser_downloads;
mod bot_browser;
mod computer;
pub mod fs_ops;
pub mod git_ops;
pub mod git_more;
pub mod workbench;
pub mod mcp;
pub mod net_ops;
pub mod pty;
pub mod remote;
mod mobile;
pub mod secrets;
pub mod team;
pub mod usage_ops;
pub mod widgets_ops;
pub mod ptyd;
pub mod uxplay;
pub mod android_apps;
mod android_mirror;
mod app_images;
mod appimage_canvas;
mod mirror_window;
mod note_images;
pub mod spellcheck;
pub mod voice;
pub mod live_voice;
mod desktop_overlays;
mod app_lifecycle;
mod watchdog;
mod webview_health;
mod install_components;

use pty::PtyManager;
use tauri::Manager;

#[tauri::command]
fn installed_components() -> install_components::InstallComponents {
    #[cfg(windows)]
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            return install_components::InstallComponents::read_from(dir);
        }
    }
    install_components::InstallComponents::default()
}

#[tauri::command]
fn window_minimize(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_restore(window: tauri::Window) -> Result<(), String> {
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(window: tauri::Window) -> Result<bool, String> {
    let is_max = window.is_maximized().map_err(|e| e.to_string())?;
    if is_max {
        window.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn window_is_maximized(window: tauri::Window) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_close(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_start_dragging(window: tauri::Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
async fn detach_workspace_window(
    app: tauri::AppHandle,
    workspace_id: String,
    title: String,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<(), String> {
    let safe_id = crate::net_ops::sanitize_label(&workspace_id);
    let label = format!("workspace-{safe_id}");

    if let Some(existing) = app.get_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let win_w = width.unwrap_or(1280.0).max(960.0);
    let win_h = height.unwrap_or(800.0).max(640.0);

    let url_str = format!("index.html?workspace={workspace_id}");
    let mut builder = tauri::WebviewWindowBuilder::new(
        &app,
        &label,
        tauri::WebviewUrl::App(url_str.into()),
    )
    .title(format!("Maquina — {title}"))
    .inner_size(win_w, win_h)
    .min_inner_size(960.0, 640.0)
    .decorations(false)
    .resizable(true);

    if let (Some(px), Some(py)) = (x, y) {
        builder = builder.position(px, py);
    }

    builder.build().map_err(|e| format!("Error abriendo ventana de workspace: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn reattach_workspace_window(
    app: tauri::AppHandle,
    workspace_id: String,
) -> Result<(), String> {
    let safe_id = crate::net_ops::sanitize_label(&workspace_id);
    let label = format!("workspace-{safe_id}");

    if let Some(existing) = app.get_window(&label) {
        let _ = existing.close();
    }

    if let Some(main) = app.get_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
    Ok(())
}

#[tauri::command]
async fn list_detached_workspace_windows(
    app: tauri::AppHandle,
) -> Result<Vec<String>, String> {
    let mut detached = Vec::new();
    for label in app.windows().into_keys() {
        if let Some(stripped) = label.strip_prefix("workspace-") {
            detached.push(stripped.to_string());
        }
    }
    Ok(detached)
}

/// Makes every WebView2 in the app rasterise and composite on the GPU, and prefer the discrete one on laptops that
/// also have an integrated GPU (WebView2 otherwise settles for the power-saving adapter). Must run before the first
/// webview is created; all webviews of the process then share these flags, which WebView2 requires.
///
/// Chromium's GPU blocklist and its zero-copy default stay as they are: overriding them (`--ignore-gpu-blocklist`,
/// `--enable-zero-copy`) turns on driver paths Chromium disables for known hangs. They were the prime suspect when the
/// whole window froze on a laptop with two GPUs after its session was locked and unlocked while a terminal kept
/// drawing (2026-11-16); `watchdog.rs` now records such freezes.
fn configure_gpu_acceleration() {
    #[cfg(windows)]
    {
        const GPU_FLAGS: &str = "--enable-gpu-rasterization --force_high_performance_gpu";
        let merged = match std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
            Ok(existing) if !existing.trim().is_empty() => format!("{GPU_FLAGS} {existing}"),
            _ => GPU_FLAGS.to_string(),
        };
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    configure_gpu_acceleration();
    let builder = tauri::Builder::default();
    // One Maquina at a time: opening it again (shortcut, portable copy, another install) brings back the window
    // that is already running, also from the tray, instead of a second app fighting over the same terminals,
    // data and global shortcuts. Development builds stay free to run next to the installed app.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(main) = app.get_window("main") {
            let _ = main.show();
            let _ = main.unminimize();
            let _ = main.set_focus();
            desktop_overlays::sync_visibility(app);
        }
    }));
    builder
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .manage(PtyManager::default())
        .manage(agent_chat::AgentChatManager::default())
        .manage(appimage_canvas::AppImageSessions::default())
        .manage(desktop_overlays::DesktopOverlays::default())
        .manage(std::sync::Arc::new(watchdog::Watchdog::default()))
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        // X and Alt+F4 close the window into the tray, keeping the webview,
                        // team subscriptions and ongoing tasks alive. Only the tray's Exit quits.
                        // Without a working tray (Linux without libappindicator or a tray host),
                        // hiding would make Maquina unreachable: close for real instead.
                        if app_lifecycle::tray_active() {
                            api.prevent_close();
                            if let Err(error) = window.hide() {
                                eprintln!("[tray] no se pudo ocultar Maquina: {error}");
                            }
                            desktop_overlays::sync_visibility(window.app_handle());
                        }
                    }
                    tauri::WindowEvent::Focused(focused) => {
                        window.app_handle().state::<std::sync::Arc<watchdog::Watchdog>>().focus_changed(*focused);
                        desktop_overlays::sync_visibility(window.app_handle());
                    }
                    tauri::WindowEvent::Resized(_) => {
                        desktop_overlays::sync_visibility(window.app_handle());
                    }
                    _ => {}
                }
            }
        })
        .manage(mcp::McpState::default())
        .manage(user_vault::UserVaultState::default())
        .manage(remote::RemoteState::default())
        .manage(mobile::MobileState::default())
        .manage(uxplay::UxPlayState::default())
        .manage(android_mirror::AndroidMirror::default())
        .manage(android_apps::AndroidApps::default())
        .manage(std::sync::Arc::new(live_voice::LiveVoiceState::default()))
        // Community widgets are served from here, each with its own offline-only security policy
        .register_uri_scheme_protocol("mqwidget", |ctx, request| widgets_ops::handle_protocol(ctx.app_handle(), &request))
        .register_uri_scheme_protocol("mqnote", |ctx, request| note_images::serve(ctx.app_handle(), &request))
        .setup(|app| {
            #[cfg(target_os = "linux")]
            linux_webviews::install(app.handle());
            watchdog::start(app.handle());
            webview_health::watch(app.handle());
            memory_cleaner::setup(app.handle());
            if let Ok(dir) = app.path().app_data_dir() {
                let _ = android_mirror::TOOLS_DIR.set(dir.join("tools"));
            }
            #[cfg(windows)]
            app.state::<android_apps::AndroidApps>().watch_orphans(app.handle());
            app_lifecycle::setup_tray(app);
            match voice::VoiceManager::init(app.handle()) {
                Ok(manager) => {
                    app.manage(manager);
                }
                Err(e) => eprintln!("[voice] no se pudo iniciar el motor de voz: {e}"),
            }
            match team::TeamState::init(app.handle()) {
                Ok(team) => {
                    app.manage(team);
                }
                Err(e) => eprintln!("[team] no se pudo iniciar el equipo de agentes: {e}"),
            }
            mobile::resume(app.handle().clone());
            if let Some(main_win) = app.get_window("main") {
                let _ = main_win.set_decorations(false);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            installed_components,
            // Custom Titlebar Window Controls
            window_minimize,
            desktop_overlays::desktop_overlay_displays,
            desktop_overlays::desktop_overlay_configure,
            desktop_overlays::desktop_overlay_layout,
            desktop_overlays::desktop_overlay_drag,
            desktop_overlays::desktop_overlay_wayland,
            desktop_overlays::desktop_overlay_publish,
            desktop_overlays::desktop_overlay_snapshot,
            desktop_overlays::desktop_overlay_reveal,
            desktop_overlays::desktop_island_shortcut,
            desktop_overlays::desktop_island_dismiss,
            desktop_overlays::desktop_island_screenshot,
            desktop_overlays::desktop_island_vitals,
            window_restore,
            window_toggle_maximize,
            window_is_maximized,
            window_close,
            window_start_dragging,
            detach_workspace_window,
            reattach_workspace_window,
            list_detached_workspace_windows,
            // PTY commands
            pty::spawn_pty,
            pty::write_pty,
            pty::resize_pty,
            pty::kill_pty,
            pty::list_wsl_distros,
            app_images::appimage_pick,
            appimage_canvas::appimage_launch,
            appimage_canvas::appimage_attach,
            appimage_canvas::appimage_write,
            appimage_canvas::appimage_disconnect,
            appimage_canvas::appimage_close,
            appimage_canvas::appimage_uninstall,
            secrets::ssh_secret_set,
            secrets::ssh_secret_get,
            secrets::ssh_secret_delete,
            ptyd::pty_set_persistent,
            ptyd::pty_background_status,
            ptyd::pty_shutdown_background,
            ptyd::pty_resync,
            ptyd::terminal_tabs_read,
            ptyd::terminal_tabs_write,
            // MCP server
            mcp::mcp_set_enabled,
            mcp::mcp_info,
            mcp::mcp_set_terminal_titles,
            mcp::mcp_set_agents,
            watchdog::ui_heartbeat,
            watchdog::ui_error_log,
            remote::remote_set_enabled,
            remote::remote_info,
            remote::remote_regenerate_tokens,
            remote::remote_set_snapshot,
            mobile::mobile_status,
            mobile::mobile_invite,
            mobile::mobile_cancel_invite,
            mobile::mobile_revoke,
            mobile::mobile_disable,
            mobile::mobile_publish_terminals,
            // File system commands
            fs_ops::get_default_cwd,
            fs_ops::list_system_drives,
            fs_ops::list_directory,
            fs_ops::read_text_file,
            fs_ops::write_text_file,
            fs_ops::write_bot_reference,
            fs_ops::save_pasted_image,
            fs_ops::clipboard_image,
            fs_ops::create_fs_item,
            fs_ops::delete_fs_item,
            fs_ops::rename_fs_item,
            fs_ops::open_in_explorer,
            fs_ops::open_file_external,
            fs_ops::get_media_stream_url,
            // Git commands
            git_ops::git_repo_overview,
            git_ops::git_file_diff,
            git_ops::git_stage_file,
            git_ops::git_unstage_file,
            git_ops::git_stage_all,
            git_ops::git_commit_changes,
            git_ops::git_checkout_branch,
            git_ops::git_init_repo,
            git_ops::git_worktree_add,
            git_ops::git_worktree_remove,
            git_ops::git_worktree_stats,
            git_ops::git_merge_branch,
            git_ops::git_branch_diff,
            git_ops::git_snapshot_create,
            git_ops::git_snapshot_list,
            git_ops::git_snapshot_diff,
            git_ops::git_snapshot_restore,
            git_ops::git_snapshot_stat,
            git_ops::git_snapshot_file_diff,
            git_ops::git_snapshot_revert_turn,
            git_ops::git_snapshot_prune_turns,
            git_more::git_status_ex,
            git_more::git_action,
            git_more::git_apply_patch,
            git_more::git_log_graph,
            git_more::git_commit_details,
            git_more::git_commit_diff,
            git_more::git_show_file,
            git_more::git_blame,
            git_more::git_refs,
            git_more::git_stash_list,
            git_more::git_stash_diff,
            git_more::git_precommit_scan,
            git_more::git_worktree_overlap,
            git_more::git_commit_turns,
            git_more::gh_action,
            workbench::wb_list_files,
            workbench::wb_search,
            workbench::wb_replace,
            workbench::wb_paths_exist,
            workbench::wb_watch,
            workbench::wb_unwatch,
            workbench::wb_copy_path,
            // Network & Localhost Browser commands
            net_ops::scan_localhost_ports,
            net_ops::open_external_url,
            net_ops::open_native_browser_window,
            net_ops::sync_child_webview,
            net_ops::navigate_child_webview,
            net_ops::control_child_webview,
            browser::browser_status,
            browser::browser_snapshot,
            browser_downloads::browser_download_action,
            browser_downloads::browser_download_reveal,
            net_ops::close_child_webview,
            net_ops::list_browser_extensions,
            net_ops::toggle_browser_extension,
            net_ops::install_browser_extension,
            net_ops::remove_browser_extension,
            // Voice dictation commands
            voice::voice_get_settings,
            voice::voice_update_settings,
            voice::voice_list_microphones,
            voice::voice_list_models,
            voice::voice_models_dir,
            voice::voice_download_model,
            voice::voice_cancel_download,
            voice::voice_delete_model,
            voice::voice_unload_model,
            voice::voice_start,
            voice::voice_stop,
            voice::voice_toggle,
            voice::voice_cancel,
            voice::voice_status,
            voice::voice_hex_status,
            voice::voice_hex_prepare,
            voice::voice_hex_cancel,
            voice::voice_hex_delete,
            voice::voice_history,
            voice::voice_history_delete,
            voice::voice_history_clear,
            voice::voice_prepare_model,
            voice::voice_transcribe_clip,
            voice::tts::tts_voices,
            voice::tts::tts_synthesize,
            voice::tts_local::tts_local_status,
            voice::tts_local::tts_local_install,
            voice::tts_local::tts_local_delete,
            voice::tts_local::tts_local_benchmark,
            voice::tts_local::tts_local_synthesize,
            live_voice::live_voice_status,
            live_voice::live_voice_start,
            live_voice::live_voice_answer,
            live_voice::live_voice_stop,
            // AI Agent commands
            ai_ops::detect_installed_cli_agents,
            cli_management::cli_tools_detect,
            cli_management::cli_tool_manage,
            ai_ops::ai_chat_completion,
            ai_ops::ai_list_models,
            cli_chat::ai_cli_agents,
            cli_chat::ai_cli_chat,
            cli_chat::ai_cli_cancel,
            cli_chat::ai_cli_models,
            cli_chat::ai_cli_efforts,
            cli_catalog::ai_cli_catalog,
            // Structured IDE Agent Chat
            agent_chat::agent_chat_start,
            agent_chat::agent_chat_send,
            agent_chat::agent_chat_stop_turn,
            agent_chat::agent_chat_compact,
            agent_chat::agent_chat_close,
            agent_chat::agent_chat_set_option,
            agent_chat::agent_chat_respond_permission,
            agent_chat::integrations::agent_chat_integrations,
            agent_chat::agent_chat_list_files,
            agent_chat::agent_chat_git_summary,
            agent_chat::agent_chat_list_sessions,
            agent_chat::agent_chat_load_history,
            // Agent team
            team::team_list,
            team::team_save,
            team::team_delete,
            team::team_messages,
            team::team_send,
            team::team_stop,
            team::team_new_session,
            team::team_requests,
            team::team_answer,
            team::team_memories,
            team::team_remember,
            team::team_forget,
            team::team_set_credentials,
            team::team_queue,
            team::team_queue_action,
            team::team_set_paused,
            team::team_threads,
            team::team_thread_action,
            team::team_thread_branch,
            team::team_detect_clis,
            team::team_channels,
            team::team_channel_save,
            team::team_channel_action,
            team::team_channel_messages,
            team::team_channel_tasks,
            team::team_channel_send,
            team::team_channel_task,
            team::team_routines,
            team::workflows::team_workflows,
            team::workflows::team_workflow_save,
            team::workflows::team_workflow_publish,
            team::workflows::team_workflow_restore,
            team::workflows::team_workflow_delete,
            team::workflows::team_workflow_run,
            team::workflows::team_workflow_runs,
            team::workflows::team_workflow_cancel,
            team::workflows::team_workflow_approve,
            team::team_routine_save,
            team::team_routine_action,
            team::team_routine_runs,
            team::team_reactions,
            team::team_react,
            team::team_delete_message,
            team::team_instructions_undo,
            team::team_compact,
            team::team_export,
            team::team_template_files,
            team::team_import,
            team::team_duplicate,
            team::team_messaging_status,
            team::team_messaging_save,
            team::team_messaging_pair,
            team::team_messaging_forget,
            team::team_messaging_disconnect,
            team::team_dm_status,
            team::team_dm_login_start,
            team::team_dm_login_poll,
            team::team_dm_save,
            team::team_dm_add,
            team::team_dm_remove,
            team::team_dm_disconnect,
            team::team_channel_memories,
            team::team_channel_forget,
            team::team_set_endpoint_key,
            team::team_context_use,
            team::team_calendar_url,
            team::team_calendar_export,
            team::team_extensions,
            team::team_mcp_save,
            team::team_mcp_remove,
            team::team_mcp_toggle,
            team::team_skill_save,
            team::team_marketplace_package,
            team::team_marketplace_probe,
            team::team_skill_remove,
            team::team_tables,
            team::team_table,
            team::team_table_create,
            team::team_table_save_meta,
            team::team_table_add_column,
            team::team_table_remove_column,
            team::team_table_delete,
            team::team_table_insert,
            team::team_table_update_row,
            team::team_table_delete_rows,
            team::team_table_export,
            team::team_steer,
            team::browser_tools::team_bot_tabs,
            team::browser_tools::team_bot_tab_open,
            team::browser_tools::team_bot_tab_switch,
            team::browser_tools::team_bot_tab_close,
            team::vault::team_vault_list,
            team::vault::team_vault_save,
            team::vault::team_vault_save_card,
            team::vault::team_vault_save_wallet,
            team::wallets::team_wallet_connect,
            team::wallets::team_wallet_status,
            team::wallets::team_wallet_disconnect,
            team::vault::team_vault_delete,
            team::team_upload,
            team::team_file_preview,
            market_data::team_market_quote,
            pack_ops::system_stats,
            pack_ops::app_resource_usage,
            pack_ops::ports_list,
            web_servers::web_servers,
            studio::studio_root,
            studio::studio_sources,
            studio::studio_audio_inputs,
            studio::studio_start,
            studio::studio_pause,
            studio::studio_status,
            studio::studio_stop,
            studio::studio_list,
            studio::studio_delete,
            studio::studio_text_read,
            studio::studio_text_write,
            studio::studio_file_size,
            studio::studio_read_range,
            studio::studio_write_at,
            studio::studio_reveal,
            studio::studio_hud,
            pack_ops::process_kill,
            memory_cleaner::memory_status,
            memory_cleaner::memory_clean,
            memory_cleaner::memory_configure,
            memory_cleaner::memory_agent_start,
            memory_cleaner::memory_agent_stop,
            memory_cleaner::memory_trim_process,
            memory_cleaner::memory_ignore_leak,
            memory_cleaner::memory_reset_ignored,
            memory_cleaner::memory_clear_history,
            memory_cleaner::memory_close_others,
            memory_cleaner::memory_diagnosis,
            memory_cleaner::memory_startup_list,
            memory_cleaner::memory_startup_set,
            memory_cleaner::memory_enable_compression,
            memory_cleaner::memory_forget_learned,
            pack_ops::quota_claude,
            pack_ops::quota_codex,
            pack_ops::quota_openrouter,
            usage_ops::usage_scan,
            usage_ops::usage_activity,
            usage_ops::usage_windows,
            usage_ops::usage_between,
            agent_pilot::pilot_run_check,
            agent_pilot::terminal_ports,
            agent_pilot::ssh_config_read,
            agent_pilot::ssh_public_keys,
            agent_pilot::env_secret_set,
            agent_pilot::env_secret_get_many,
            agent_pilot::env_secret_delete,
            user_vault::uvault_status,
            user_vault::uvault_unlock,
            user_vault::uvault_lock,
            user_vault::uvault_list,
            user_vault::uvault_save,
            user_vault::uvault_delete,
            user_vault::uvault_reveal,
            user_vault::uvault_totp,
            user_vault::uvault_setup,
            user_vault::uvault_change_secret,
            user_vault::uvault_set_minutes,
            user_vault::uvault_reset,
            widgets_ops::widget_list,
            widgets_ops::widget_load,
            widgets_ops::widget_folder,
            widgets_ops::widget_create_example,
            // UxPlay AirPlay receiver
            uxplay::uxplay_status,
            uxplay::uxplay_start,
            uxplay::uxplay_stop,
            uxplay::uxplay_sync_window,
            uxplay::uxplay_open_control_panel,
            uxplay::uxplay_capture,
            android_mirror::android_mirror_discover,
            android_mirror::android_mirror_start,
            android_mirror::android_mirror_sync,
            android_mirror::android_mirror_stop,
            android_mirror::android_mirror_capture,
            android_apps::android_apps_status,
            android_apps::android_apps_power_on,
            android_apps::android_apps_power_off,
            android_apps::android_apps_list,
            android_apps::android_apps_install,
            android_apps::android_apps_uninstall,
            android_apps::android_apps_pick,
            android_apps::android_apps_open,
            android_apps::android_apps_sync,
            android_apps::android_apps_close,
            android_apps::android_apps_key,
            android_apps::android_apps_launch,
            android_apps::android_apps_get_scrcpy,
            mirror_window::mirror_measure,
            note_images::note_image_save,
            spellcheck::spellcheck_word,
            spellcheck::spellcheck_add_word,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Maquina tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                app_handle.state::<std::sync::Arc<watchdog::Watchdog>>().closing();
                app_handle.state::<agent_chat::AgentChatManager>().shutdown();
                memory_cleaner::shutdown();
                app_handle.state::<android_mirror::AndroidMirror>().shutdown();
                app_handle.state::<android_apps::AndroidApps>().shutdown(app_handle);
                app_handle.state::<uxplay::UxPlayState>().shutdown();
                live_voice::shutdown(app_handle);
                voice::shutdown(app_handle);
                if let Some(team) = app_handle.try_state::<team::TeamState>() {
                    team.0.shutdown();
                }
                // With the background host the shells are meant to outlive the app
                let manager = app_handle.state::<PtyManager>();
                if ptyd::current_remote(&manager).is_none() {
                    manager.kill_all();
                }
            }
        });
}
