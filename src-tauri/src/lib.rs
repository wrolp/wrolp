#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ai;
mod ai_session_file;
// `pub` so the developer-only `ipmi_sim` binary can reuse the wire format.
pub mod bmc_ipmi;
mod cmd_fs;
mod command_usage;
mod spice_audio;
pub mod spice_client;
pub mod spice_quic;
mod spice_smartcard;
mod spice_usb;
mod spice_webdav;
pub mod vnc_rfb;
// `commands`/`db`/`ssh_session` are `pub` so `src-tauri/tests/` integration
// tests can drive the `#[tauri::command]` handlers via `tauri::test`.
pub mod commands;
mod data_root;
pub mod db;
mod docker_analysis;
mod docker_fs;
mod docker_host;
mod ftp_fs;
mod git;
mod git_host;
mod helm;
mod host_analysis;
mod host_commands;
mod host_history;
mod host_identity;
mod k8s_forward;
mod k8s_fs;
mod k8s_host;
mod local_fs;
mod modem;
mod rec_file;
mod remote_fs;
pub mod ssh_session;
#[cfg(test)]
mod tests;
mod tftp_proto;
mod tray;
mod vault;
#[cfg(windows)]
mod webview_drop;
mod win_proc;
mod wsl_fs;

use ssh_session::AppState;
use tauri::generate_handler;
use tauri::Manager;

/// Install the `log` facade on stderr.
///
/// The backend calls `eprintln!` everywhere but never set a logger, so every
/// `russh` `warn!`/`error!` (dropped keepalives, channel/socket errors) was
/// silently thrown away — previous SSH stalls therefore left no trace at all.
/// Level comes from `WROLP_LOG` (`off`/`error`/`warn`/`info`/`debug`/`trace`)
/// and defaults to `warn` so only real problems show up.
fn init_logging() {
  use simplelog::{Config, LevelFilter, SimpleLogger};

  let level = match std::env::var("WROLP_LOG")
    .unwrap_or_default()
    .trim()
    .to_ascii_lowercase()
    .as_str()
  {
    "off" => LevelFilter::Off,
    "error" => LevelFilter::Error,
    "info" => LevelFilter::Info,
    "debug" => LevelFilter::Debug,
    "trace" => LevelFilter::Trace,
    _ => LevelFilter::Warn,
  };

  let _ = SimpleLogger::init(level, Config::default());
}

pub fn run() {
  init_logging();
  let app = tauri::Builder::default()
    // Must be registered before every other plugin: the plugin exits a second
    // process from its `setup` hook, which Tauri runs before ours — so the
    // duplicate never reaches DB init / connections.json / vault.key.
    .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
      if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
      } else if let Some(config) = app.config().app.windows.first().cloned() {
        // The main window is declared in `tauri.conf.json` (label defaults to
        // "main"), and no other code creates windows, so reuse that same config
        // via `from_config` instead of duplicating its attributes here.
        if let Ok(window) =
          tauri::WebviewWindowBuilder::from_config(app, &config).and_then(|w| w.build())
        {
          let _ = window.show();
          let _ = window.set_focus();
        }
      }
    }))
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_shell::init())
    .plugin(tauri_plugin_updater::Builder::new().build())
    .setup(|app| {
      // Initialize SQLite database. The data directory may be relocated via
      // Settings (anchor `data_root.json` in the default config dir); resolve
      // it once here and bind AppState to the effective root so every
      // on-disk artifact (db, connections, recordings, ...) follows it.
      let data_dir = data_root::resolve_data_root();
      let db_conn = db::init_db(&data_dir).unwrap_or_else(|e| {
        eprintln!("[db] init failed: {}, using in-memory fallback", e);
        // Fallback: try in-memory database so app still runs
        let conn = rusqlite::Connection::open_in_memory().expect("Failed to open in-memory SQLite");
        conn.execute_batch(include_str!("schema.sql")).ok();
        std::sync::Arc::new(std::sync::Mutex::new(conn))
      });

      let state = AppState::new_with_base(db_conn, Some(data_dir.clone()));
      app.manage(state);
      // Git panel state (repository locks, cancellation flags, local CLI cache).
      // Deliberately separate from AppState: nothing else constructs that struct.
      app.manage(git_host::GitState::default());
      // Float windows: the scrollback hand-over buffer and the label → session map.
      app.manage(commands::FloatState::default());

      // Spawn periodic recording flush task (every 5 seconds)
      {
        let app_handle = app.handle().clone();
        tauri::async_runtime::spawn(async move {
          let mut interval = tokio::time::interval(std::time::Duration::from_secs(5));
          loop {
            interval.tick().await;
            if let Some(app_state) = app_handle.try_state::<AppState>() {
              commands::flush_all_recordings(&app_state);
            }
          }
        });
      }

      // System tray: window actions, open sessions and recent items. A failure
      // must not abort startup — the app works without it — but it must be
      // recorded so the close handler below quits instead of hiding the window
      // with no icon left to bring it back.
      if let Err(e) = tray::init(app.handle()) {
        eprintln!("[tray] init failed: {e}");
        if let Some(state) = app.try_state::<AppState>() {
          state
            .tray_visible
            .store(false, std::sync::atomic::Ordering::Relaxed);
        }
      }

      // Restore window position/size from saved config before showing
      if let Some(window) = app.get_webview_window("main") {
        // The close button is configurable: hide to tray (the shipped default —
        // keeps live sessions alive and reachable from the tray menu) or quit
        // outright. Both the choice and whether an icon exists live in
        // `AppState` (the setting is frontend-owned, so it is pushed there on
        // mount and on change); they are read at click time, so a change takes
        // effect without a restart. Hiding is only ever allowed while the icon
        // is actually shown — a hidden window with no icon has no way back.
        let window_clone = window.clone();
        // `app.handle()` borrows `app`; `.clone()` yields an owned, `'static`
        // handle the `on_window_event` closure can capture.
        let app_handle = app.handle().clone();
        window.on_window_event(move |event| {
          if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            let state = app_handle.try_state::<AppState>();
            let hide_to_tray = state
              .as_ref()
              .map(|s| s.close_to_tray.load(std::sync::atomic::Ordering::Relaxed))
              .unwrap_or(false)
              && state
                .as_ref()
                .map(|s| s.tray_visible.load(std::sync::atomic::Ordering::Relaxed))
                .unwrap_or(false);
            if hide_to_tray {
              api.prevent_close();
              let _ = window_clone.hide();
            }
            // Otherwise let the close go through — the app's only window
            // closes and the process exits.
          }
        });

        // Restore window geometry if saved. First verify the window rect
        // intersects any visible monitor; if it does not (e.g. it was on a
        // now-disconnected secondary display, or off-screen due to a DPI
        // offset), center the window instead, so it does not end up outside
        // the screen (a taskbar entry exists but nothing shows on the desktop).
        let config_path = Some(data_dir.join("window.json"));
        if let Some(ref path) = config_path {
          if let Ok(content) = std::fs::read_to_string(path) {
            if let Ok(config) = serde_json::from_str::<commands::WindowConfig>(&content) {
              if config.maximized {
                let _ = window.maximize();
              } else if config.x != i32::MAX {
                let w = if config.width > 0 {
                  config.width
                } else {
                  1200u32
                };
                let h = if config.height > 0 {
                  config.height
                } else {
                  800u32
                };
                let _ = window.set_size(tauri::PhysicalSize::new(w, h));
                let on_screen = window
                  .available_monitors()
                  .map(|monitors| {
                    monitors.iter().any(|m| {
                      let pos = m.position();
                      let size = m.size();
                      config.x < pos.x + size.width as i32
                        && config.x + w as i32 > pos.x
                        && config.y < pos.y + size.height as i32
                        && config.y + h as i32 > pos.y
                    })
                  })
                  .unwrap_or(false);
                if on_screen {
                  let _ = window.set_position(tauri::PhysicalPosition::new(config.x, config.y));
                } else {
                  let _ = window.center();
                }
              }
            }
          }
        }
        // Drag-and-drop: keep `dragDropEnabled: false` so HTML5 drag events work
        // in the WebView2 content; a drop's default action navigates to the
        // dropped file/folder, which we intercept here to recover the real
        // local path (the file panel then uploads it via the Rust walkdir path).
        #[cfg(windows)]
        {
          let app_handle = app.handle().clone();
          let _ = window.with_webview(move |platform| {
            webview_drop::init(&app_handle, platform);
          });
        }

        // Show the window (visible: false in tauri.conf.json), and make sure
        // it is unminimized and brought to the front.
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
      }

      Ok(())
    })
    .invoke_handler(generate_handler![
      commands::list_connections,
      commands::scan_network,
      commands::icmp_scan,
      commands::udp_scan,
      commands::save_connection,
      commands::delete_connection,
      commands::reorder_connections,
      commands::list_workspaces,
      commands::create_workspace,
      commands::delete_workspace,
      commands::rename_workspace,
      commands::switch_workspace,
      commands::rename_group,
      commands::list_groups,
      commands::create_group,
      commands::reorder_groups,
      commands::get_local_terminals,
      commands::save_local_terminals,
      commands::list_local_terminal_groups,
      commands::create_local_terminal_group,
      commands::reorder_local_terminal_groups,
      commands::rename_local_terminal_group,
      commands::delete_local_terminal_group,
      commands::delete_group,
      commands::record_connection_used,
      commands::record_local_terminal_used,
      commands::list_recent_connections,
      commands::forget_recent_entry,
      tray::sync_tray_menu,
      tray::quit_app,
      tray::set_close_to_tray,
      tray::set_tray_visible,
      commands::connect,
      commands::disconnect,
      commands::send_input,
      commands::resize_terminal,
      commands::poll_output,
      commands::list_serial_ports,
      commands::connect_serial,
      commands::serial_send_input,
      commands::detect_serial_baud,
      commands::modem_set_prefs,
      commands::modem_start_receive,
      commands::modem_start_send,
      commands::modem_cancel,
      commands::modem_status,
      commands::connect_telnet,
      commands::telnet_send_input,
      commands::connect_bmc,
      commands::bmc_send_input,
      commands::connect_vnc,
      commands::vnc_send_key,
      commands::vnc_send_pointer,
      commands::vnc_select_screen,
      commands::set_console_clipboard_sync,
      commands::set_console_clipboard_direction,
      commands::poll_video,
      commands::close_vnc,
      commands::connect_spice,
      commands::poll_spice_frame,
      commands::spice_diag_lines,
      commands::spice_input,
      commands::spice_paste_text,
      commands::spice_usb_list,
      commands::spice_usb_state,
      commands::spice_usb_attach,
      commands::spice_usb_detach,
      commands::read_clipboard_text,
      commands::close_spice,
      commands::save_console_screenshot,
      commands::open_local_shell,
      commands::local_send_input,
      commands::local_resize,
      commands::local_close,
      commands::get_local_shell_dirs,
      commands::clear_local_shell_dirs,
      commands::list_wsl_distros,
      commands::list_files,
      commands::download_file,
      commands::download_directory,
      commands::read_file_content,
      commands::write_file_content,
      commands::sudo_write_file,
      commands::upload_file,
      commands::upload_local_dir,
      commands::upload_file_bytes,
      commands::upload_start,
      commands::upload_batch_start,
      commands::upload_batch_end,
      commands::target_upload_start,
      commands::upload_chunk,
      commands::upload_end,
      commands::file_exists,
      commands::get_clipboard_files,
      commands::list_local_drives,
      commands::create_directory,
      commands::rename_file,
      commands::chmod_file,
      commands::delete_file,
      commands::switch_sftp_user,
      commands::revert_sftp_user,
      commands::get_sftp_user,
      commands::pause_transfer,
      commands::resume_transfer,
      commands::cancel_transfer,
      commands::poll_working_dir,
      commands::target_list_files,
      commands::target_file_exists,
      commands::target_create_directory,
      commands::target_rename_file,
      commands::target_chmod_file,
      commands::target_delete_file,
      commands::target_read_file,
      commands::target_write_file,
      commands::target_download_file,
      commands::target_download_directory,
      commands::target_upload_file,
      commands::target_upload_file_bytes,
      commands::target_upload_local_dir,
      commands::target_copy_file,
      commands::target_path_exists,
      commands::list_docker_containers,
      commands::list_docker_images,
      commands::remove_docker_image,
      commands::export_docker_image,
      commands::export_docker_image_to_host,
      commands::probe_local_docker,
      commands::save_window_config,
      commands::load_window_config,
      commands::save_layout,
      commands::load_layout,
      commands::list_sessions,
      commands::get_session_events,
      commands::delete_session,
      commands::delete_all_sessions,
      commands::reveal_session_file,
      commands::export_legacy_sessions,
      commands::rescan_recording_files,
      commands::export_session_cast,
      commands::rename_session,
      commands::extract_commands,
      commands::commit_command,
      commands::record_command_history,
      commands::list_command_history,
      commands::delete_command_history,
      commands::save_command_usage,
      commands::get_command_usage,
      commands::list_command_usage,
      commands::clear_command_usage,
      commands::fetch_command_usage,
      commands::collect_host_commands,
      commands::list_host_commands,
      commands::clear_host_commands,
      commands::list_command_sets,
      commands::save_command_set,
      commands::delete_command_set,
      commands::list_command_snippets,
      commands::save_command_snippet,
      commands::delete_command_snippet,
      commands::reorder_command_snippets,
      commands::reset_command_snippet_order,
      commands::list_global_variables,
      commands::save_global_variable,
      commands::delete_global_variable,
      commands::list_ai_prompt_templates,
      commands::save_ai_prompt_template,
      commands::delete_ai_prompt_template,
      commands::list_hidden_builtin_templates,
      commands::hide_builtin_template,
      commands::restore_builtin_template,
      commands::get_auto_record,
      commands::set_auto_record,
      commands::get_keepalive,
      commands::set_keepalive,
      commands::get_data_root,
      commands::set_data_root,
      commands::get_key_follow_option,
      commands::set_key_follow_option,
      commands::get_db_stats,
      commands::vacuum_database,
      commands::set_recording_enabled,
      commands::get_recording_enabled,
      commands::analyze_host,
      commands::analyze_docker_container,
      commands::docker_container_logs,
      commands::restart_docker_container,
      commands::stop_docker_container,
      commands::start_docker_container,
      commands::remove_docker_container,
      commands::docker_logs_stream_start,
      commands::poll_docker_logs,
      commands::stop_docker_logs_stream,
      commands::open_local_docker_shell,
      commands::k8s_list_contexts,
      commands::k8s_list_namespaces,
      commands::k8s_list_resources,
      commands::k8s_server_version,
      commands::k8s_resource_yaml,
      commands::k8s_pod_logs,
      commands::k8s_delete_resource,
      commands::k8s_scale_resource,
      commands::k8s_restart_workload,
      commands::k8s_stop_workload,
      commands::k8s_start_workload,
      commands::k8s_apply_yaml,
      commands::k8s_pod_exec_command,
      commands::k8s_pod_shell,
      commands::k8s_pod_debug_command,
      commands::k8s_port_forward_start,
      commands::k8s_list_port_forwards,
      commands::k8s_stop_port_forward,
      commands::k8s_logs_stream_start,
      commands::poll_k8s_logs,
      commands::stop_k8s_logs_stream,
      commands::list_k8s_forward_rules,
      commands::save_k8s_forward_rule,
      commands::delete_k8s_forward_rule,
      commands::helm_probe,
      commands::helm_list_releases,
      commands::helm_release_values,
      commands::helm_release_history,
      commands::helm_rollback,
      commands::helm_uninstall,
      commands::helm_upgrade_install,
      commands::open_local_kubectl_shell,
      commands::open_local_kubectl_debug_shell,
      commands::git_probe,
      commands::git_repo_info,
      commands::git_status,
      commands::git_diff,
      commands::git_log,
      commands::git_commit_files,
      commands::git_branches,
      commands::git_remotes,
      commands::git_stage,
      commands::git_unstage,
      commands::git_discard,
      commands::git_commit,
      commands::git_branch_create,
      commands::git_branch_switch,
      commands::git_branch_delete,
      commands::git_abort,
      commands::git_conflicts,
      commands::git_conflict_file,
      commands::git_resolve,
      commands::git_remote_add,
      commands::git_remote_remove,
      commands::git_blame,
      commands::git_local_ignore,
      commands::git_scan_repos,
      commands::git_stash_list,
      commands::git_stash_push,
      commands::git_stash_entry,
      commands::git_init,
      commands::git_fetch,
      commands::git_pull,
      commands::git_push,
      commands::git_cancel,
      commands::git_clone,
      commands::git_staged_context,
      commands::open_float_window,
      commands::close_float_window,
      commands::float_scrollback_put,
      commands::float_scrollback_take,
      commands::float_context_put,
      commands::float_context_take,
      commands::focus_main_window,
      commands::command_help,
      commands::get_app_version,
      commands::open_config_dir,
      commands::load_ai_config,
      commands::save_ai_config,
      commands::encrypt_api_key,
      commands::decrypt_api_key,
      commands::list_ai_models,
      commands::ai_chat,
      commands::start_ai_chat_stream,
      commands::poll_ai_chunks,
      commands::cancel_ai_chat,
      commands::start_ai_agent,
      commands::confirm_ai_tool,
      commands::ai_ui_tool_result,
      commands::list_ai_sessions,
      commands::load_ai_session,
      commands::save_ai_session,
      commands::delete_ai_session,
      commands::rename_ai_session,
      commands::pin_ai_session,
      commands::write_text_file,
      commands::rebuild_ai_sessions,
      commands::start_tunnel,
      commands::stop_tunnel,
      commands::list_tunnels,
      commands::add_tunnel,
      commands::update_tunnel,
      commands::remove_tunnel,
      commands::connect_ftp,
      commands::disconnect_ftp,
      commands::start_ftp_server,
      commands::stop_ftp_server,
      commands::ftp_server_status,
      commands::start_http_server,
      commands::stop_http_server,
      commands::http_server_status,
      commands::http_generate_cert,
      commands::local_ip_addresses,
      commands::tftp_start,
      commands::tftp_cancel,
      commands::tftp_rows,
      commands::tftp_clear_rows,
      commands::start_tftp_server,
      commands::stop_tftp_server,
      commands::tftp_server_status,
    ])
    .build(tauri::generate_context!())
    .expect("error while building tauri application");

  // Flush + finalize in-memory recordings on the way out: the 5s flush task
  // dies with the async runtime, so without this the last events batch and the
  // `sessions` row of every still-open tab would be lost.
  app.run(|app_handle, event| {
    if let tauri::RunEvent::Exit = event {
      if let Some(state) = app_handle.try_state::<AppState>() {
        commands::finalize_all_recordings(&state);
      }
    }
  });
}
