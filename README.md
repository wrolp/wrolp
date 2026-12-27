# Wrolp Terminal

<p align="center">
  <img src="src-tauri/icons/512x512.png" alt="Wrolp Terminal" width="128" />
</p>

<p align="center">
  <strong>A Rust-powered desktop SSH terminal and server-ops tool</strong>
</p>

<p align="center">
  <a href="https://github.com/wrolp/wrolp/releases"><img src="https://img.shields.io/github/v/release/wrolp/wrolp?style=flat-square" alt="Release" /></a>
  <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey?style=flat-square" alt="Platform" />
  <img src="https://img.shields.io/badge/built%20with-Tauri%202%20%2B%20Rust-ff4124?style=flat-square" alt="Built with Tauri" />
</p>

[English](#) · [中文文档](./README.zh.md)

**Wrolp Terminal** is a Tauri 2 + React 19 + TypeScript desktop terminal and remote-ops client for SSH, Telnet, serial (COM) ports, VNC/SPICE remote consoles and BMC (IPMI 2.0 SOL). The native backend is written in Rust and connects directly to remote servers using the pure-Rust async [`russh`](https://github.com/warp-tech/russh) library. File transfer and remote editing use `russh-sftp`. Windows is the primary target — the release bundle target is MSI only — but the app runs and can be developed on Linux/macOS too.

> 📖 **Full documentation**: [wrolp.github.io](https://wrolp.github.io)

> **Note**: This README tracks the current state of the code, not a roadmap. When in doubt, trust the code.

## ✨ Highlights

- 🖥️ **Multi-tab SSH terminal** with xterm.js, password/key auth, and a keepalive-driven health indicator
- 🔌 **Telnet & serial (COM)** — plain-TCP sessions with IAC negotiation, and serial ports with auto-detected baud rate
- 🖼️ **VNC & SPICE remote consoles** — pure-Rust RFB 3.8 / SPICE clients on a WebGL canvas, with clipboard, cursor and an optional SSH jump-host tunnel
- 🖧 **BMC / IPMI 2.0 SOL console** — RMCP+ RAKP handshake and bidirectional Serial-over-LAN streaming
- 🔀 **SSH tunnels** — save local port-forwarding rules per connection and start/stop them from the sidebar
- 💻 **Local terminal** — open shells on your own machine and browse local files, side by side with remote tabs
- 📂 **SFTP file manager** — upload/download with pause & resume, remote file tree
- 📡 **ZMODEM over the terminal** — send/receive files with remote `rz`/`sz` on SSH, local, serial, Telnet and BMC SOL sessions; auto-receive, progress in the transfer queue, cancel-safe `.part` writes
- ✍️ **Remote file editor** (Monaco) with UTF-8/GBK encoding auto-detect
- 🔍 **Hex & image viewer** — inspect binary files as a hex dump or preview images directly
- 🎬 **Session recording** to per-session NDJSON files, replayable from the bottom panel
- 🌐 **Built-in FTP / HTTP / TFTP tools** — serve or fetch files without leaving the app
- 🐳 **Docker & host analysis** — inspect containers, stream logs, analyze servers
- ☸️ **Kubernetes panel** — contexts and namespaces, ten resource kinds, pod logs and exec, port-forwards, Helm releases
- 🌿 **Git panel** — status, diffs, history graph, branches, fetch / pull / push, conflicts, stash, blame, clone and repository scan
- 🤖 **AI assistant** with tool-calling agent mode, multimodal input, and encrypted API-key storage
- 🗄️ **Portable data folder** — move all app data anywhere and monitor / shrink `wrolp.db` from Settings
- 🪟 **Floating panes & split layout** — split the terminal area any way you like and pop panes out into independent floating windows
- 🪟 **Polished UX** — custom titlebar, window geometry persistence, auto-updater

## 📸 Screenshots

### Home

<p align="center">
  <img src="docs/images/home.png" alt="Wrolp Terminal - Home tab with connections, recent hosts and tools" width="720" />
</p>

### SSH session

<p align="center">
  <img src="docs/images/ssh-terminal.png" alt="Wrolp Terminal - SSH session on Ubuntu 24.04" width="720" />
</p>

### SFTP file browser

<p align="center">
  <img src="docs/images/file-transfer.png" alt="Wrolp Terminal - SFTP file panel beside the terminal" width="720" />
</p>

### New connection dialog

<p align="center">
  <img src="docs/images/new-connection.png" alt="Wrolp Terminal - New connection dialog" width="720" />
</p>

## Features

### SSH terminal

- **Connection management**: CRUD connection profiles, grouping, drag-to-reorder, rename groups. Right-click a connection for connect / edit / delete and split-pane open (right / below); deletes use an in-app confirmation dialog (`ConfirmDialog`), not a browser `confirm()`. The editor footer also has a **Save & Open** / **Update & Open** button that saves the profile and connects immediately — hidden when the edited connection is already open, since connecting again would just duplicate the tab.
- **Interactive terminal**: xterm.js rendering per tab, multi-tab switching.
- **Authentication**: password and SSH key authentication.
- **PTY**: `xterm-256color` PTY + shell, resize support.
- **Connection health**: an SSH-level keepalive (interval + max retries, configurable in Settings) drives the tab status dot — green → yellow (`connection-suspect`) on a failed probe, red (`connection-closed`) once the retries are exhausted. A **Reconnect** button re-uses the same tab instance; a stale-task guard (`session_id` monotonic counter) prevents a superseded background task from corrupting state.
- **Working directory sync**: SFTP operations stay in sync with `cd` typed in the shell (`poll_working_dir` runs `pwd` on a throwaway exec channel).
- **`cd` directory suggestions**: while the input line reads `cd <partial path>`, a dropdown under the caret lists the path's real subdirectories (read through the session itself — SFTP / local FS / docker exec / WSL). ↑↓ move, Tab drills one level deeper, Enter completes without submitting (a second Enter actually runs `cd`), Esc closes. `cd C:` on a local Windows shell lists drives. Toggle in Settings → Terminal or the terminal's right-click menu; sessions without a filesystem (Telnet, serial) stay excluded.
- **Network scanning**: scan a subnet for hosts with an open SSH, Telnet, VNC or SPICE port and create a connection straight from the results — SSH/Telnet/VNC are detected from their banners, and the protocol saved with each result can be switched per row (`network_scan.rs`). An ICMP ping sweep in the same panel lists the hosts that answer echo requests, with round-trip times (`icmp_scan.rs`; Windows uses the IP Helper ping API, so no admin rights are needed), and a UDP scan probes the well-known service ports (DNS / NTP / SNMP / TFTP / mDNS / SSDP) and lists only the ports that actually answered (`udp_scan.rs`). The default TCP port list (22, 23, 5900, 5930) covers those protocols. The target field is a resizable textarea that takes one spec per line or comma-separated (`192.168.1.0/24`, `10.0.0.5`, `192.168.1.1-254`).

### SSH tunnels

- Save local port-forwarding rules on a connection (`TunnelConfig`) and manage them from the sidebar — add, edit, delete, start, stop.
- Each saved rule shows its local address and remote target and is marked active while forwarding.
- The backend emits `tunnel-changed` whenever a tunnel starts, stops or dies, so the sidebar stays in sync (including after a tab disconnects).

### Telnet

- Plain-TCP sessions (`connect_telnet`) with a small built-in IAC negotiation state machine (ECHO / SGA / TERMINAL-TYPE / NAWS).
- Window resizes are reported to the server through the NAWS sub-option (Telnet has no PTY).
- Optional best-effort auto-login that matches `login:` / `Password:` prompts — **off by default**, since Telnet is unencrypted.

### Serial port (COM)

- Enumerates available ports with friendly names (USB manufacturer / product, VID:PID); pick one from the list or type a custom port name.
- Configurable baud rate, data bits, stop bits, parity and flow control; the baud rate can also be picked from a dropdown of common values.
- **Baud-rate auto-detection**: UART has no clock line and no negotiation, so the peer's real rate cannot be read. The backend instead probes each common rate, listens (nudging silent devices with a newline) and scores how much the received bytes look like terminal text — results come back ranked with a confidence score and a sample preview.

### Remote consoles (VNC & SPICE)

- **VNC (RFB 3.8)**: a pure-Rust RFB client (`vnc_rfb.rs`) with `none` / VNC Auth / VeNCrypt 0.2 authentication — the VeNCrypt side negotiates X509Vnc (TLS with the VNC password), X509None (TLS only) and the legacy plain challenge, accepting self-signed certificates and logging their SHA-256 fingerprints — plus UltraVNC RA2/RA2ne (RSA key exchange; RA2/RA2_256 keep an AES-EAX encrypted session, RA2ne authenticates only) and Apple's macOS logins: SRP-6a (type 36, the Mac's recommended path), RSA1 (type 33) and the legacy Diffie-Hellman ARD (type 30). Type 35 is Kerberos and is not implemented. The connection editor's Authentication picker can prefer TLS, RA2, macOS or plain VNC Auth, and a username field feeds the RA2 and macOS exchanges. Raw / CopyRect / Tight / Hextile decoding. The backend decodes frames into a per-tab `video_frames` ring and surfaces the server's cursor shape (Cursor pseudo-encoding) plus resizable desktops. The frontend `VncCanvas` polls the ring with `requestAnimationFrame` (up to ~60 Hz), passing the last rendered frame sequence so stale frames are dropped before the wire round-trip — latency stays capped even when the UI cannot keep up. The canvas also carries a send-keys menu for chords the host would swallow (Ctrl+Alt+Del, Alt+Tab, Alt+F4 …) and zoom controls (fit / 100% / step), plus a hand tool that pans the picture while a zoomed console overflows. Per connection: 16-bit RGB565 colour halves the wire bytes, a read-only mode drops all input, a screen picker focuses one display of a Xinerama multi-monitor desktop, and Continuous Updates (RFB -313, opt-in) lets the server push changes immediately.
- **SPICE**: a full SPICE client (`spice_client.rs`) — link/auth handshake (RSA-OAEP ticket), optional TLS wrapping for every channel (self-signed certificates accepted and fingerprinted), display decoding (bitmap / LZ / QUIC / JPEG with a pixmap cache), video streams in MJPEG, H.264, VP8 and VP9 (H.264 through OpenH264, VP8/VP9 through pure-Rust decoders; the display channel advertises exactly those codecs), client-mouse-mode input, a cursor channel, VDagent clipboard over the main channel's agent protocol, audio playback (raw S16 PCM from the playback channel, played through the Windows mixer with the guest's volume/mute as sample gain), a read-only WebDAV shared folder: the webdav channel carries raw HTTP from the guest's `spice-webdavd`, and a small in-tree server (`spice_webdav.rs`) answers OPTIONS / GET / HEAD / PROPFIND from the directory set in the connection editor. USB redirection (`spice_usb.rs`) speaks the usb-redir protocol over the usbredir channel and drives the host device through libusb from the canvas' USB picker; on Windows the device needs a WinUSB / libusbK driver. The picker shows the product name, serial and interface-class labels (mass storage, HID, video …), and falls back to the Windows device name when libusb cannot open a driver-bound device to read its strings. Smartcard redirection (`spice_smartcard.rs`, opt-in per connection) bridges the host's PC/SC readers using the VSC protocol when the VM has a SPICE smartcard device. A multi-monitor guest is advertised via the display channel's `MONITORS_CONFIG` capability: the combined surface is shown whole, and a screen picker focuses one head. An image-quality setting asks the server for uncompressed, lossless LZ or lossy QUIC images when the link is slow. Ships with a QEMU QUIC decoder (`spice_quic.rs`) and a US scancode table; the canvas send-keys menu (Ctrl+Alt+Del, Alt+Tab …) works for SPICE too.
- **One canvas, two protocols**: `VncCanvas.tsx` hosts both. Pixels are uploaded straight into a WebGL2 texture from the backend's `ArrayBuffer` (no `ImageData` copy, no 2D-canvas re-upload); the canvas keeps the server's native resolution and CSS does the scaling. Keyboard / mouse are translated into the protocol's input events (RFB keysyms / SPICE scancodes; RFB pointer mask / absolute SPICE position). SPICE batches every event produced within one animation frame into a single `spiceInput` IPC.
- **Clipboard in both directions**: VNC pushes the host clipboard to the server as RFB `ClientCutText` (a watcher notices host copies) and writes incoming `ServerCutText` to the host clipboard. SPICE goes host → guest via the VDagent or simulated typing, guest → host via `CLIPBOARD_GRAB` / `REQUEST` / `DATA` written to the host clipboard; the frame header carries a `CLIPBOARD_AGENT` flag, so the canvas only offers its paste button when the guest has no agent. One switch (Settings → Security) turns automatic clipboard sync off for both console types at once; it applies to already-open sessions, and an explicit paste button keeps working.
- **SSH jump-host tunnel**: either console can carry its traffic inside `direct-tcpip` channels of a saved SSH connection — pick the jump host in the connection editor's "via tunnel" picker (remote endpoint defaults to `127.0.0.1`), so a display server that only listens on loopback is reachable. All SPICE channels ride the same tunnel.
- Both open as their own tab mounted on `VncCanvas`, share the reconnect / floating-pane lifecycle, and show a real protocol label on the welcome page. The canvas toolbar can save the console as a PNG screenshot, and a read-only mode (no keyboard, pointer or paste input) is available for both protocols.

### BMC / IPMI 2.0 SOL

- A pure-Rust IPMI 2.0 / RMCP+ client (`bmc_ipmi.rs`) driving a **Serial-over-LAN** console: RAKP handshake (SHA-1 and SHA-256 cipher suites), SOL payload activation with flag and contention retries, bidirectional streaming with keep-alive, and guaranteed payload / session cleanup. Defaults to port 623, password authentication only.
- Renders in the regular terminal tab — the SOL byte stream is terminal text — so the xterm view, recording and reconnect flow all apply.
- **Hidden entry**: the console has not been verified against real hardware yet, so the "BMC" option is not shown in the connection editor's "create new" list (`BMC_ENTRY_VISIBLE`). Saved BMC connections still open normally. A developer-only IPMI simulator ships as `cargo run --bin ipmi_sim` for local testing.

### SFTP file management

- Remote file tree browser (sidebar `FilePanel`).
- List / read / write / rename / delete / create directories.
- Upload and download (file or raw bytes), with **pause / resume** support and `transfer-progress` events.
- **Transfer queue** (`transferQueue.ts`): every file has its own row with bytes done / total and a live speed, in the file panel and in the bottom drawer. Directory and drag-dropped uploads are scanned once with `walkdir` on the Rust side and stream over one shared SFTP connection, ticking progress **per 4 MiB chunk** — so a single multi-GB file shows a moving bar and speed instead of jumping from 0 % to done.
- **Cancelling an upload removes the half-written files** it created on the remote, so the directory does not fill up with unusable truncated copies. Files that finished before the cancel are kept, and a destination that already existed is never deleted (the upload truncated it, so deleting it would destroy the original).
- Switching the SFTP user (`switch_sftp_user` / `revert_sftp_user`) to operate as a different account.

### ZMODEM file transfer over the terminal

- For sessions without SFTP (serial, Telnet, BMC SOL, or an SSH shell with `lrzsz` but no `sftp-server`), right-click the terminal → **ZMODEM receive / send** to exchange files with the remote `sz` / `rz`.
- Pure-Rust ZMODEM implementation (`src-tauri/src/modem/`): taps raw bytes before UTF-8 decoding in all five session kinds, so protocol frames never reach the terminal display, recordings or AI captures. CRC-16/CRC-32, ZDLE escaping, chunk-boundary tolerant decoding, `.part` staging with atomic rename on success and cleanup on cancel / disconnect.
- Auto-receive on `ZRQINIT` (default on, configurable in Settings → Terminal along with the download folder and the remote upload command such as `rz -be`). Progress appears in the transfer queue; cancel is always available while a transfer is active.

### Remote file editor

- Monaco-based inline editor for remote files, shown as a split-tree pane or a floating window.
- Encoding auto-detect: UTF-8 → GBK (`encoding_rs`); non-UTF-8 files are flagged and must be re-saved in the same charset.

### Local terminal & local files

- Open a **local shell** as a top-level tab or as a split pane inside an existing workspace (`openLocalShellTab` / `handleOpenLocalSplit`); runs a native shell on your own machine.
- **Local file browser**: navigate and edit files on the local machine through the same `FilePanel` / `FileEditor` UI. A `LocalFs` (`local_fs.rs`) implements the same `RemoteFs` trait as SFTP, so local and remote targets share one code path. On Windows the local root maps to the current drive's root.

### Hex & image viewer

- Binary files opened in the editor can be viewed as a **hex dump** (`hex_base64` + `HexViewer.tsx`).
- Image files are previewed inline; the backend reports the MIME type via `image_mime` / `detect_image_mime`.

### Network file tools

- Opened from the **Network tools** mode in the activity rail (or the **Network file tools** button in the titlebar); it docks in the mode column rather than floating over the window, so it can stay open next to a terminal. Everything runs inside the app, so no external client is needed.
- **FTP server** — share a local folder over FTP (PASV / EPSV).
- **HTTP/HTTPS file server** — serve a folder with a built-in page for browsing and uploading; HTTPS can use a self-signed certificate generated with one click.
- **TFTP server** — minimal TFTP serving for legacy / PXE equipment.
- **FTP client** — connect to a remote FTP server (no TLS, explicit or implicit) and browse, upload and download files.
- **TFTP client** — get / put single files over TFTP.

### Floating panes & split layout

- The terminal area is a **split-tree** layout (`splitTree.ts`): tabs can be split horizontally or vertically, and each leaf shows a terminal, a docker-log, or an open file editor.
- Any pane can be **popped out** into a floating window (`floatPane` / `FloatingWindow.tsx`, `position: fixed`, z-index starting at 1000). Terminal floats detach the leaf from the tree (the session stays alive); file-editor / docker-log floats render as an overlay above the still-mounted shell and restore `shellView` on close.
- **Per-session view state** (`shellView` / `activeEditorKey` are `Record<number, ...>`) keeps each tab's open files and docker logs isolated — files opened in one session don't appear in another.

### Session recording

- Recording is **off by default**. Turn on auto-recording in **Settings**, or force it globally with the env var `WROLP_RECORDING=1` / `true` (`0` / `false` forces it off).
- Events are buffered in memory and appended every 5s (and on disconnect) to one NDJSON file per session: `<data dir>/recordings/<workspace>/<group>/<connection>/<YYYYMMDD-HHMMSS>_<session8>.jsonl`. The SQLite `sessions` table only keeps the index (`events_file`, `event_count`, plus a workspace/group snapshot), which keeps `wrolp.db` small.
- Two event kinds: `input` (raw keystrokes) and `command` (full command line captured on Enter, preserving tab-completed text).
- Browser in the bottom panel (`SessionListPanel` / `SessionViewer`): each row shows its workspace / group breadcrumb, can be revealed in the file manager, exported as asciinema v2 (`.cast`), replayed or deleted.
- Maintenance actions: one-click **migration** of legacy recordings still stored in `session_events`, and **rescan** which rebuilds the index from the `recordings/` folder (dropping empty orphan files).

### Command sets

- Save reusable groups of commands (optionally scoped to a connection) in SQLite.
- Managed via `CommandSetPanel` in the bottom panel.

### Docker & host analysis

- **Two daemons, one command surface.** Every Docker feature runs against a `DockerHostRef`: either `{kind:'ssh', jumpTabId}` — a container on the jump host of a connected SSH session, reached with `docker exec` over the exec channel — or `{kind:'local'}`, this machine's own daemon, reached by spawning the CLI directly (no shell, so `--format` templates and container names need no quoting). `probe_local_docker` decides whether the local half exists at all: it tries `docker`, then `podman`, and distinguishes "not installed" from "installed but the daemon is not running"; with `DOCKER_HOST` set only `docker` is tried, since podman would answer for a different endpoint. The sidebar has one Docker group, and its host follows the focused terminal: a local shell — or no terminal at all — reads this machine, a connected SSH / Telnet session reads that host. Serial has no shell to exec in, so the group is absent there.
- List, start / stop / restart / remove, export an image as a tar — written on the daemon host at a picked path (`docker save -o`, with a directory picker) or streamed back to this computer — one-shot and streaming logs, the three-layer analysis report, container file browsing and entering a container's shell all work on both hosts. The shells get there differently: a jump-host container opens a new pane of that session with `docker exec -it …` typed into it (persisted as `postConnectCmd`, so a reconnect re-sends it), while a local one runs the exec as its own PTY (`open_local_docker_shell`, which picks `bash` when the image has it and `sh` otherwise).
- A log view normally rides the focused pane and the Files panel is normally a session section, but the group needs no session when its host is this machine — so neither action asks for one. With no pane on screen 「View Logs」 opens the log as a tab-bar entry that takes the main area (like a Settings tab), and opening a container's files shows the Files section over an empty workspace (only the Docker mode is offered there; SSH and ProxyJump point at a session).
- `analyze_host`: read-only analysis of a connected server (OS, kernel, arch, packages, installed tools).
- `analyze_docker_container` + `docker_container_logs`: inspect containers and stream their logs (`docker_logs_stream_start` / `poll_docker_logs` / `stop_docker_logs_stream`).
- **Docker log tabs & floating**: a container's logs can be opened as a dedicated log tab and popped out into a floating window. When a tab reconnects, its `postConnectCmd` (e.g. the original `docker exec`) is re-sent automatically so the pane stays consistent across reconnects.
- `command_help`: look up man-page / help text for a command on a connected server.
- UI panels: `DockerPanel`, `DockerLogViewer` (Docker's transport over the shared `LogViewer`), `DockerAnalysisPanel`, `HostAnalysisPanel`.

### Kubernetes

- The **K8s** mode in the activity rail follows the focused terminal the same way Docker does: a `K8sHostRef` is either `{kind:'ssh', jumpTabId}` — `kubectl` runs on the jump host of a connected SSH session — or `{kind:'local'}`, this machine's own CLI and kubeconfig. The scope (context / namespace / resource kind) sits on one summary line above the list and folds its pickers away when you do not need them; the row list is filtered by a search box. **All namespaces is the default** (switching contexts resets to it), so trouble in a namespace the kubeconfig does not name is visible immediately. In that mode the namespace label under each name is tinted with a stable colour derived from the namespace, so rows from different namespaces can be told apart at a glance.
- Ten resource kinds share one generic row shape (`K8sResource`) in `src-tauri/src/k8s_host.rs`: pods, deployments, statefulsets, daemonsets, services, ingresses, jobs, cronjobs, configmaps and secrets. Each row carries its status chip, `ready/total`, restart count and a one-line summary; a pod's summary is its image and the **node sits on its own line** underneath.
- Per row: open the manifest as a syntax-highlighted, editable YAML tab (apply goes through `k8s_apply_yaml`), scale deployments and statefulsets, delete with an in-app confirmation, and open pod logs in a tab that uses the same viewer as the Docker log tab (follow, colour, wrap, line numbers, timestamp/level highlighting) or a shell inside the pod — locally as its own PTY shell, on an SSH host as a split pane that types `kubectl exec` for you. The shell is probed (`/bin/sh`, then bash) before the PTY opens; when the image has neither — distroless / scratch, like coreDNS — the panel offers an ephemeral `kubectl debug` container instead of a command that could only fail.
- **Port-forwarding**: forward a pod/service port, see live forwards in the panel and reuse saved rules; the backend reports forwards over the same event channel the terminal uses, so a closed tab cannot leave an orphan forward behind.
- **Helm**: `helm_probe` says whether the CLI exists; the Helm tab lists releases in the namespace, opens values and revision history in their own tabs, and rolls back or uninstalls a release.

### Git panel

- The **Git** mode in the activity rail manages one repository at a time on the focused host — an SSH session through its exec channel, or this machine when no session is focused — with one UI and one command surface (`src-tauri/src/commands/git.rs`).
- Everything is the real `git` CLI (no bundled library): remote calls run `env LC_ALL=C GIT_TERMINAL_PROMPT=0 … bash -lc '<quoted command>'` over a fresh exec channel, local calls spawn `git` directly with `HideConsole`. `git_probe` finds the binary, including the usual Windows install paths.
- Status (porcelain v2), diffs (2 MB cap), paged history, branches and remotes; stage / unstage / discard / commit (with amend), branch create / switch / delete, abort merge or rebase, and `git init` for a plain folder.
- **Fetch / pull / push** stream `git-progress` events, can be cancelled with `git_cancel`, and pull is `--ff-only` — a non-fast-forward ends as `git_not_fast_forward` with a hint to merge in the terminal. A forced push exists only as `--force-with-lease` and always asks first.
- History shows a commit-graph lane column; expanding a commit lists its changed files, and a file opens its commit-scope diff. A read-only **blame** view is available per tracked file.
- Conflicts: the panel lists unmerged paths, offers ours / theirs / mark-resolved, a read-only three-way view (base / ours / theirs), and aborts an in-progress merge, rebase, cherry-pick or revert.
- **Stash** (push / pop / apply / drop), **clone** with progress, remote add / remove, `git init`, a bounded **repository scan** from the picker, and **local ignore** that appends to `.git/info/exclude` instead of editing the tracked `.gitignore`.
- `git.localBin` (Settings registry) pins the local executable when a GUI process has no Git in `PATH`; the picker's "git not installed" state accepts the path inline.
- Paths never reach a shell: remote arguments are quoted one by one, and the backend rejects absolute paths, drive letters, backslashes and `..`.

### AI assistant

- Chat panel (`AiChatPanel`) with two modes:
  - **Chat** (non-streaming `ai_chat_sync`).
  - **Agent** (streaming with tool calling, `run_agent_stream`) — a full agent loop that can call tools on the connected servers.
- **Two separate chats**: the inspector column's AI tab is the app-level conversation — it belongs to no terminal, opens with zero sessions running, and the backend refuses every shell tool for its runs. Terminal-bound help lives in each pane's own docked AI, where `run_command`, file reads and **Send to terminal** are available.
- **Multimodal input**: attach images to a message (the backend accepts `content` as structured multi-part via `openai_content`), so the model can reason about screenshots, diagrams, etc. Images can also be pasted straight into the chat input; click a thumbnail for a full-size preview.
- **Send to terminal**: send AI-generated code blocks or selected text to the active pane, routed by connection type (SSH, local shell, serial, Telnet). The text is inserted without being executed, so you can review it first.
- **Templates & re-send**: insert prompts from a template dropdown next to the image button; **edit and re-send** any previous message (re-runs from the edited content).
- **Pause**: abort an in-flight agent/chat generation with `cancel_ai_chat` and continue from where it stopped.
- **Multiple API endpoints**: save several `AiEndpointProfile`s, each with its own encrypted API key, endpoint URL, model, and system prompt. Select/apply one active profile. Legacy single-endpoint configs are migrated automatically.
- **Model fetching**: `list_ai_models` calls `{endpoint}/v1/models` to populate the model dropdown; manual entry is always available.
- **Agent tools** (dispatched to the Rust backend, which has `AppState` access): `run_command`, `analyze_server`, `list_directory`, `read_file`, `list_connections`, `search_help`, and more. Tool calls are grouped under their assistant message and surfaced as tool cards with lifecycle events (`pending` → `executing` → `done`/`error`). Bash code blocks in assistant messages get a one-click **copy** button.
- **Security**: API keys are encrypted at rest via an AES-256-GCM file vault (`encrypt_api_key` / `decrypt_api_key`). The encryption key is a machine-specific file (`vault.key`); no OS keyring is used.

### Data folder & database

- **Relocatable data folder**: pick any directory in Settings → Data and `wrolp.db`, `recordings/`, `connections.json` and the window config all move there. The choice is stored in a `data_root.json` anchor (kept in the default location) and applied on the next launch, which copies the data over when the target is empty and otherwise uses what is already there — nothing is overwritten.
- **Vault key option**: optionally carry `vault.key` along with the data folder on the next migration, making the folder portable as a whole. Off by default, so the key stays machine-anchored.
- **Database maintenance**: Settings shows the current `wrolp.db` size and how much of it is reclaimable, with a **Shrink now** action (`VACUUM`). Deleting sessions or migrating legacy recordings also releases the freed pages automatically once the freed space is worth a rewrite, so the database no longer keeps its old size after data is removed.

### Window & shell integration

- Custom titlebar (window `decorations: false`); window geometry/opacity persisted (`window.json`).
- **System tray** (on by default, switchable in Settings): closing the window parks the app (and its live sessions) in the tray while the icon is shown; with it hidden, closing quits. Tray menu: show/hide the window, hide the tray icon itself (with a confirmation that points back to Settings), switch to any open session, reopen a recently used connection or local terminal, and quit (with a confirmation).
- Auto-updater (GitHub release endpoint — set a real `pubkey` in `tauri.conf.json` before shipping). An **auto-check on launch** toggle in Settings controls whether a new version is probed at startup; the manual "Check for Updates" action is unaffected.
- Persistent connection configs (`connections.json`, encrypted — it also stores workspaces) and SQLite DB (`wrolp.db`, WAL mode) under the OS config dir + `wrolp-terminal/`.

### Keyboard shortcuts

- Every combination key the app binds lives in one table (`src/lib/keybindings.ts`), and **Settings → Shortcuts** edits it: click a row's key, press a new combination, and the next keystroke obeys it. Search matches either the action or the combo.
- A binding matches exactly, modifiers included — `Ctrl+B` does not also fire on `Ctrl+Alt+B`. Each row can be unbound, restored on its own, or reset as a whole; overrides persist in `localStorage`.
- Keys the shell or the system cannot do without (Tab, Enter, Ctrl+C/V/X/Z/D/W) are refused, and readline's other control keys bind with a visible warning that they stop reaching the shell. `Tab` in particular stays the shell's completion key everywhere.
- Defaults: `Ctrl+K` palette · `Ctrl+Shift+P` snippet list · `Ctrl+Shift+H` command history · `Ctrl+Shift+F` dual-pane files · `Ctrl+B` / `Ctrl+Alt+B` sidebar · `Ctrl+J` / `Ctrl+Alt+J` panel · `Ctrl+Alt+I` inspector · `Ctrl+\` split · `Alt+/` completion · `Shift+PgUp/PgDn/Home/End` scrollback · `Ctrl+S` save · `Esc` close pop-up.

## System Dependencies

### Linux (Debian/Ubuntu)

```bash
sudo apt-get install -y pkg-config libdbus-1-dev libssl-dev libgtk-3-dev libjavascriptcoregtk-4.1-dev libsoup-3.0-dev libwebkit2gtk-4.1-dev
```

### macOS / Windows

No extra dependencies.

## Installation

### 1. Install Rust Toolchain

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

### 2. Install Frontend Dependencies

`yarn.lock` is committed, so prefer `yarn`:

```bash
yarn        # or: npm install
```

## Development

```bash
yarn tauri dev      # or: npm run tauri dev
```

Tauri 2 auto-starts the Vite dev server via `beforeDevCommand` before loading the frontend.

Frontend-only dev server (no Rust/SSH — useful for UI work):

```bash
yarn dev
```

### Debugging the Rust backend

- **Logging**: backend diagnostics use `eprintln!` to stderr (visible in the `yarn tauri dev` terminal). Add `eprintln!("[module] ...")` where needed.
- **Static checks / tests**:
  ```bash
  cd src-tauri
  cargo check                 # type-check
  cargo build                 # debug build
  cargo clippy                # lints
  cargo test                  # all Rust unit tests
  cargo run --bin ssh_test    # standalone russh connectivity probe (src/ssh_test.rs)
  ```
- **Breakpoints**: a `.vscode/launch.json` (`Debug Tauri (dev)`, CodeLLDB extension) builds and launches the binary with `RUST_BACKTRACE=1`. Note it launches a standalone process — don't also run `yarn tauri dev` simultaneously. For most backend work, `eprintln!` logging via `yarn tauri dev` is the usual workflow.
- **Gotchas**: terminal output is polled (`poll_output`) not event-streamed; new `#[tauri::command]`s require a backend rebuild (restart `yarn tauri dev`).

## Build

```bash
yarn build:clean     # cleans its own target dir first, then builds — use this for a shippable bundle
yarn tauri build     # incremental dev build into src-tauri/target/
```

`build:clean` builds an MSI for both Windows architectures — x64 and arm64 — into `src-tauri/target-release/` (bundles at `target-release/<triple>/release/bundle/msi/`), so cleaning never fights rust-analyzer or a running dev build over files in `src-tauri/target/` — on Windows that lock makes `cargo clean` fail with `os error 5`. Bundle target is `["msi"]` only.

The arm64 half needs its Rust target, the MSVC ARM64 toolset and LLVM's clang (`aws-lc-sys` and `ring` both refuse plain `cl.exe` on Windows ARM64):

```bash
rustup target add aarch64-pc-windows-msvc
# Visual Studio Installer -> Build Tools -> Individual components:
#   "MSVC v143 - VS 2022 C++ ARM64/ARM64EC build tools"
#   "C++ Clang Compiler for Windows" (clang / clang-cl)
```

The Clang component installs under `VC\Tools\Llvm\x64\bin` but does not add that directory to `PATH`; `clang.exe` must be reachable by name for `ring`'s build script.

After a successful build only each target's `release/` is kept: `debug/`, `tmp/` and cargo's `.fingerprint` cache are deleted to reclaim disk, so the next release compiles the dependency tree again. Set `RELEASE_KEEP_TARGET=1` to keep them (useful while iterating on the packaging steps).

### Clean Rebuild

```bash
yarn clean           # dev output: cargo clean + remove dist/
yarn tauri build
```

`yarn clean` is the dev-side clean and needs `src-tauri/target/` to be unlocked (close the app, or restart rust-analyzer, if Windows reports access denied). Releases never touch that directory.

## Release

```bash
gh auth login -h github.com

yarn run publish
```

`publish` wipes its own target dir (`src-tauri/target-release`) and only then builds, so a release bundle never inherits objects — icons above all — from an earlier build, and the clean cannot be blocked by locks in the dev target. It builds x64 and arm64, uploads both MSIs, and writes a `latest.json` carrying a `windows-x86_64` and a `windows-aarch64` entry so each architecture updates itself. Once the build succeeds, everything under that dir except each target's `release/` is pruned to reclaim disk. Set `RELEASE_SKIP_CLEAN=1` to reuse the existing output while iterating on the packaging steps.

## Testing

### Rust unit & integration tests

```bash
cd src-tauri
cargo test                 # run all Rust unit tests (#[cfg(test)] in local_fs, ai_term, …)
cargo run --bin ssh_test   # standalone russh connectivity probe binary
```

- Backend unit tests live inside each module (e.g. `local_fs.rs`, `ai_term.rs`) using `#[cfg(test)]` + `#[tokio::test]`, covering pure logic (path parsing, protocol (de)serialization, RemoteFs adapters, config validation, …).
- Prefer adding unit tests for pure-logic features; for real network/process behaviour use a standalone binary such as `ssh_test` as a smoke probe.

### Frontend E2E (Playwright + mocked IPC)

E2E is powered by Playwright, Phase 1: the Vite frontend (`yarn dev`) runs in a real browser, and the Tauri backend is stubbed by injecting a fake `window.__TAURI_INTERNALS__` (see `e2e/ui/helpers/tauriMock.ts`) — **no Rust build required** to verify the UI.

```bash
# install Playwright browsers on first run
npx playwright install

# run all E2E
yarn test:e2e              # equivalent to npx playwright test

# custom port (CI, or when 1420 is already taken locally)
E2E_PORT=1430 yarn test:e2e
```

- Specs live in `e2e/ui/` (e.g. `terminal.spec.ts`, `connections.spec.ts`, `command-list.spec.ts`, `app-boot.spec.ts`).
- The backend stub lives in `e2e/ui/helpers/tauriMock.ts`: it returns fixed/parameterised responses keyed by the `invoke` command name, so frontend behaviour can be verified without a real SSH server / file server.

## Tech Stack

- **Frontend**: React 19 + TypeScript + xterm.js + Monaco editor + Vite + SCSS
- **Backend**: Tauri 2 + Rust (tokio) + russh / russh-sftp
- **SSH**: pure-Rust [`russh`](https://github.com/warp-tech/russh) async SSH client
- **IPC**: Tauri `invoke` commands + frontend polling for terminal output (Windows background-task workaround). Tauri events are used only for the few push notifications the UI cannot poll: `connection-closed`, `connection-suspect`, `connection-ok`, `transfer-progress`, `tunnel-changed`, `ai-term-mark`, `native-drag-drop`, `baud-detect-progress`.
- **Storage**: everything lives under one relocatable data folder — `window.json` (window geometry, opacity, recording and keepalive settings), an **encrypted** `connections.json` (connections and workspaces), `wrolp.db` (SQLite, WAL: session index, command sets, snippets) and `recordings/` (per-session NDJSON event files); encrypted secrets via an AES-256-GCM file vault (no OS keyring).

## Conventions

- Types shared with Rust use `#[serde(rename_all = "camelCase")]` on the Rust side and matching camelCase interfaces in `src/types.ts`.
- Frontend formatting is enforced by Prettier (`.prettierrc`: singleQuote, no semi, printWidth 100) — run `yarn format`.
- Backend commands live in focused submodules under `src-tauri/src/commands/` (e.g. `serial.rs`); a new command must also be registered in the `generate_handler!` list in `src-tauri/src/lib.rs`, and its frontend wrapper goes in `src/commands.ts`.

## License

Released under the [MIT License](./LICENSE) (Copyright (c) 2026 Wrolp). In short:

- You may freely use, copy, modify, merge, publish, distribute, sublicense and sell copies of this software, including for commercial purposes.
- The copyright notice and this license notice must be included in all copies or substantial portions of the software.
- The software is provided "as is", without warranty of any kind, express or implied; the authors or copyright holders are not liable for any claim, damages or other liability.

## Acknowledgements

- [russh](https://github.com/warp-tech/russh) — pure-Rust async SSH client
- [Tauri](https://tauri.app/) — the app framework
- [React](https://react.dev/) — UI library
- [xterm.js](https://xtermjs.org/) — terminal rendering
- [Monaco Editor](https://microsoft.github.io/monaco-editor/) — code editor
- …and many other open-source libraries that make this project possible.
