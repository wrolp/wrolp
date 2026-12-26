# Wrolp Terminal User Guide

> Operations manual for operators/admins. This document describes the currently implemented features and how to use them — it does not cover unimplemented plans.
>
> For a project overview and build instructions, see the root `README.md`.

## Table of Contents

1. [Quick Start](#1-quick-start)
2. [Connection Management](#2-connection-management)
3. [SSH Terminal](#3-ssh-terminal)
4. [Telnet](#4-telnet)
5. [Serial Port (COM)](#5-serial-port-com)
6. [SSH Tunnels](#6-ssh-tunnels)
7. [Local Terminal](#7-local-terminal)
8. [SFTP File Management](#8-sftp-file-management)
9. [Remote File Editor](#9-remote-file-editor)
10. [Hex, Image & Document Previews](#10-hex-image--document-previews)
11. [Split Panes & Floating Windows](#11-split-panes--floating-windows)
12. [Session Recording](#12-session-recording)
13. [Command Sets](#13-command-sets)
14. [Floating Command Snippet List](#14-floating-command-snippet-list)
15. [Docker Containers & Logs](#15-docker-containers--logs)
16. [Host Analysis](#16-host-analysis)
17. [AI Assistant](#17-ai-assistant)
18. [Network Scan](#18-network-scan)
19. [Settings](#19-settings)
20. [Window, Tray & Updates](#20-window-tray--updates)
21. [Data & Security](#21-data--security)
22. [Terminal Completion, Usage Card & Input Shortcuts](#22-terminal-completion-usage-card--input-shortcuts)

---

## 1. Quick Start

### Installation

- **Windows**: download the `.msi` installer from the releases page and double-click to install (MSI is currently the only bundle target).
- **Linux / macOS**: build from source — see the "Build" section in `README`.

### First Launch

1. On launch you see the main window: connections list on the left, terminal area on the right, sessions/command-set/analysis panels at the bottom, and a custom titlebar on top.
2. Click **+** in the sidebar to add your first SSH connection (see [Connection Management](#2-connection-management)).
3. Double-click a connection (or right-click → **Connect**) to open a terminal session.

---

## 2. Connection Management

### Create / Edit a Connection

Click **+ New Connection** in the sidebar and fill in:

- **Name**: label shown in the connection list.
- **Host / Port / Username**: target. Port defaults to 22.
- **Auth method**: `Password` or `Private key`.
  - Private key: click **Browse** to pick a key file; an optional **passphrase** can be set.
  - Password: toggle **Show/Hide password**.
- **Startup directory**: optional, e.g. `/var/www` — the shell auto-`cd`s here after connect.
- **Group**: pick an existing group or **+ New group…**; leave empty for "Ungrouped".
- **Notes / Description**: optional.

### Connection List Actions

- **Connect**: double-click, or right-click → **Connect**.
- **Split open**: right-click → **Split Right** / **Split Down** to open the terminal in a new split pane.
- **Edit / Delete**: via the right-click menu. Deletions use an in-app confirmation dialog (not the browser `confirm`).
- **Group management**: groups support drag-to-reorder, rename, and delete; deleting a group moves its connections into "Ungrouped".
- **Drag to reorder**: drag a connection to reorder or move it across groups.

---

## 3. SSH Terminal

### Multi-tab

Each connection opens as an independent tab, rendered with xterm.js (`xterm-256color` PTY). Multiple tabs can be open and switched freely.

### Authentication

Password and SSH key authentication are supported.

### Connection Health Indicator

Each tab has a status dot driven by SSH-level keepalive:

- 🟢 Green: connection healthy.
- 🟡 Yellow (suspect): a keepalive probe failed; the connection appears stalled.
- 🔴 Red (closed): retries exhausted; the connection is torn down.

Keepalive interval and max retries are configurable in **Settings → General** (interval min 10s, retries min 2).

### Reconnect

After a disconnect, click **Reconnect** in the tab header to reuse the same tab instance — no need to create a new tab.

### Working Directory Sync

When you type `cd` in the shell, the SFTP file panel follows automatically (the backend probes `pwd` on a throwaway exec channel). Terminal and file browser stay in the same directory.

### Terminal Context Menu

Right-click in the terminal to:

- **Copy / Paste**.
- **Clear input**: clear typed, unsubmitted shell input (the tooltip shows the live shortcut, default `Ctrl+U`).
- **Select all**.
- **Ask AI (selected text)**: send the selection to the AI assistant as context.
- **Add to Command List**: save the selected command into the floating snippet list.

Ghost/parameter completion, the command usage card (`Alt+Shift+/`) and the clear-input shortcut are covered in [Terminal Completion, Usage Card & Input Shortcuts](#22-terminal-completion-usage-card--input-shortcuts).

### Status Bar & Command History

Each terminal pane has a status bar at the bottom:

- **Status dot** on the left (connection state).
- **History** button on the right: opens a dropdown listing commands run in **this terminal** (session list, first section) and then commands run in **any terminal** (persisted list, second section, deduplicated against the current section). Each global row shows its source host/terminal in the tooltip.
  - Use `↑` / `↓` to move the highlight, `Enter` / `Space` or click to insert the command on the input line — it is **inserted, not executed** (goes through the same paste pipeline as the command list, so bracketed paste / quoting rules still apply).
  - The row's `✕` button or `Delete` / `Backspace` on the highlighted row forgets that command from the current terminal's list and the persisted table.
  - `Esc` or clicking outside closes the dropdown. Plain `↑` / `↓` in the terminal itself remain the shell's own recall.
  - Persisted history keeps the newest **1000** commands across sessions and tracks run `count` for frequency ranking; shortcut **`Ctrl+Shift+H`** opens this dropdown for the focused terminal.
- **Tail room** / **Line numbers** per-pane toggles (override the global Terminal/Appearance setting for this pane).
- **Terminal width × height** in columns/rows when known.

---

## 4. Telnet

- Plain-TCP session (`connect_telnet`) with a lightweight built-in IAC negotiation state machine (ECHO / SGA / TERMINAL-TYPE / NAWS).
- Window resizes are reported to the server via the NAWS sub-option (Telnet has no PTY).
- **Auto-login**: optionally matches `login:` / `Password:` prompts. **Off by default** — Telnet is plaintext and not recommended on untrusted networks.

> Tip: prefer SSH over Telnet when you need encryption.

---

## 5. Serial Port (COM)

### Port Selection

- Available ports are enumerated with friendly names (USB manufacturer / product, VID:PID).
- Pick from the dropdown, or type a custom port name.

### Serial Parameters

Configurable: baud rate, data bits, stop bits, parity, flow control. Baud rate can also be picked from a dropdown of common values.

### Baud-rate Auto-detection

UART has no clock line and no negotiation, so the peer's real rate cannot be read directly. This feature:

1. Probes each common baud rate.
2. Nudges silent devices with a newline.
3. Scores how much the received bytes look like terminal text.
4. Returns candidates ranked by confidence, with a sample preview for you to confirm.

---

## 6. SSH Tunnels

Save local port-forwarding rules per connection and manage them from the sidebar.

### CRUD

Find the tunnel entry in the connection list to **Add / Edit / Delete** a tunnel. Each rule contains:

- **Local port**: the port your machine listens on.
- **Remote host / Remote port**: the target reached via SSH.

Each rule shows its local address and remote target, and is marked active while forwarding.

### Start / Stop

- **Start / Stop**: click the corresponding button in the sidebar.
- The sidebar auto-syncs when a tunnel starts, stops, or dies (even after the tab disconnects).

### Common Failures

If you see "server refused TCP forwarding", check the server's `sshd_config`:

1. `AllowTcpForwarding yes` (or `local`).
2. If `PermitOpen` is set, it must include the target `host:port`.
3. `systemctl restart sshd`, then start the tunnel again.

---

## 7. Local Terminal

Open a shell on your own machine, side by side with remote tabs.

### Add a Local Terminal

In the **Local** section of the sidebar, click **+** and fill in:

- **Name** (optional — defaults to the directory name).
- **Directory**: a local directory to start in.
- **Shell type**:
  - Command Prompt (cmd)
  - PowerShell (pwsh)
  - PowerShell (powershell)
  - Bash
  - WSL
  - Git Bash

### Local Terminal Actions

- **Open**: double-click to open as a top-level tab, or as a split pane in a workspace.
- **Open in File Manager**: right-click a local terminal entry to open its directory in the OS file manager (follows the terminal's live `cd`).
- **Duplicate tab**: right-click a split-pane tab to clone it into a new split.
- **Recent dirs**: recently visited directories are remembered; clear the history or remove individual entries.

> On Windows, the local file browser root maps to the current drive's root.

---

## 8. SFTP File Management

The **Files** panel in the sidebar provides a remote file tree and operations.

### Browsing

- Expand / collapse the tree; jump to **Parent / Home / Root**.
- **Jump to…**: type a path to go directly; the dropdown also offers local drives and common locations.
- **Set current dir as root**: virtually root the tree at the current directory.
- **Set current dir as SSH startup dir**: write the current path back to the connection's startup directory.
- **Shell sync**: enable/disable `cd` sync between terminal and file panel.
- **Sort & display**: sort by Name / Size / Modified time with ascending/descending order (persisted); toggle **Show date** and **Show permissions**.
- **Permissions column**: shows permission bits such as `rwxr-xr-x`; right-click a file → **Edit permissions** to toggle Read/Write/Execute for Owner/Group/Others or enter a 3–4 digit octal mode (`0–7`).
- **Dual-pane file view** (`Ctrl+Shift+F` / command palette): two file trees side by side for copying between hosts/directories.

### File Operations

- New file / new folder, multi-selection rename, delete (multi-select confirmation with deleted N/M progress).
- **Upload / Download**: single files and whole folders; **pause / resume** with progress.
- **Drag-and-drop upload**: drop local files or folders onto the panel.
- **Clipboard paste**: paste files from the clipboard; cross-directory copy/paste prompts on conflicts.
- **Remote-internal copy / paste**: right-click **Copy**, then **Paste** in the target directory; if the destination name exists, a rename dialog suggests a non-conflicting name (`name copy.ext`, `name copy 2.ext`, …).
- **Move**: drag or paste moves items; an existing destination name is rejected with a conflict message rather than overwritten.
- **Custom create dialog**: an in-app dialog (not the native prompt) for creating files/folders.

### Transfer Management

- The transfer list shows in-progress and completed transfers; **Cancel transfer** is supported.
- Bulk deletes show progress (deleted N / M).

### Switch SFTP User

- **Switch SFTP User**: operate files as another account (`switch_sftp_user`).
- **Restore original user**: switch back.

### Jump / Docker Scenarios

The file panel also browses files in:

- **Local SSH sessions**
- **ProxyJump (jump host)**: reach the remote via the local machine.
- **Docker containers**: browse a container's filesystem.

---

## 9. Remote File Editor

- Monaco-based inline editor; opens as a split pane or floating window.
- **Encoding**: auto-detected (UTF-8 → GBK); when flagged, save with the original encoding to avoid data loss.
- **Line endings**: switch between LF and CRLF.
- **Language**: detected from the extension (list sorted alphabetically) or chosen manually.
- **Editing options**: word wrap, tab size, minimap, whitespace display (all / boundary / trailing), sticky scroll; save with `Ctrl+S`.
- **Markdown / HTML preview**: `.md` and `.html` files have a read-only **Preview** toggle; unsaved edits update it live; files above ~1 MiB fall back to raw text.
- **Unsaved prompt**: closing a dirty editor offers **Save & Close** / **Discard** / Cancel; a separate setting controls confirmation when closing a terminal that still has open files.
- **Save failure recovery**: permission errors keep the buffer and show a banner with **Copy content**, **Retry**, and **Save as another user / Save with sudo** (prompts for sudo password).
- **Switch SFTP user**: save under another SFTP account from the save-failure flow.
- **Max openable file size (MB)** is configurable in Settings; larger files cannot open in the built-in editor and oversized Markdown/HTML falls back to plain text.

---

## 10. Hex, Image & Document Previews

- **Image preview**: image files render inline using the backend-probed MIME type.
- **Hex viewer (read-only)**: binary files show offset, hex bytes and ASCII; large files page the next 1 MiB with remaining byte count shown.
- **Markdown preview**: GFM rendering (tables, task lists, etc.); relative images on remote hosts do not load, and oversized documents fall back to raw text.
- **HTML preview**: read-only iframe with `sandbox=""` — no scripts, forms, top-level navigation or popups; relative assets do not load, absolute `http(s)` assets do, and oversized documents fall back to raw text.

---

## 11. Split Panes & Floating Windows

### Split Layout

The terminal area is a split-tree: tabs can be split **horizontally / vertically**, and each leaf shows a terminal, a Docker log, or an open file editor.

- **Hide pane header**: click the eye button on the right of a pane header to hide the whole row (name, Dock AI, Terminal, float, close) and reclaim its 26px for the terminal. Hover the top edge of the pane to peek the header back as an overlay; click its eye button to keep it visible again.

### Floating Windows

- Any pane can be **popped out** into an independent floating window.
  - Terminal float: detaches the leaf from the tree (the session stays alive).
  - File-editor / Docker-log float: renders as an overlay above the still-mounted shell; closing the float restores the original view.
- Floating windows support **dock** (left/right/top/bottom) and **close**.

### Per-session Isolation

Open files and Docker logs are isolated per tab — files opened in session A do not appear in session B.

### Duplicate Tab

Right-click a split-pane tab → **Duplicate tab** to clone it into a new split (supports SSH, local shell, and Docker terminal sessions).

---

## 12. Session Recording

### Enabling

- Recording is **off by default**. Turn on **Auto-record** in **Settings** to start automatically when an SSH connection opens, or use the per-pane record button to record manually.
- The env var forces it globally: `WROLP_RECORDING=1` / `true` turns recording on, `0` / `false` turns it off.

### Storage (files + SQLite index)

- Each session's event stream is written to its own **NDJSON (`.jsonl`)** file:
  `<data-root>/recordings/<workspace>/<group or __ungrouped__>/<connection>/<time>_<session>.jsonl`
  — one compact JSON record per line (sequence, timestamp, direction, content).
- Events are buffered in memory and appended every 5 s, on disconnect, and on app exit; SQLite keeps only the `sessions` index plus event count / file path, and new recordings no longer store events in `session_events`.
- Empty recordings (no events) leave no session row or file.
- Legacy SQLite `session_events` can be exported once via **Migrate legacy recordings to files** in the Recordings panel (old rows are deleted after success; irreversible).

### Replay & Management

The **Recordings** panel at the bottom:

- Lists all recordings; header actions include Refresh, **Migrate legacy recordings to files**, **Rescan recordings to rebuild index**, and **Delete all sessions**.
- Per-row actions: **Replay** (Step forward / Step backward / End), **Extract commands** (prefills the command-set editor), **Export as .cast** (asciinema), **Show in folder**, Delete session, and Rename.

---

## 13. Command Sets

Save reusable command groups, optionally scoped to a connection, in SQLite.

### Create / Edit

The **Command Sets** panel at the bottom:

- **Name**: e.g. "Server health check".
- **Connection (optional)**: leave empty for "General" (visible to all connections).
- **Commands**: one per line, e.g.:
  ```
  ls -la
  df -h
  free -m
  ```

### Execute

- **Execute in active terminal**: sends the commands one by one to the current terminal (connect first).

---

## 14. Floating Command Snippet List

A floatable panel for saving command snippets and quickly sending/executing them, with connection/group organization, parameters and options.

### Add / Edit

- Select text in a terminal or AI chat → right-click **Add to Command List**, or click **Add command** in the panel.
- Fields include optional **Alias**, **Command**, **Description**, and **Connection** (empty = General).
- Use `${name}` placeholders in the command, e.g. `docker logs ${container} --tail ${lines}`; parameter rows are generated below. Names must start with a letter/underscore and contain only letters, digits, underscores; each parameter can be text or dropdown (comma/newline-separated options), with default, description and **enabled by default**.
- **Parameters & options** editor:
  - **Exclusive group**: same-value entries are mutually exclusive; checking one unchecks the others.
  - **Link**: enabling one item auto-checks selected entries (unchecking does not reverse).
  - Options define a command fragment/token, optional display label, value type (**none / text / dropdown**), and **space-separated** vs `=` joining (`--x v` vs `--x=v`).
- Unreferenced command placeholders are flagged as orphaned.

### Find & Organize

- **Search**, **Favorite only**, **Show hidden**, and **Only current connection** filter.
- **Grouping**: by connection or custom groups; move snippets between groups (context menu or drag); create/rename/delete groups (deleting a group moves its commands to Ungrouped without deleting them).
- **Sort mode**: Manual, Name, Recently modified, plus Reset sort.
- Each snippet can be **favorite/unfavorite**, **hide/unhide**, or **delete**.

### Variables

- Snippets reference variables with `${name}`. Before sending, the **Fill variables** dialog collects variable/parameter/option values; required values must be filled.
- **Variable manager** (`Variables`): define global variables (name, default value, description) shared across snippets. Names must start with a letter/underscore and contain only letters/digits/underscores.

### Send

- Clicking a snippet inserts/executes it in the active terminal (sends a final Enter); variables/options are collected first when defined.
- Panel opacity is adjustable.

---

## 15. Docker Containers & Logs

The **Docker** panel in the sidebar / bottom (remote requires a connected server with Docker; also supports the local Docker daemon, showing a retry prompt when it is not running). Tabs at the top switch between **Containers** and **Images**.

### Container List

- Shows running containers by default; check **All** to include stopped ones.
- State badges: Running / Restarting / Paused / Exited / Dead / Created / Unknown; port mappings are listed (exposed-only ports are marked separately).
- Per container: **Start / Stop / Restart / Delete** (delete only on stopped containers, irreversible); right-click to copy container name or container ID.
- The list auto-refreshes after an action.

### Images

- The Images view lists images on the local/remote daemon; right-click to copy the image `name:tag` or image ID.
- **Export image…**: exports a tar; for SSH remotes there are two destinations:
  - **Save to server**: write directly on the remote host (does not pass through this machine), with remote directory browsing or manual path entry;
  - **Download to local**: stream over SSH to a local file (large images take time).
- **Delete**: removes a tag reference or dangling image; the confirmation warns that shared images or in-use images may be refused by Docker. Never forced.

### Analyze Container

Right-click a running container → **Analyze container** to see:

- Overview (image, command, Compose project/service/config/workdir, etc.).
- Ports, mounts, environment, processes (PID / CPU% / MEM% / command).
- Resource usage (CPU, memory, network IO, block IO, PIDs).

### View Logs

- **View logs**: stream a container's logs; supports **auto-wrap / follow newest / tail N lines / refresh**.
- Logs can be opened as a dedicated **log tab** and **popped out** into a floating window.
- On reconnect, the original `docker exec` (or similar) command is re-sent automatically to keep the pane consistent.

### Enter Shell

Right-click a container → **Enter Shell** to get an interactive terminal in that container; container files can also be browsed in the file panel (see Section 8).

---

## 16. Host Analysis

The **Analysis** panel at the bottom (connect to a host first).

### Analyze Host

Click **Analyze Host** for a read-only overview:

- OS, kernel, architecture, hostname, package manager.
- Detected common tools (count + list).
- Installed packages (searchable; shows the first N of M).

### Command Help

- Look up a command's `--help` / man-page text **on that server** (`command_help`) — handy for offline hosts.
- The AI `search_help` tool checks the local command usage cache first and reuses a cached normalized body without running `--help` remotely; a miss is fetched, normalized, cached, and returned.
- The terminal usage card (`Alt+Shift+/`) uses the same cache and refreshes it on demand (see [Section 22](#22-terminal-completion-usage-card--input-shortcuts)).

---

## 17. AI Assistant

Open via the **AI Chat** button in the titlebar or a terminal's AI dock button. Three modes (default configurable in `Settings → AI → AI mode`, also switchable from the chat input mode menu):

- **Chat**: conversation only — no commands/tools run.
- **Run commands**: streaming agent loop with tool calls; can run commands on connected servers.
- **Read-only**: agent loop restricted to view/read commands; mutating commands are blocked.

The pane-level AI can dock left / right / top / bottom, be popped out or closed and resized. The Inspector's global AI chat is unbound (no terminal): it can chat only and cannot execute commands or make destructive changes.

### Configuration (Settings → AI)

- Save multiple **endpoints**, each with API key, base URL, model and system prompt; pick one as **active endpoint**.
- **Fetch models** from `{endpoint}/v1/models` to fill the dropdown; manual model entry is always available.
- **Tool-call format**: `nested` (standard OpenAI structure) or `flat` (name/arguments at top level).
- **Conversation history**: **Save conversations** persists each AI chat locally; **Restore last conversation** reopens the last conversation per connection/terminal. **Rebuild index** scans `ai-sessions/` files to restore index rows.
- API keys are encrypted at rest via an AES-256-GCM file vault (`vault.key`, no OS keyring).

### Conversations, Templates & Usage

- **Sessions**: new conversation, conversation list (per scope or Global), search, pin/unpin, rename, delete, **Export conversation** (Markdown/JSON), copy conversation. Messages/tool calls are stored as NDJSON `.jsonl` files under `<data-root>/ai-sessions/<workspace>/<connection>/<time>_<id>.jsonl`; SQLite holds the index.
- **Multimodal**: attach images to a message for screenshots/diagrams.
- **Templates**: built-in categories (Troubleshoot / Security / Backup & cron / Performance & network) and custom templates (name, prompt, custom category); manage groups (rename/delete moves templates to uncategorized), hide/restore built-ins.
- **Edit & re-send** any past message; **Stop** aborts an in-flight generation and can resume.
- **Send to terminal**: Bash code blocks in assistant messages offer one-click **copy** or **send to terminal** to execute.
- **Tool cards / Call flow**: tool calls are grouped under assistant messages (`pending → executing → done/error`, expand args/results); the **Call flow** panel shows request/response/tool-call/resume phases, round count, backend elapsed time, tool format/args and available tools. It shows call phases, not model chain-of-thought.
- **Sensitive-command confirmation**: destructive commands prompt **Allow / Deny**; allowed/denied decisions appear in the call flow.
- **AI appearance control**: in `Settings → Appearance → AI appearance & system configuration`, enable AI reading/editing display settings (theme & colors, terminal, output highlighting, UI/language), optionally require confirmation before changes; history supports undo/clear. Large changes and full resets always confirm; AI never accesses credentials, API keys or data directories.

### Behavior toggles

- **Run in terminal**: when on (default), AI commands are typed into the current terminal like manual input (visible, recorded, share cwd/env/sudo); off runs silently in the background (exit code only). Falls back to silent mode with no active terminal.
- **Max rounds**: caps assistant-reply + tool-call rounds per run (default 200; 0 = unlimited).

### Terminal integration

- Select text in the terminal → right-click **Ask AI (selected text)** to send it as context.
- Docker logs support **Ask AI (all logs)** or selected text.

> If no AI endpoint is configured, you'll be prompted to configure one in Settings.

---

## 18. Network Scan

The **Scan Network** button above the connection list (also reachable from the welcome page and command palette) opens the **Network** tab of the right-side inspector instead of a blocking modal — the terminal stays usable while a scan runs. Scans only run when you explicitly click Start and are never triggered automatically.

### Methods & Inputs

- **Method**:
  - **TCP port scan**: probes ports with a plain TCP `connect`, classifies SSH / Telnet / VNC / unknown from the first bytes, and lets you add open results as connections.
  - **UDP port scan**: sends protocol-shaped probes (DNS / mDNS / NTP / SNMP / TFTP / SSDP; a one-byte payload for other ports) and lists only ports that actually answer. **Read-only** — no add-to-connection action.
  - **ICMP ping sweep**: finds live hosts answering ping. **Read-only** — no add-to-connection action.
- **Target**: a multi-line textarea; one target per line or comma-separated entries on a line; blanks and duplicates are ignored. Supported specs:
  - Single IP: e.g. `10.0.0.5` (TCP/UDP accept IPv4/IPv6; **ICMP accepts IPv4 only** and rejects IPv6 with a clear error);
  - IPv4 CIDR: e.g. `192.168.1.0/24` (every address in the subnet is probed);
  - IPv4 range: `192.168.1.10-192.168.1.20` or shorthand `192.168.1.10-20` (reversed ranges are normalized; start and end must share the first three octets).
  - Total probes are capped at **65,536** (targets × ports, or addresses for ICMP); exceeding it returns an error.
- **Ports** (TCP / UDP only; each method remembers its own list): comma-separated port numbers 1–65535, deduplicated and sorted. Defaults:
  - TCP: `22,23,5900,5930` (the protocols a result can be saved as: SSH / Telnet / VNC / SPICE);
  - UDP: `53,123,161,69` (DNS / NTP / SNMP / TFTP).
- **Group (optional, TCP only)**: leave ungrouped, pick an existing group, or choose **New group** and type a name; added connections use this group.
- **Advanced** (expanded on demand):
  - **Timeout (ms)**: default `600`, form range 50–10000 (UDP / ICMP clamp to a 100 ms minimum in the backend);
  - **Concurrency**: default `200`, range 1–1000 (ICMP is clamped to at most 256 in the backend).

### Scanning & Results

- Click **Start Scan**; while running the button reads **Scanning…** and cannot be clicked again. There is no cancel button. Starting a new scan clears the previous results, added flags and protocol picks.
- A spinner, `probed N/M` (done/total) and a progress bar show progress; results stream in batches (~100 ms per batch), and you can keep using the terminal and other panels during the scan.
- Results appear as a list (not a multi-column table), merged/deduplicated by `ip:port` (or by `ip` for ICMP), and list only open ports / answering UDP ports / live hosts. Errors appear between the form and results.

#### TCP port scan

- Each row shows a status dot, `IP:port`, a service badge (SSH / Telnet / VNC / Unknown), latency in ms, and the banner on its own line when present.
- Each row has a **Protocol to save** dropdown: SSH / Telnet / VNC / SPICE, initialized from the banner (Telnet / VNC when identified, SSH otherwise).
- **Add**: saves a connection named `ip:port` with the row's host/port, default username `root` for SSH (empty otherwise), the selected kind and the chosen group; the row then shows ✓ **Added** and the sidebar connection list refreshes.
- **Add All** (top button): imports every open result not yet added.
- Identification only reads the banner the server sends first (`SSH-`, `RFB `, Telnet IAC / login prompt, etc.); it never attempts a login or collects credentials. Unrecognized banners are shown as **Unknown** with the banner text preserved.

#### UDP port scan

- Lists only ports that replied: `IP:port`, service (DNS / NTP / SNMP / TFTP / mDNS / SSDP / Unknown), latency, and the first line of the reply.
- Read-only list — no Add, Group or Add All controls.
- Note: UDP has no handshake; a silent port may still be open behind a filter or dropping packets, so "no UDP response" does not prove it is closed.

#### ICMP ping sweep

- Lists only live hosts: `IP` and round-trip latency (`—` when not reported); read-only, no Add button.
- Hosts behind firewalls that drop ICMP do not answer, so the live-host list can undercount.
- On Windows this uses the IP Helper `IcmpSendEcho` API (no admin rights / raw sockets required); on other platforms it shells out to the system `ping`.

> Only scan networks you are authorized to access.

---

## 19. Settings

Click the **Settings** icon in the titlebar.

### General

- **Window opacity**: main window transparency.
- **Max scrollback lines**: terminal scrollback (applies to new tabs).
- **Max openable file size (MB)**: files above this cannot open in the built-in editor.
- **Language**: UI language.
- **SSH keepalive interval (s)** / **SSH keepalive retries**.
- **Auto-record sessions**: toggle.
- **Docker logs**: auto-wrap, follow newest, max retained lines.
- **Updates**: check for updates, download & install.
- **About**: version/build info, **Open config directory**.

### Appearance

- Language, theme, terminal palette, accent color and window opacity.
- **AI appearance & system configuration**: allow AI to read/modify display settings, allowed categories (theme & colors / terminal / output highlighting / UI & language), require confirmation before changes, and AI appearance modification history with undo/clear.

### Terminal

- **Command completion**: master switch for the grey tail and `Alt+/` candidate list (default on).
- **Show `cd` suggestions**: directory dropdown while typing `cd <partial path>`.
- **Built-in usage pack**: bundled whole-line templates and flag notes (default on). Turning it off keeps flags learned from history and cached device `--help` flags.
- **Fetch device usage on demand**: allow the usage card to read `--version` / `--help` from the connected device (default on). Off (and on Serial / Telnet / BMC) the card stays local-only and shows a notice instead of reading any body; cached device flags and history-learned flags still participate in input completion.
- **Right arrow applies**: nearest part (`word`) or the whole command (`all`).
- **Command usage cache**: cached body/version-row counts, dedup savings, disk size, and **Clear usage cache**.
- Other options in this pane include **Tail room**, **Line numbers**, the `cd` suggestion toggle and the **Continuation symbol**; font, cursor and theme options live in **Appearance**.
- See [Section 22](#22-terminal-completion-usage-card--input-shortcuts) for the full completion, usage-card and input-shortcut workflow.

### Shortcuts

`Settings → Shortcuts` lists every bindable action by group and supports rebinding, unbinding, conflict checks and restoring defaults. Terminal-scoped bindings are answered by the terminal, not the window. `Ctrl` means Cmd on macOS. Shell/OS-reserved keys (Tab, Enter, Space, Ctrl+C/V/X/Z/D/W, Alt+Tab, etc.) are refused; readline control keys are bindable but flagged with a caution.

Current default shortcuts:

| Group | Action | Default |
|---|---|---|
| Panel | Command palette | `Ctrl+K` |
| Panel | Show or hide the sidebar | `Ctrl+B` |
| Panel | Move the sidebar to the other side | `Ctrl+Alt+B` |
| Panel | Show or hide the panel | `Ctrl+J` |
| Panel | Move the panel between bottom and right | `Ctrl+Alt+J` |
| Panel | Show or hide the inspector | `Ctrl+Alt+I` |
| Panel | Minimal mode | `Ctrl+Shift+Z` |
| Panel | Split the terminal | `Ctrl+\` |
| Command | Command snippets list | `Ctrl+Shift+P` |
| Command | Command history | `Ctrl+Shift+H` |
| Command | Dual-pane file view | `Ctrl+Shift+F` |
| Terminal | Command completion list | `Alt+/` |
| Terminal | Command usage card | `Alt+Shift+/` |
| Terminal | Clear input line | `Ctrl+U` |
| Terminal | Scroll back one page | `Shift+PageUp` |
| Terminal | Scroll forward one page | `Shift+PageDown` |
| Terminal | Jump to the oldest output | `Shift+Home` |
| Terminal | Jump back to the prompt | `Shift+End` |
| Editor | Save file | `Ctrl+S` |
| Overlay | Close a pop-up | `Esc` |

### AI

- Endpoint management, model fetch, active endpoint, tool-call format, AI mode (Chat / Run commands / Read-only), conversation persistence / restore / index rebuild.
- See [AI Assistant](#17-ai-assistant).

### Security

- **Strict host-key checking**: block/warn when an SSH host key changes.
- **Clipboard sync with VNC/SPICE consoles**, with separate **Receive console clipboard** and **Send clipboard to console** toggles.

### Data

- **Data directory (storage location)**: browse/reset to default; applies on next start (empty folder copies existing data; non-empty is used as-is); optional **copy `vault.key` during migration**.
- **Database**: shows `wrolp.db` disk usage and reclaimable space, with **Shrink now** (VACUUM).
- Recording migration/index rescan actions are available in the Recordings panel.

### About

- Version/build info, open config directory, check for updates and install.

---

## 20. Window, Tray & Updates

- **Custom titlebar**: minimize / maximize (restore) / always-on-top / AI Chat / Settings; drag empty areas to move the window, double-click to maximize/restore.
- **Workspace tabs**: workspace tabs are merged into the titlebar; switch, drag-reorder and use their context menus there. Interactive tab controls use `no-drag` so clicks do not start a window drag.
- **Narrow windows**: the inspector ("view") toggle hides first; as the window shrinks further, all titlebar actions except Minimal mode and the window controls fold one by one into the **More actions** menu.
- **Always-on-top**: toggle from the titlebar.
- **Opacity**: adjustable in Settings and persisted.
- **Minimal mode** (`Ctrl+Shift+Z`): hides titlebar, activity rail, sidebar, tab bar, panel and bottom status bar, leaving only the terminal; exit minimal mode to restore.
- **Bottom status bar**: toggleable in Settings; shows connection state, terminal dimensions, recording indicator and available updates.
- **Theme & language**: `Settings → Appearance` switches light/dark theme, language, terminal palette, accent color and terminal fonts.
- **Tray icon**: on by default and switchable in Settings; closing the main window hides to tray (with its live sessions) while the icon is shown, and quits when it is hidden. The tray menu offers show/hide the window, hide the tray icon itself (with a confirmation pointing back to Settings), switch to any open session, reopen a recently used connection or local terminal, and quit (with a confirmation).
- **Window state persistence**: position, size, and opacity are restored after restart.
- **Auto-updater**: prompts to download & install when a new version is detected (a real pubkey must be configured before shipping — see `README`).

---

## 21. Data & Security

### Storage Location

All data lives under `wrolp-terminal/` in the OS config directory:

- `window.json`: window geometry, opacity, recording & keepalive settings.
- `connections.json`: connection and workspace configs (**encrypted**).
- `wrolp.db`: SQLite (WAL mode) for recording session index / DB stats, command sets/snippets, command history (with run frequency), the device command index, cached command usage (`--help` bodies + version mappings) and the AI session index.
- `recordings/`: session recording NDJSON event files (`<workspace>/<group>/<connection>/<time>_<session>.jsonl`); legacy `session_events` are written here after migration.
- `ai-sessions/`: AI conversation NDJSON message files (`<workspace>/<connection>/<time>_<id>.jsonl`).
- `vault.key`: machine-specific encryption key file.

### Encryption

- Connection configs and AI API keys are encrypted via an **AES-256-GCM** file vault — **no OS keyring** is used.
- `vault.key` is therefore the decryption key: keep it together with your config when migrating/backing up; losing it means existing credentials cannot be decrypted.

### Recording & Privacy

- Session recording is **off by default** — nothing is captured until you enable it. Turn on **Auto-record sessions** in Settings, use the per-pane record button, or set `WROLP_RECORDING=1` globally.
- Recording data is stored locally in `recordings/` (NDJSON event files) plus the SQLite session index, and is never uploaded anywhere.

---

## 22. Terminal Completion, Usage Card & Input Shortcuts

### Ghost completion & parameter completion

Enabled by default for terminal prompts (`Settings → Terminal → Command completion`; the terminal right-click menu also toggles it). Serial consoles are excluded — they have no shell line editor to complete into.

While you type, a **grey tail** shows the likeliest continuation. Completion only inserts text into the input line; it never executes a command. `Tab` is always left to the shell.

| Key | Action |
|---|---|
| `→` | Apply the nearest part of the grey tail (or the whole command when **Right arrow applies** is set to whole) |
| `End` | Apply the other half (the rest of the command, or the current part when `→` applies the whole) |
| `Alt+/` | Open the candidate list; press again to widen to all matches (up to 200) |
| `↑` / `↓` | Move the highlight in the open list |
| `Enter` / click | Insert the highlighted candidate into the input line — never runs it |
| `Esc` | Dismiss the open list |
| `Tab` | Never intercepted — goes straight to the shell |

What is offered:

- **Whole-line usage templates (form A)**: common invocations such as `git rebase -i --autosquash HEAD~3`, ranked above raw history.
- **Flag completion (form B)**: when the current token starts with `-` and the command/subcommand context resolves, the grey tail completes the flag (e.g. `git commit --am` → `end`). Flag candidates lead the grey tail while whole-line templates remain below them in the `Alt+/` list.
- **Value candidates for flags that take a value**:
  - `--flag=prefix` (e.g. `git commit --cleanup=st` → `rip`);
  - `--flag prefix` as a separate token (e.g. `git commit --cleanup st`);
  - after `--flag ` with a trailing space (lists all known values);
  - Windows PowerShell also accepts `-Flag:value` (case-insensitive), and cmd-style `/Flag` / `/Flag:value` (e.g. `dir /` → `/s`, `/a`; `dir /a:` → `/a:d`, `/a:h`).
- **Command/subcommand context** skips values of command-level flags (e.g. `git -C repo status` still resolves `status`).
- **Filtering**: already-used flags are hidden unless marked repeatable; flags in the same exclusive group as an already-used flag are hidden. Quoted tokens do not trigger completion.
- **Source badges** tell you where a row came from: `usage combo`, `built-in flag`, `history flag`, and `cached --help`.

Examples:

| Type | Result |
|---|---|
| `git s` | Grey tail `tatus -sb` |
| `git commit --am` | Grey tail `end`; `Alt+/` shows the `--amend` flag and usage combos below it |
| `git rebase -i ` | Grey tail `--autosquash HEAD~3` |
| `git commit --cleanup=st` | Grey tail `rip` |
| `dir /` (Windows cmd) | Flag candidates `/s`, `/a`, … |

### Command usage card

Default shortcut: **`Alt+Shift+/`** (the physical `Alt+?` combination; listed as `Alt+Shift+/` in Settings → Shortcuts and rebindable there).

1. Type a command on the input line with the caret at the end, e.g. `git reb` or `git commit `.
2. Press `Alt+Shift+/`. The command/subcommand is resolved from the line (including unfinished subcommand prefixes such as `git reb` → `git rebase`).
3. The card shows the command and subcommand, version, origin (`from device` / `local`), synopsis, flags with descriptions, and a scrollable `--help` body.
4. Click a flag chip to **insert** it into the input line (plus a trailing space). Nothing is executed.
5. `Esc` or `Enter` closes the card (including its error state); outside clicks/wheel also close it, while scrolling inside the card stays inside the card. `Enter` only dismisses the card — it does **not** submit the shell line. While the card is open you can keep typing.

On-demand fetch and caching:

- For the card, only this explicit action reads `--version` / `--help` from the connected device (SSH, WSL, or local shell); typing never runs remote commands. cmd.exe built-ins are asked with `/?` (e.g. `dir /?`) instead of `--help`, and have no version probe. External tools in a cmd session (including Cygwin commands such as `ls`) are still run through `cmd.exe` and answered with their `--version` / `--help`.
- If the version is already cached, the card reuses the cached body without fetching `--help`.
- Captured help output is decoded as UTF-8 first, with a GBK/CP936 fallback for Chinese Windows consoles, so localized help is not mojibake.
- Turn off **Fetch device usage on demand** (`terminal.usageFetch`) in `Settings → Terminal` to keep the card local-only: it shows a notice instead of reading a body, and nothing is fetched or run. Serial / Telnet / BMC terminals are also local-only. Cached `--help` flags and history-learned flags still work in input completion.
- The card never takes `Tab` or arrow keys; `Enter` dismisses it without submitting the input line. It is read-only apart from the chip insertion.

### Clear input line shortcut

- Default **`Ctrl+U`** while a terminal is focused and the input line has typed, unsubmitted text: clears the line (same behavior as the context-menu **Clear input** item), closes candidate/directory panels, and keeps the key out of the shell.
- With a bare/empty prompt, or inside a full-screen app (vim, less, etc.), the key is not consumed and native `Ctrl+U` reaches the shell/program unchanged.
- Rebind or unbind it in `Settings → Shortcuts → Terminal`. The terminal context menu tooltip shows the current live combo.

### Related settings and cache management

- `Settings → Terminal → Command completion`: master switch for the grey tail and candidate list.
- `Settings → Terminal → Built-in usage pack`: turn off to remove the bundled templates/flags; flags learned from your own history and cached device `--help` flags still work.
- `Settings → Terminal → Fetch device usage on demand`: allow explicit card lookups; off = card shows local-only notice (cached/history flags still complete in the input line).
- `Settings → Terminal → Right arrow applies`: nearest part (`word`) or whole command (`all`).
- `Settings → Terminal → Command usage cache`: shows cached body count, version-row count, deduplicated/shared rows, and disk size. **Clear usage cache** forgets cached bodies and version mappings but keeps the per-device reported-version records in the device index. The AI `search_help` tool also checks this cache before running `--help` remotely.
- `Settings → Shortcuts → Terminal`: `Command completion list` (`Alt+/`), `Command usage card` (`Alt+Shift+/`), `Clear input line` (`Ctrl+U`).

---

> If the documentation disagrees with actual behavior, the app's behavior prevails (per the "trust the code" principle in `README`).
