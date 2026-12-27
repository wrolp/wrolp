use super::*;

/// Split a group path on unescaped `/`, trimming each segment and dropping
/// empty ones. A literal slash inside a name is written `\/` and a literal
/// backslash `\\` — both kept in their canonical escaped form (mirrors
/// `splitGroupSegments` in `src/lib/connectionTree.ts`).
fn group_segments(raw: &str) -> Vec<String> {
  let mut out: Vec<String> = Vec::new();
  let mut cur = String::new();
  let mut chars = raw.chars().peekable();
  while let Some(ch) = chars.next() {
    if ch == '\\' {
      match chars.peek() {
        Some(&'/') | Some(&'\\') => {
          cur.push(ch);
          cur.push(chars.next().unwrap());
        }
        _ => cur.push(ch),
      }
      continue;
    }
    if ch == '/' {
      out.push(cur.trim().to_string());
      cur.clear();
      continue;
    }
    cur.push(ch);
  }
  out.push(cur.trim().to_string());
  out.into_iter().filter(|s| !s.is_empty()).collect()
}

/// Canonical group path, or `None` for "ungrouped". Mirrors the frontend's
/// `normalizeGroupPath` in `src/lib/connectionTree.ts` so both sides agree on
/// what "Prod / Asia" means (and on `\/` being part of a name, e.g. a subnet
/// group `192.168.1.0\/24`).
fn normalize_group_path(raw: &str) -> Option<String> {
  let segments = group_segments(raw);
  if segments.is_empty() {
    None
  } else {
    Some(segments.join("/"))
  }
}

/// The parent of a canonical group path, ignoring escaped `\/` inside a name:
/// `Prod/192.168.1.0\/24` → `Prod` (a naive `rsplit_once('/')` would return
/// `Prod/192.168.1.0\`). Mirrors `groupParentPath` in the frontend.
fn group_parent_path(path: &str) -> Option<String> {
  let mut last: Option<usize> = None;
  let mut escaped = false;
  for (i, ch) in path.char_indices() {
    if escaped {
      escaped = false;
      continue;
    }
    if ch == '\\' {
      escaped = true;
      continue;
    }
    if ch == '/' {
      last = Some(i);
    }
  }
  last.map(|i| path[..i].to_string())
}

#[tauri::command]
pub async fn list_connections(state: tauri::State<'_, AppState>) -> Result<String, String> {
  let connections = state.connections.lock().map_err(|e| e.to_string())?;
  let active_id = state
    .active_workspace_id
    .lock()
    .map_err(|e| e.to_string())?;
  let filtered: Vec<&ConnectionConfig> = connections
    .iter()
    .filter(|c| c.workspace_id.as_deref() == Some(&active_id))
    .collect();
  Ok(serde_json::to_string(&filtered).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub async fn save_connection(
  state: tauri::State<'_, AppState>,
  mut config: ConnectionConfig,
) -> Result<String, String> {
  {
    let mut connections = state.connections.lock().map_err(|e| e.to_string())?;
    let active_id = state
      .active_workspace_id
      .lock()
      .map_err(|e| e.to_string())?;
    // Auto-assign to the active workspace on save (both create and update).
    config.workspace_id = Some(active_id.clone());
    // Store the canonical path so "Prod / Asia" and "Prod//Asia" both persist
    // as "Prod/Asia". Empty means ungrouped.
    config.group = config
      .group
      .as_deref()
      .and_then(|g| normalize_group_path(g));
    let found = connections.iter_mut().find(|c| c.id == config.id);
    if let Some(existing) = found {
      *existing = config.clone();
    } else {
      connections.push(config.clone());
    }
  }

  persist_connections(&state).await?;
  Ok(serde_json::to_string(&config).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub async fn delete_connection(
  state: tauri::State<'_, AppState>,
  id: String,
) -> Result<bool, String> {
  let deleted = {
    let mut connections = state.connections.lock().map_err(|e| e.to_string())?;
    let len_before = connections.len();
    connections.retain(|c| c.id != id);
    connections.len() < len_before
  };

  if deleted {
    persist_connections(&state).await?;
    // The recency card joins against the live connection list, so the orphaned row
    // is already invisible; dropping it keeps the table from carrying rows nothing
    // can resolve. Best effort — a DB hiccup must not fail a confirmed delete.
    connection_recents::forget_recent(&state, &id).await;
  }

  Ok(deleted)
}

/// Reorder connections by the given ordered list of IDs.
/// Optionally update the `group` field for specific connections
/// (used when dragging a connection into a different group).
#[tauri::command]
pub async fn reorder_connections(
  state: tauri::State<'_, AppState>,
  ordered_ids: Vec<String>,
  group_updates: Option<std::collections::HashMap<String, String>>,
) -> Result<bool, String> {
  {
    let mut connections = state.connections.lock().map_err(|e| e.to_string())?;

    // Apply group overrides (empty string = ungrouped / None), normalized the
    // same way as the path tree.
    if let Some(ref updates) = group_updates {
      for conn in connections.iter_mut() {
        if let Some(new_group) = updates.get(&conn.id) {
          conn.group = normalize_group_path(new_group);
        }
      }
    }

    // Matched ids first in the requested order; anything not listed keeps its
    // relative order behind them instead of being sorted with a sentinel key —
    // connections of other workspaces are never shuffled among themselves.
    let order_map: std::collections::HashMap<String, usize> = ordered_ids
      .iter()
      .cloned()
      .enumerate()
      .map(|(i, id)| (id, i))
      .collect();
    let mut drained = std::mem::take(&mut *connections);
    let (mut matched, unmatched): (Vec<ConnectionConfig>, Vec<ConnectionConfig>) = drained
      .drain(..)
      .partition(|c| order_map.contains_key(&c.id));
    matched.sort_by_key(|c| order_map[&c.id]);
    connections.extend(matched);
    connections.extend(unmatched);
  }

  // Persist
  persist_connections(&state).await?;

  Ok(true)
}

// ==================== Explicit groups (empty groups, independent order) ====================

/// The active workspace's explicitly declared group paths, in list order. The
/// order is also the sibling display order (see `buildConnectionTree`), so an
/// empty group exists only by being in this list.
#[tauri::command]
pub async fn list_groups(state: tauri::State<'_, AppState>) -> Result<Vec<String>, String> {
  let groups = state.groups.lock().map_err(|e| e.to_string())?;
  let active_id = state
    .active_workspace_id
    .lock()
    .map_err(|e| e.to_string())?;
  Ok(
    groups
      .iter()
      .filter(|g| g.workspace_id == *active_id)
      .map(|g| g.path.clone())
      .collect(),
  )
}

/// Does `path` already exist as a group in `workspace_id` — either declared in
/// the explicit list or implied by a connection's group path (including
/// descendants, since a group exists as soon as something lives below it)?
fn group_path_taken(
  connections: &[ConnectionConfig],
  groups: &[GroupInfo],
  workspace_id: &str,
  path: &str,
) -> bool {
  let prefix = format!("{}/", path);
  let declared = groups
    .iter()
    .any(|g| g.workspace_id == workspace_id && (g.path == path || g.path.starts_with(&prefix)));
  declared
    || connections.iter().any(|c| {
      if c.workspace_id.as_deref() != Some(workspace_id) {
        return false;
      }
      match c.group.as_deref().and_then(|g| normalize_group_path(g)) {
        Some(group) => group == path || group.starts_with(&prefix),
        None => false,
      }
    })
}

/// Declare an (initially empty) group. Refused with `group_path_exists` when a
/// group with that path is already there.
#[tauri::command]
pub async fn create_group(state: tauri::State<'_, AppState>, path: String) -> Result<bool, String> {
  let path = normalize_group_path(&path).ok_or_else(|| "group_path_empty".to_string())?;
  {
    let connections = state.connections.lock().map_err(|e| e.to_string())?;
    let mut groups = state.groups.lock().map_err(|e| e.to_string())?;
    let active_id = state
      .active_workspace_id
      .lock()
      .map_err(|e| e.to_string())?
      .clone();
    if group_path_taken(&connections, &groups, &active_id, &path) {
      return Err("group_path_exists".to_string());
    }
    groups.push(GroupInfo {
      path,
      workspace_id: active_id,
    });
  }
  persist_connections(&state).await?;
  Ok(true)
}

/// Replace the active workspace's declared group list with `ordered_paths`
/// (normalized and deduplicated). A sibling reorder drag sends this: the list
/// order is what makes the group order independent of the connection order.
#[tauri::command]
pub async fn reorder_groups(
  state: tauri::State<'_, AppState>,
  ordered_paths: Vec<String>,
) -> Result<bool, String> {
  {
    let mut groups = state.groups.lock().map_err(|e| e.to_string())?;
    let active_id = state
      .active_workspace_id
      .lock()
      .map_err(|e| e.to_string())?
      .clone();
    let mut seen = std::collections::HashSet::new();
    let mut next: Vec<GroupInfo> = Vec::new();
    for raw in ordered_paths {
      let Some(path) = normalize_group_path(&raw) else {
        continue;
      };
      if seen.insert(path.clone()) {
        next.push(GroupInfo {
          path,
          workspace_id: active_id.clone(),
        });
      }
    }
    groups.retain(|g| g.workspace_id != active_id);
    groups.extend(next);
  }
  persist_connections(&state).await?;
  Ok(true)
}

// ==================== Workspace management ====================

#[tauri::command]
pub async fn list_workspaces(state: tauri::State<'_, AppState>) -> Result<String, String> {
  let workspaces = state.workspaces.lock().map_err(|e| e.to_string())?;
  let active_id = state
    .active_workspace_id
    .lock()
    .map_err(|e| e.to_string())?;
  serde_json::to_string(&serde_json::json!({
    "workspaces": &*workspaces,
    "activeWorkspaceId": &*active_id,
  }))
  .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn create_workspace(
  state: tauri::State<'_, AppState>,
  name: String,
) -> Result<String, String> {
  let id = uuid::Uuid::new_v4().to_string();
  let ws = crate::ssh_session::WorkspaceInfo {
    id: id.clone(),
    name: name.clone(),
    created_at: chrono::Utc::now().to_rfc3339(),
  };
  {
    let mut workspaces = state.workspaces.lock().map_err(|e| e.to_string())?;
    workspaces.push(ws);
  }
  persist_connections(&state).await?;
  Ok(id)
}

#[tauri::command]
pub async fn delete_workspace(
  state: tauri::State<'_, AppState>,
  workspace_id: String,
) -> Result<bool, String> {
  if workspace_id == "default" {
    return Err("Cannot delete the default workspace".to_string());
  }
  {
    // Global lock order: connections → groups → workspaces → active_workspace_id.
    // Taking them in this order (the same order as `persist_connections`)
    // prevents an ABBA deadlock with a concurrent save.
    let mut connections = state.connections.lock().map_err(|e| e.to_string())?;
    connections.retain(|c| c.workspace_id.as_deref() != Some(&workspace_id));
    // The workspace's declared groups go with it — they belong to no one else.
    let mut groups = state.groups.lock().map_err(|e| e.to_string())?;
    groups.retain(|g| g.workspace_id != workspace_id);
    // Remove the workspace itself.
    let mut workspaces = state.workspaces.lock().map_err(|e| e.to_string())?;
    workspaces.retain(|w| w.id != workspace_id);
    // If we deleted the active workspace, switch to default.
    let mut active_id = state
      .active_workspace_id
      .lock()
      .map_err(|e| e.to_string())?;
    if *active_id == workspace_id {
      *active_id = "default".to_string();
    }
  }
  // Local terminals belong to the workspace as well. Leaving them behind would
  // orphan entries that no workspace can ever show again.
  {
    let mut terminals = state.local_terminals.lock().map_err(|e| e.to_string())?;
    terminals.retain(|t| crate::ssh_session::local_entry_workspace(t) != workspace_id.as_str());
    let mut local_groups = state
      .local_terminal_groups
      .lock()
      .map_err(|e| e.to_string())?;
    local_groups.retain(|g| g.workspace_id != workspace_id);
  }
  persist_connections(&state).await?;
  persist_local_terminals(&state).await?;
  persist_local_terminal_groups(&state).await?;
  Ok(true)
}

#[tauri::command]
pub async fn rename_workspace(
  state: tauri::State<'_, AppState>,
  workspace_id: String,
  name: String,
) -> Result<bool, String> {
  {
    let mut workspaces = state.workspaces.lock().map_err(|e| e.to_string())?;
    if let Some(w) = workspaces.iter_mut().find(|w| w.id == workspace_id) {
      w.name = name;
    }
  }
  persist_connections(&state).await?;
  Ok(true)
}

#[tauri::command]
pub async fn switch_workspace(
  state: tauri::State<'_, AppState>,
  workspace_id: String,
) -> Result<bool, String> {
  {
    let mut active_id = state
      .active_workspace_id
      .lock()
      .map_err(|e| e.to_string())?;
    *active_id = workspace_id;
  }
  persist_connections(&state).await?;
  Ok(true)
}

/// Get the saved local terminal entries that belong to the active workspace.
///
/// Local terminals are workspace-scoped exactly like connections: switching
/// workspaces must not show (or let you edit) another workspace's entries.
#[tauri::command]
pub async fn get_local_terminals(
  state: tauri::State<'_, AppState>,
) -> Result<Vec<LocalTerminalEntry>, String> {
  let active_id = state
    .active_workspace_id
    .lock()
    .map_err(|e| e.to_string())?
    .clone();
  let entries = state.local_terminals.lock().map_err(|e| e.to_string())?;
  Ok(
    entries
      .iter()
      .filter(|e| crate::ssh_session::local_entry_workspace(e) == active_id)
      .cloned()
      .collect(),
  )
}

/// Replace the ACTIVE workspace's local terminal entries with the given list.
///
/// The caller only ever sees its own workspace's entries (see
/// `get_local_terminals`), so a replace here must not wipe the other
/// workspaces' rows — they are kept and merged back before writing.
#[tauri::command]
pub async fn save_local_terminals(
  state: tauri::State<'_, AppState>,
  entries: Vec<LocalTerminalEntry>,
) -> Result<bool, String> {
  let active_id = state
    .active_workspace_id
    .lock()
    .map_err(|e| e.to_string())?
    .clone();
  {
    let mut store = state.local_terminals.lock().map_err(|e| e.to_string())?;
    // Drop this workspace's previous rows, keep every other workspace's.
    store.retain(|t| crate::ssh_session::local_entry_workspace(t) != active_id);
    let mut incoming = entries;
    for entry in &mut incoming {
      entry.workspace_id = Some(active_id.clone());
      entry.group = entry.group.as_deref().and_then(|g| normalize_group_path(g));
    }
    store.extend(incoming);
  }
  persist_local_terminals(&state).await?;
  Ok(true)
}

/// Write the whole local-terminal store (all workspaces) to
/// `local_terminals.json`. Shared by save and workspace deletion.
async fn persist_local_terminals(state: &AppState) -> Result<(), String> {
  let entries = {
    let store = state.local_terminals.lock().map_err(|e| e.to_string())?;
    store.clone()
  };
  let path = data_dir_for(state.base_dir.as_deref())
    .map(|p| p.join("local_terminals.json"))
    .or_else(crate::ssh_session::get_local_terminals_path);
  if let Some(ref path) = path {
    if let Some(parent) = path.parent() {
      let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_string_pretty(&entries).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())?;
  }
  Ok(())
}

/// Write the local-terminal group declarations to `local_terminal_groups.json`.
async fn persist_local_terminal_groups(state: &AppState) -> Result<(), String> {
  let groups = {
    let store = state
      .local_terminal_groups
      .lock()
      .map_err(|e| e.to_string())?;
    store.clone()
  };
  let path = data_dir_for(state.base_dir.as_deref())
    .map(|p| p.join("local_terminal_groups.json"))
    .or_else(crate::ssh_session::get_local_terminal_groups_path);
  if let Some(ref path) = path {
    if let Some(parent) = path.parent() {
      let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_string_pretty(&groups).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())?;
  }
  Ok(())
}

/// Does `path` already exist among the active workspace's local-terminal
/// groups, either declared or implied by an entry's group path?
fn local_group_path_taken(
  entries: &[LocalTerminalEntry],
  groups: &[GroupInfo],
  workspace_id: &str,
  path: &str,
) -> bool {
  let prefix = format!("{}/", path);
  let declared = groups
    .iter()
    .any(|g| g.workspace_id == workspace_id && (g.path == path || g.path.starts_with(&prefix)));
  declared
    || entries.iter().any(|entry| {
      if crate::ssh_session::local_entry_workspace(entry) != workspace_id {
        return false;
      }
      match entry.group.as_deref().and_then(|g| normalize_group_path(g)) {
        Some(group) => group == path || group.starts_with(&prefix),
        None => false,
      }
    })
}

/// Declared local-terminal group paths for the active workspace, in list order.
#[tauri::command]
pub async fn list_local_terminal_groups(
  state: tauri::State<'_, AppState>,
) -> Result<Vec<String>, String> {
  let active_id = state
    .active_workspace_id
    .lock()
    .map_err(|e| e.to_string())?
    .clone();
  let groups = state
    .local_terminal_groups
    .lock()
    .map_err(|e| e.to_string())?;
  Ok(
    groups
      .iter()
      .filter(|g| g.workspace_id == active_id)
      .map(|g| g.path.clone())
      .collect(),
  )
}

/// Declare an empty local-terminal group in the active workspace.
#[tauri::command]
pub async fn create_local_terminal_group(
  state: tauri::State<'_, AppState>,
  path: String,
) -> Result<bool, String> {
  let path = normalize_group_path(&path).ok_or_else(|| "group_path_empty".to_string())?;
  let active_id = state
    .active_workspace_id
    .lock()
    .map_err(|e| e.to_string())?
    .clone();
  {
    let entries = state.local_terminals.lock().map_err(|e| e.to_string())?;
    let mut groups = state
      .local_terminal_groups
      .lock()
      .map_err(|e| e.to_string())?;
    if local_group_path_taken(&entries, &groups, &active_id, &path) {
      return Err("group_path_exists".to_string());
    }
    groups.push(GroupInfo {
      path,
      workspace_id: active_id,
    });
  }
  persist_local_terminal_groups(&state).await?;
  Ok(true)
}

/// Replace the active workspace's declared local-terminal groups with
/// `ordered_paths` (normalized and deduplicated).
#[tauri::command]
pub async fn reorder_local_terminal_groups(
  state: tauri::State<'_, AppState>,
  ordered_paths: Vec<String>,
) -> Result<bool, String> {
  let active_id = state
    .active_workspace_id
    .lock()
    .map_err(|e| e.to_string())?
    .clone();
  {
    let mut groups = state
      .local_terminal_groups
      .lock()
      .map_err(|e| e.to_string())?;
    let mut seen = std::collections::HashSet::new();
    let mut next: Vec<GroupInfo> = Vec::new();
    for raw in ordered_paths {
      let Some(path) = normalize_group_path(&raw) else {
        continue;
      };
      if seen.insert(path.clone()) {
        next.push(GroupInfo {
          path,
          workspace_id: active_id.clone(),
        });
      }
    }
    groups.retain(|g| g.workspace_id != active_id);
    groups.extend(next);
  }
  persist_local_terminal_groups(&state).await?;
  Ok(true)
}

/// Rename a local-terminal group subtree in the active workspace.
#[tauri::command]
pub async fn rename_local_terminal_group(
  state: tauri::State<'_, AppState>,
  old_name: String,
  new_name: String,
) -> Result<bool, String> {
  let old_path = normalize_group_path(&old_name).ok_or_else(|| "group_path_empty".to_string())?;
  let new_path = normalize_group_path(&new_name).ok_or_else(|| "group_path_empty".to_string())?;
  if old_path == new_path {
    return Ok(false);
  }
  let active_id = state
    .active_workspace_id
    .lock()
    .map_err(|e| e.to_string())?
    .clone();
  let changed = {
    let mut entries = state.local_terminals.lock().map_err(|e| e.to_string())?;
    let mut groups = state
      .local_terminal_groups
      .lock()
      .map_err(|e| e.to_string())?;
    let old_prefix = format!("{}/", old_path);
    let new_prefix = format!("{}/", new_path);
    let conflict_entries = entries.iter().any(|entry| {
      if crate::ssh_session::local_entry_workspace(entry) != active_id {
        return false;
      }
      let Some(group) = entry.group.as_deref().and_then(|g| normalize_group_path(g)) else {
        return false;
      };
      if group == old_path || group.starts_with(&old_prefix) {
        return false;
      }
      group == new_path || group.starts_with(&new_prefix)
    });
    let conflict_groups = groups.iter().any(|g| {
      g.workspace_id == active_id
        && g.path != old_path
        && !g.path.starts_with(&old_prefix)
        && (g.path == new_path || g.path.starts_with(&new_prefix))
    });
    if conflict_entries || conflict_groups {
      return Err("group_path_exists".to_string());
    }
    let mut any = false;
    for entry in entries.iter_mut() {
      if crate::ssh_session::local_entry_workspace(entry) != active_id {
        continue;
      }
      let Some(group) = entry.group.as_deref().and_then(|g| normalize_group_path(g)) else {
        continue;
      };
      if group == old_path {
        entry.group = Some(new_path.clone());
        any = true;
      } else if let Some(suffix) = group.strip_prefix(&old_prefix) {
        entry.group = Some(format!("{}/{}", new_path, suffix));
        any = true;
      }
    }
    for group in groups.iter_mut() {
      if group.workspace_id != active_id {
        continue;
      }
      if group.path == old_path {
        group.path = new_path.clone();
        any = true;
      } else if let Some(suffix) = group.path.strip_prefix(&old_prefix) {
        group.path = format!("{}/{}", new_path, suffix);
        any = true;
      }
    }
    any
  };
  if changed {
    persist_local_terminals(&state).await?;
    persist_local_terminal_groups(&state).await?;
  }
  Ok(changed)
}

/// Delete a local-terminal group subtree: entries move up to its parent and
/// descendant paths lose the deleted prefix. Scoped to the active workspace.
#[tauri::command]
pub async fn delete_local_terminal_group(
  state: tauri::State<'_, AppState>,
  group_name: String,
) -> Result<bool, String> {
  let deleted_path =
    normalize_group_path(&group_name).ok_or_else(|| "group_path_empty".to_string())?;
  let parent = group_parent_path(&deleted_path);
  let prefix = format!("{}/", deleted_path);
  let active_id = state
    .active_workspace_id
    .lock()
    .map_err(|e| e.to_string())?
    .clone();
  let changed = {
    let mut entries = state.local_terminals.lock().map_err(|e| e.to_string())?;
    let mut groups = state
      .local_terminal_groups
      .lock()
      .map_err(|e| e.to_string())?;
    let mut any = false;
    for entry in entries.iter_mut() {
      if crate::ssh_session::local_entry_workspace(entry) != active_id {
        continue;
      }
      let Some(group) = entry.group.as_deref().and_then(|g| normalize_group_path(g)) else {
        continue;
      };
      if group == deleted_path {
        entry.group = parent.clone();
        any = true;
      } else if let Some(suffix) = group.strip_prefix(&prefix) {
        entry.group = match &parent {
          Some(p) => Some(format!("{}/{}", p, suffix)),
          None => Some(suffix.to_string()),
        };
        any = true;
      }
    }
    for group in groups.iter_mut() {
      if group.workspace_id != active_id {
        continue;
      }
      if let Some(suffix) = group.path.strip_prefix(&prefix) {
        group.path = match &parent {
          Some(p) => format!("{}/{}", p, suffix),
          None => suffix.to_string(),
        };
        any = true;
      }
    }
    let before = groups.len();
    groups.retain(|g| !(g.workspace_id == active_id && g.path == deleted_path));
    if groups.len() < before {
      any = true;
    }
    any
  };
  if changed {
    persist_local_terminals(&state).await?;
    persist_local_terminal_groups(&state).await?;
  }
  Ok(changed)
}

/// Rename a group subtree: every connection whose path is `old_name` or sits
/// below it gets the prefix swapped to `new_name`. Scoped to the active
/// workspace. A destination that already belongs to another group is refused
/// instead of silently merged.
#[tauri::command]
pub async fn rename_group(
  state: tauri::State<'_, AppState>,
  old_name: String,
  new_name: String,
) -> Result<bool, String> {
  let old_path = normalize_group_path(&old_name).ok_or_else(|| "group_path_empty".to_string())?;
  let new_path = normalize_group_path(&new_name).ok_or_else(|| "group_path_empty".to_string())?;
  if old_path == new_path {
    return Ok(false);
  }

  let changed = {
    let mut connections = state.connections.lock().map_err(|e| e.to_string())?;
    let mut groups = state.groups.lock().map_err(|e| e.to_string())?;
    let active_id = state
      .active_workspace_id
      .lock()
      .map_err(|e| e.to_string())?
      .clone();
    let old_prefix = format!("{}/", old_path);
    let new_prefix = format!("{}/", new_path);

    let conflict_conns = connections.iter().any(|conn| {
      if conn.workspace_id.as_deref() != Some(active_id.as_str()) {
        return false;
      }
      let Some(group) = conn.group.as_deref().and_then(|g| normalize_group_path(g)) else {
        return false;
      };
      if group == old_path || group.starts_with(&old_prefix) {
        return false;
      }
      group == new_path || group.starts_with(&new_prefix)
    });
    // An empty declared group can collide too: it has no connection to notice.
    let conflict_groups = groups.iter().any(|g| {
      g.workspace_id == active_id
        && g.path != old_path
        && !g.path.starts_with(&old_prefix)
        && (g.path == new_path || g.path.starts_with(&new_prefix))
    });
    if conflict_conns || conflict_groups {
      return Err("group_path_exists".to_string());
    }

    let mut any = false;
    for conn in connections.iter_mut() {
      if conn.workspace_id.as_deref() != Some(active_id.as_str()) {
        continue;
      }
      let Some(group) = conn.group.as_deref().and_then(|g| normalize_group_path(g)) else {
        continue;
      };
      if group == old_path {
        conn.group = Some(new_path.clone());
        any = true;
      } else if let Some(suffix) = group.strip_prefix(&old_prefix) {
        conn.group = Some(format!("{}/{}", new_path, suffix));
        any = true;
      }
    }
    // The declared list follows the same rewrite: an empty group under the old
    // path would otherwise become an orphan header nothing can reach.
    for group in groups.iter_mut() {
      if group.workspace_id != active_id {
        continue;
      }
      if group.path == old_path {
        group.path = new_path.clone();
        any = true;
      } else if let Some(suffix) = group.path.strip_prefix(&old_prefix) {
        group.path = format!("{}/{}", new_path, suffix);
        any = true;
      }
    }
    any
  };

  if changed {
    persist_connections(&state).await?;
  }
  Ok(changed)
}

/// Delete a group subtree: its direct connections move up to the parent group
/// (top-level becomes ungrouped), and descendant paths lose the deleted prefix
/// so they become children of that same parent. Scoped to the active workspace.
#[tauri::command]
pub async fn delete_group(
  state: tauri::State<'_, AppState>,
  group_name: String,
) -> Result<bool, String> {
  let deleted_path =
    normalize_group_path(&group_name).ok_or_else(|| "group_path_empty".to_string())?;
  let parent = group_parent_path(&deleted_path);
  let prefix = format!("{}/", deleted_path);

  let changed = {
    let mut connections = state.connections.lock().map_err(|e| e.to_string())?;
    let mut groups = state.groups.lock().map_err(|e| e.to_string())?;
    let active_id = state
      .active_workspace_id
      .lock()
      .map_err(|e| e.to_string())?
      .clone();
    let mut any = false;
    for conn in connections.iter_mut() {
      if conn.workspace_id.as_deref() != Some(active_id.as_str()) {
        continue;
      }
      let Some(group) = conn.group.as_deref().and_then(|g| normalize_group_path(g)) else {
        continue;
      };
      if group == deleted_path {
        conn.group = parent.clone();
        any = true;
      } else if let Some(suffix) = group.strip_prefix(&prefix) {
        conn.group = match &parent {
          Some(p) => Some(format!("{}/{}", p, suffix)),
          None => Some(suffix.to_string()),
        };
        any = true;
      }
    }
    // Declared groups follow the same remap (empty ones included): children lose
    // the deleted prefix, the deleted path itself is dropped.
    for group in groups.iter_mut() {
      if group.workspace_id != active_id {
        continue;
      }
      if let Some(suffix) = group.path.strip_prefix(&prefix) {
        group.path = match &parent {
          Some(p) => format!("{}/{}", p, suffix),
          None => suffix.to_string(),
        };
        any = true;
      }
    }
    let before = groups.len();
    groups.retain(|g| !(g.workspace_id == active_id && g.path == deleted_path));
    if groups.len() < before {
      any = true;
    }
    any
  };

  if changed {
    persist_connections(&state).await?;
  }
  Ok(changed)
}
