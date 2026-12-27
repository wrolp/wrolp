# Wrolp Terminal Release Notes

[中文文档](./RELEASE_NOTES.zh.md) · [English](#)

---

## v0.0.16 — 2026-12-27

This release adds **ZMODEM file transfer** over any terminal session — SSH, local/WSL, serial, Telnet and BMC SOL — together with a **connection-group tree** in the sidebar, a **command usage card** backed by cached device `--help` data and argument-level completion, and titlebar / pane layout refinements.

### Features

- **ZMODEM transfer** — right-click a terminal to receive from a remote `sz` or send to a remote `rz` (lrzsz-compatible) on SSH, local / WSL, serial, Telnet and BMC SOL sessions. A pure-Rust protocol core (CRC-16 / CRC-32, ZDLE escaping, chunk-boundary tolerant decoder, `.part` staging with atomic rename) taps raw bytes before UTF-8 decoding so frames never reach the terminal, recordings or AI captures. Auto-receive on `ZRQINIT`, progress in the transfer queue, configurable auto-receive, download folder and upload command (`rz -be`), and `Ctrl+C` cancels a stalled handshake.
- **Connection groups** — the sidebar shows a nested group tree with explicit group commands, subtree operations and escaped paths; group names keep their casing and deletion asks through the in-app confirmation dialog.
- **Command usage card** — `Alt+Shift+/` opens a usage card with synopsis, flags, version, source and a scrollable `--help` body; clicking a flag inserts it without running. A built-in usage pack (switchable in Settings) backs offline completion, `--help` bodies are probed on demand and cached per device and version (including GBK decoding and cmd `/?`), usage-cache statistics and clearing live in Settings, and the AI `search_help` tool reuses the cache first.
- **Argument completion** — flag values, PowerShell / cmd parameter styles (`--flag=value`, `-Flag:value`, `/Flag`), an `Alt+/` hint beside the ghost suggestion tail and per-command history run counts.
- **Terminal** — a configurable clear-input shortcut (default `Ctrl+U`).
- **Titlebar and panes** — workspace tabs are merged into the titlebar; narrow windows fold titlebar actions into an overflow menu; the pane header row can be hidden and reappears when hovering the top edge.
- **Network tools** — FTP / HTTP / TFTP server settings persist across launches, and the HTTP server panel shows local access URLs (LAN addresses and hostname).

### Fixes

- **Terminal** — repeated Enter presses on an empty prompt are coalesced while the shell is slow; slow completion requests are cancelled and completion UI hides during cooldown; completion timeouts are reported neutrally; Enter still picks ghost candidates while Alt is held; the usage card keeps its height while switching symbols and closes on Enter.
- **Connections** — group name casing is preserved in sidebar headers; deleting a group uses the in-app confirmation dialog.
- **Command usage** — wrapped flag descriptions are joined, cmd-session tools resolve through `cmd.exe`, and cmd `/` flag extraction is fixed.
- **UI** — tooltips hide when their hovered anchor stops rendering.
- **Dependencies** — `koa` bumped to 3.3.1 via resolutions for GHSA-hmmp-q352-cg4j.

### Internal

- New `src-tauri/src/modem/` pure-Rust ZMODEM core (CRC, framing, receiver/sender state machines, session registry) with unit tests including captured lrzsz headers, plus raw-byte taps on all five terminal session kinds.
- New e2e coverage for the connection group tree, nettools HTTP server access URLs, command usage, ghost completion, pane header hiding and `cd` suggestions.
- Docs: user guide refreshed for terminal completion, usage card, input shortcuts and tray behavior; README documents ZMODEM terminal transfer.

---

## v0.0.15 — 2026-12-19

This release turns **SPICE** and **VNC** into full remote desktops — video codecs, audio, USB and smartcard redirection, host-folder sharing, TLS, multi-monitor and expanded authentication — unhides the **BMC (IPMI SOL)** connection kind, extends the network scanner with a ping sweep and UDP scan, and rounds out the file panel and transfer list with drag-move, chmod, sorting, per-file pause and retry.

### Features

- **SPICE console** — plays host audio from the playback channel, shares a host folder over the WebDAV channel, redirects USB devices and smartcard readers into the guest, supports multi-monitor desktops, decodes MJPEG / H.264 / VP8 / VP9 video streams, offers preferred image compression, wraps every channel in TLS and opens read-only.
- **VNC console** — TLS-wrapped RFB, UltraVNC RA2 / RA2ne / RA2_256 / RA2ne_256, Apple ARD DH and macOS SRP / RSA1 logins, Tight / Hextile / RRE and 16bpp decoding, server cursor shapes, a Xinerama screen picker, continuous updates and selectable colour depth.
- **Console controls** — a send-keys menu for both VNC and SPICE (Ctrl+Alt+Del, Alt+Tab, Alt+F4 …), zoom controls, a hand tool for panning, PNG screenshots, canvas controls moved into the pane header, and a floating console toolbar that collapses and drags.
- **Clipboard** — VNC gains RFB cut-text sync and shares a live master switch with SPICE; per-direction switches ("Accept clipboard from the console" / "Send clipboard to the console") live in Settings → Security.
- **BMC (IPMI SOL)** — the BMC connection kind is visible in the connection editor again, and BMC SOL terminals offer ghost completion.
- **Network scan** — ICMP ping sweep and UDP port scan, shorthand / multi-line / comma-separated targets in a resizable textarea, per-result save for SSH / Telnet / VNC / SPICE, and RFB detection.
- **Files** — drag files and folders to move them, date and permissions columns with sorting and view toggles, folder child counts and selected item totals, double-click to open with Explorer-style Shift multi-select, current connection user in the panel, and a chmod permission editor.
- **Transfers** — pause and resume one file at a time with elapsed and ETA, and retry / resume UI for interrupted transfers.
- **Terminal** — ghost completion suggests each device's own shell history on SSH connect; Right Arrow applies a new-argument ghost tail; pane border radius reduced to 5px.
- **Layout** — the sidebar and inspector can be resized freely, the activity rail is narrower, and the tab band sits lower.

### Fixes

- **Terminal** — a dropped session retries from the focused pane on Enter, retry overlays sit above the WebGL canvas, and a late welded repaint row stays out of command history.
- **VNC / SPICE** — auto-reconnect stops after authentication failures, decoder errors surface in the tab, the canvas box fits the framebuffer aspect ratio, and panes in a float window render as canvases.
- **VNC** — cursor visibility masks are consumed, palette indexes inflate through the stream named by the control byte, Tight's control byte and colour-map header follow the spec, and RRE-encoded frames decode.
- **SPICE** — smartcard and usbredir link on their own protocol channels, the VDagent clipboard rides the main channel, and the send-keys and paste buttons no longer overlap.
- **Files** — SFTP close is awaited so copied files are complete, root switching uses an in-app confirmation dialog, and the drag highlight stays above the path bar.
- **Connections** — VNC auth uses the shared username field, only the console options section scrolls, serial / baud / tunnel suggestion lists use overlay scrollbars, and the form alignment is fixed.
- **Settings** — paste-mode and ghost-accept selects fit their labels.

### Internal

- Extended VNC RFB protocol layer (new encodings, security types, TLS wrapping) and SPICE channels (playback, WebDAV, usbredir, smartcard, video codecs, TLS).
- Added e2e coverage for VNC console tools, macOS SRP / RSA1 login, SPICE send-keys, floating console windows and terminal retry overlays.
- README updated for the expanded VNC client, SPICE consoles and scan additions; new CodeLLDB F5 launch config for a full dev instance.

---

## v0.0.14 — 2026-12-06

This release adds two remote-console protocols — **VNC (RFB)** and **SPICE** — next to the terminal, deepens the **Kubernetes** panel, and gives the app a **system tray**, resumable SFTP downloads, and a round of terminal input and rendering fixes. An IPMI SOL console is present but hidden behind a disabled entry until it is verified on real hardware.

### Features

- **VNC console** — an RFB 3.8 client that lives in a normal tab: password and VeNCrypt authentication, server-side cursor shapes, clipboard sync, key and pointer input, and the same split, float-window and theme treatment as a terminal.
- **SPICE console** — display, inputs, cursor and clipboard channels (clipboard through the spice-vdagent protocol), delta frames, paste and scancode-correct typing, with input latency cut on a busy link.
- **Kubernetes** — the panel shows the cluster version and each resource's status; a manifest opens in a Monaco tab with sticky scroll and tail room; the pod image is probed for a shell and offers `kubectl debug`; logs, manifests and Helm share tabs in a more compact panel; resources filter by status chips; workloads can be restarted, stopped and started.
- **Docker** — container rows show published port mappings, and an image exports to a tar either on the server or locally.
- **System tray** — a tray icon with a session switcher and a configurable close action; hiding the icon asks for confirmation, and the visibility switch lives in the switcher.
- **SFTP resume** — an interrupted download continues from the bytes already on disk after a reconnect instead of starting over.
- **Terminal input and rendering** — keys pass through while an IME is composing, keystroke echo flushes through the single-flight poll, the WebGL renderer recovers from a lost context, and a resize no longer repaints the whole screen.
- **Files** — delete several selected entries at once, each finished transfer row dismisses on its own timer, and a transfer list is scoped to its own connection.
- **Settings** — smooth scrolling and wheel speed are exposed.
- **Nettools** — path fields remember a removable history.
- **Home and connections** — the two recency lists can swap sides; VNC, SPICE and BMC rows show their real protocol; the connection editor gains a save-and-open action, and the automatic update check gets a setting.

### Fixes

- **Terminal** — a failed connection no longer leaves a silent blank pane; a repainted stale command stays out of the next history entry; Tab or a paste that rewrites the line drops the grey completion tail; the `cd` panel no longer leaves that tail behind; every cwd change runs through one ordered chain; a shell that ends clears the connected dot; the `ls` hover card anchors to the viewport instead of the page bottom; the output chunk cap was widened so a large burst is no longer falsely truncated.
- **Files** — a container directory with neither `ls` nor `stat` still lists, and a listing failure renders one card instead of a retry loop.
- **Docker** — lifecycle operations are allowed to finish gracefully.
- **Sidebar and tunnels** — the overlay scrollbar stays in step with list content, and tunnel row actions appear only on hover.
- **Commands** — parameter rows order by their placeholders.
- **Dependencies** — rsa 0.10 (Marvin advisory), the minimatch / cookie / glib advisories, the updater plugin 2.14.1, and the 2026-11 batch (russh, rustls, zip).
- **Misc** — scan progress is batched into far fewer events, the reconnect hint points at the right button, and dev builds skip the update check.

### Internal

- New VNC (`vnc_rfb.rs`) and SPICE (`spice_client.rs`) backends; Docker and Kubernetes now draw logs with one shared viewer.
- The K8s shell probe, listing card and YAML tab carry tests, and stale e2e specs were realigned.
- IPMI 2.0 / RMCP+ SOL stack (`bmc_ipmi.rs`, `commands/bmc.rs`) and a developer `ipmi_sim` binary; the BMC connection entry stays hidden until the console is verified on real hardware.
- Release builds also emit Windows arm64 MSIs.

---

## v0.0.13 — 2026-11-16

Gives the window to the terminal with a **minimal mode**, pops a pane out into its own OS window, and finishes replacing the last OS-drawn surfaces — native tooltips and select popups — with themed ones. The terminal learns to read zsh + powerlevel10k and CJK prompts, a local container shell browses its container's filesystem, the editor detects and colours config-file languages, and two dead ends gain a way out: saving a file the login user cannot write, and cloning into a folder named after the repository.

### Features

- **Minimal mode** — Ctrl+Shift+Z (or the titlebar button) unmounts the titlebar, rail, sidebar, tab bar, panels, inspector and status bar, leaving the window to the terminal; the saved layout is untouched, so exiting restores the previous arrangement. A hover-only top strip carries the drag surface, the window controls and the way out, and `ui.minimalFullscreen` can take the OS fullscreen too.
- **A pane in its own OS window** — a popped-out terminal pane moves to a real undecorated window with the app's titlebar, carrying its screen and tab context; docking back keeps the scrollback, and the float window carries the per-pane recording, reconnect and an AI column bound to that session. A window that takes a live pane attaches to the session instead of reconnecting, so the shell the user is working in is never replaced.
- **Themed select lists** — the OS popup and its unthemed hover highlight are gone (an in-DOM listbox draws the list); a long list now shows the app's own scrollbar thumb instead of an invisible OS overlay, opens above or below from its natural height against the room on each side, and no longer snaps back to the selection while the wheel has scrolled it.
- **Themed tooltips** — every native `title` hover renders as a rounded, multi-line themed tooltip; nested titles no longer show two tooltips, and a right-click menu always paints above the label of the row it was opened on.
- **Command list** — Manual / Name / Recent sort modes with a reset; snippets drag-reorder in the connection view; each group header carries a "+" already scoped to that group; row actions no longer shift the rows; the command field explains the `${name}` placeholder.
- **Git panel** — an AI drafts a Conventional Commits message from the staged diff (nothing commits until Commit is pressed); a clone destination follows the URL's project name, shows git's progress and can be cancelled, removing only the tree it created; a coloured commit graph, branch/tag labels and paged history (100 → 1000, Load all, overlay scrollbar); repository scanning walks dot-directories.
- **Save files the login user cannot write** — "Save with sudo" stages the bytes over SFTP and runs `sudo -S cp` on an exec channel (password only over stdin, temp file removed on every path), and "Save as another user" verifies the credentials and can be one-shot. A failed save stays in a banner, so the typed text is never lost.
- **HTML preview** — an HTML file opens in a sandboxed iframe (scripts cannot run in the app's origin).
- **Editor languages** — a name that says nothing is backed by the content (shebang, Vim/Emacs modeline, first-line markup), and the name table covers systemd units, shell rc files, `.env.*`, `ssh_config` and its drop-ins. An SSH Config grammar is registered, Ctrl+/ line comments work in nginx / properties / sshconfig / Makefile / Dockerfile, and ini is re-tokenised so `key: value`, indented or dotted keys and unquoted values no longer render as one colour.
- **Terminal `cat` highlighting** — output is coloured from its content too, an unknown filename falls through to the editor's name table, and `ssh_config` gets its own tokenizer.
- **Connections and Home** — rename a group in an app-styled modal (empty names are refused, Esc closes); a recent row can be forgotten without deleting the connection; local terminals are scoped to the workspace that created them; the connection editor is a draggable window above the command list.
- **Terminal fonts** — font family dropdown, size, line height and cursor shape, with a live preview; the Nerd Font stays in the fallback chain.
- **Status bar** — the bottom drawer can be hidden from the bar entirely; Ctrl+J on a hidden drawer opens it expanded.
- **Titlebar and panels** — the top-right shortcut opens the network scan (with its own radar glyph), the hosts panel uses the same scan glyph, and the Sessions panel is now Recordings.

### Fixes

- **zsh + powerlevel10k** — the prompt is read as a rendered row, the submitted line up to the caret (past the right prompt), and the row p10k repaints without SGR is repainted once. Live recolouring, submitted-line colour, `ls` links, command history and `cd` tracking work under zsh again.
- **CJK prompts** — the live input line is measured in buffer cells, not characters, so a Chinese prompt keeps its `#` and the first keystroke after a command no longer erases the prompt.
- **Prompt parsing** — starship's `[Docker]` decoration is no longer taken for a working directory (`ls` links no longer resolve to `[Docker]/name`), and emoji are measured with Unicode 11 widths so they stop swallowing the following space.
- **Local container shells** — a local `docker exec` / `kubectl exec` PTY browses its container's filesystem instead of the Windows drives: the inner cwd is seeded right after the shell opens, that directory's map is prefetched so a bare `ls` is painted by kind, and a failed `cd` keeps the previous directory.
- **Menus** — every destructive action reads red (not only the tab menu's), and a menu is never covered by the tooltip of its own row.
- **Docker** — the container ID chip is no longer selectable.
- **Kubernetes** — the saved context / namespace scope survives an empty-namespace validation.
- **Local terminals** — the section's collapsed state persists across restarts.
- **Minimal mode** — the exit button sits in the centre of the bar rather than the left corner, and its decorative chevron is gone.
- **Prompt colours** — the palette black is darkened so prompt segments stay readable on the dark theme.
- **Release builds** — bundles build in their own target directory, so a clean cannot be blocked by rust-analyzer holding files open; the target is pruned to `release/` only after a build.

### Internal

- `SelectOverlay` (in-DOM listbox with the shared scrollbar thumb), `TooltipProvider` (title interception plus menu yielding), `MinimalModeBar`, and a serialized screen hand-over (`attachOnly`) for the float window.
- New `forget_recent_entry` command and `lsFsTarget` module (resolves `dockerLocal` / `k8sPod` for local exec shells).
- Language detection lives in `src/editor/languages.ts`, pinned by a Node self-check (`tests/check-lang-detect.mjs`); 26 e2e specs were added this cycle.
- `cargo fmt` applied across the backend; README screenshots refreshed.

---

## v0.0.12 — 2026-11-07

Adds two working modes — **Kubernetes** and **Git** — that bring pod logs, exec, port-forwards and Helm into one panel, and cover status, commits, history, conflicts, stash and blame in another. Alongside them: single-instance protection, a hideable status bar, namespace-tinted resource lists, and a batch of upload and terminal reliability fixes.

### Features

- **Kubernetes panel** — a new K8s mode in the activity rail whose host follows the focused terminal: an SSH session runs `kubectl` on its jump host, and with no terminal it uses this machine's CLI and kubeconfig. Context and namespace pickers plus a search box; ten kinds (pods, deployments, statefulsets, daemonsets, services, ingresses, jobs, cronjobs, configmaps, secrets) share one row model, and a pod row shows its image with the node on its own line. Per row: view / edit YAML and apply it, scale, delete behind a confirmation, read logs once or stream them with ANSI colours, open a shell inside the pod (its own PTY locally, a new split that types `kubectl exec` on an SSH host), browse the pod's files, and forward a port (saved rules included). Dialogs in the panel drag by their header, and each host keeps its own selection across rail switches.
- **Helm mode** — the panel's other tab: probes whether `helm` exists, lists releases in the namespace, shows values and revision history, rolls back, uninstalls, and installs / upgrades (values over stdin, optionally waiting for the rollout).
- **All namespaces by default, with namespace colours** — the namespace picker now starts on All namespaces, and changing context returns to it, so trouble in a namespace the kubeconfig never names is still visible. In that mode the namespace label under each name takes a stable colour derived from the namespace, and no two namespaces on screen share one (colour only — no badge), so a mixed list sorts itself out at a glance.
- **Git panel** — a Git mode that manages one repository at a time on the focused SSH session or this machine: status (porcelain v2), per-line diffs, stage / unstage / discard (listing the paths that will be deleted), commit and amend, `git init`; branch create / switch / delete; history with commit-graph lanes that expands into the commit's changed files, each opening its commit-scope diff; remote add / remove; fetch / pull / push (pull is `--ff-only`, and a forced push is always `--force-with-lease` behind a confirmation). With several remotes, network verbs use the branch's tracked one.
- **Conflicts, stash, blame and repository handling** — conflicted paths can take a side (ours / theirs) or be marked resolved, with a read-only three-way view (base / ours / theirs) and an abort for merge / rebase / cherry-pick / revert. Stash supports push (untracked optional), pop, apply and drop. The blame dialog lists commit, author, time and content per line. From the empty state you can `git init`, clone with progress, or scan a folder for repositories — and switch back to the picker after opening one. An untracked file can be ignored **locally**, appending only to `.git/info/exclude` instead of touching the shared `.gitignore`.
- **Configurable local Git executable** — the `git.localBin` setting: a GUI process on Windows often has no Git in `PATH`, so the path can be pinned; a path that does not answer `--version` is reported with the reason instead of silently falling back to auto-detection (local machine only).
- **Single-instance protection** — launching the app again no longer starts a second process: the existing window is restored, shown and focused, and `wrolp.db`, the connection config and `vault.key` are never opened by two instances at once.
- **Hideable status bar** — Settings → Appearance gains "Show the status bar" (on by default). With it off the strip takes no space, and connection state stays readable from each pane header.
- **AI conversations persist and are visualised** — conversations are stored and can be reopened from the Conversations panel; an agent run's call flow is drawn as expandable graph nodes; templates are managed by group, with custom templates and actions at the top of the picker. The inspector's AI is an app-level chat now (usable with no terminal open) and leads with its endpoint.
- **Duplicate a connection or local terminal** — right-click a saved connection or local terminal to get a copy right below it.
- **Docker images view** — a new image list, and tighter container rows that lead with a state mark and give the container ID its own line.
- **Record button** — the pane header's recording toggle is a record button now (a steady red dot, no pulse).
- **Language follows the system** — the default language follows the OS, and can still be pinned to Chinese or English.
- **Session list in narrow panels** — the toolbar verbs and row actions collapse into a menu instead of squeezing the breadcrumb.

### Fixes

- **Upload progress and speed** — directory and drag-dropped uploads now tick from the Rust side per 4 MiB chunk, so a single multi-GB file keeps a moving bar and a live speed instead of jumping from 0 % to done; single-file uploads drop from 4 MB to 64 KB chunks so a slow link no longer looks frozen.
- **Cancelling an upload cleans up** — cancelling (or a failed write) removes the incomplete remote files this upload created; files that finished before the cancel stay, and a destination that already existed is never deleted.
- **Transfer list** — finished rows are dropped even while another transfer is still in flight.
- **Terminal** — every terminal shares one poll loop, background tabs poll less often and hidden workspaces pause; a nested shell no longer prints a second prompt after `ls`; `ls` after `cd ~` no longer lists the previous directory; clicking a file in a stale `ls` listing follows it to its new location; a port bound to an IPv6 address in `netstat` is no longer painted as part of the address; the next keystroke after a submitted command no longer sticks to the previous one; the recording mark no longer pulses.
- **Sessions and app shell** — serial and Telnet tabs close on disconnect, save failures are surfaced, and connection-list / workspace load failures report instead of leaving a blank area; session lifecycle, config writes and upload cleanup were hardened.
- **Git** — network verbs use the branch's tracked remote (they used the first one, which could push somewhere unintended); the discard confirmation lists the paths it will delete.
- **Docker** — the log viewer updates incrementally instead of re-rendering the whole buffer.
- **Editor** — `.sh` files use the self-registered shell grammar rather than Monaco's built-in one.
- **Copy and accessibility** — remaining hard-coded strings are localised, toasts are reachable by screen readers, and the split / inspector seams' styling and tests match the gradient highlight that is actually drawn.
- **Dependencies** — the `source-map-js`, `vite`, `zod` and `russh` Dependabot advisories are cleared.

### Internal

- New `k8s_host.rs` + `K8sPanel` with port-forward / log-stream / Helm command groups; new `src-tauri/src/git/` (parse, status, branch, conflict, history, remote, stash, scan) with 30 Git commands, fronted by `useGit`, `GitPanel`, `GitDiffView`, `GitBlameView` and `GitMergeView`.
- New pure modules `src/lib/gitGraph.ts` (commit-graph lanes) and `src/lib/k8sNamespaceColor.ts` (namespace palette), both pinned by tests that need no backend.
- Three performance passes this round: one shared terminal poll loop, incremental Docker log rendering, per-chunk upload reporting.
- The release script only builds and uploads from a commit that carries the version tag, so a bundle can no longer come from the wrong commit.

---

## v0.0.11 — 2026-10-21

Turns Home into a tab you can keep, gives the two recent lists their own size, and moves every keyboard shortcut into one table that Settings can rebind. Plus a launch that no longer flashes console windows, the new app icon finally reaching the exe, and build/release fixes that had been quietly making rebuilds lie.

### Features

- **Home stays one click away** — Home is now a fixed first tab instead of only what stands behind an empty stage, so the page that leads back into everything no longer disappears the moment a session opens. "Always show Home" (on by default) sits both on the Home page and in Settings → Appearance; its × unpins the tab rather than closing a session, and a toast says where it comes back from. The pane title's clipped descenders (g / p / y) are fixed in the same pass.
- **Remote hosts and local terminals are separate recent lists** — they used to share one six-row card, so "recent" said nothing about which kind of thing was recent and the seventh entry was unreachable. Home now shows two cards taking the row together, each with its own count in Settings → Appearance (1–50, both default to 10), and each falls back to its own saved entries so one category's history no longer hides the other's. The backend still keeps 100 recency rows either way.
- **Every shortcut is rebindable** — all combos now come from one table, and Settings → Shortcuts lists them by group with a recorder per row. A combo already taken is refused by the name of the action that owns it, a reserved key is refused outright, and a combo the shell itself uses is accepted with a caution. Rows show their default once overridden, each can be reset or unbound, "Reset all" restores everything, and the hints in the titlebar and tooltips follow the new binding on the next keystroke.
- **The AI chat's mode picker is an icon dropdown** — the native `<select>` flashed a white popup inside the WebView and claimed a full label's width in the input toolbar. Mode labels stay discoverable from the themed menu.

### Fixes

- **No more console windows flashing at launch** — the app is a `windows_subsystem = "windows"` binary, so every console child it spawned got a brand-new window from Windows: the startup Docker probe's two commands (`docker --version`, then `docker version --format …`), plus `wsl.exe`, `powershell.exe`, `reg query` and `cmd.exe` elsewhere. All of them now run with `CREATE_NO_WINDOW`; ConPTY shells and `explorer` are deliberately untouched.
- **The new app icon actually ships** — the exe kept embedding the previous icon even when rebuilt after the change: `tauri-build` does not watch `icons/`, and `build.rs` declaring `rerun-if-changed` for the manifest replaced cargo's default package-wide watch, so the stale resource was linked again. The icons directory and `tauri.conf.json` are watched now — a rebuild is all it takes, no `cargo clean`.
- **The command list's search row lost its boxes** — the field autofocuses when the panel opens, so its focus ring was permanent blue furniture, and the By connection / By group control drew a second box inside it. The row keeps its recessed well and steps its background up on focus instead; only the divider between the two segments remains.
- **A recalled command retires the grey tail** — ↑ history recall replaces the input line without a keystroke of its own, so the ghost completion's tail could stay painted over text it no longer described.
- **`tauri dev` no longer dies while cargo writes `src-tauri/target`** — Vite's watcher walked into the Rust build output and, on Windows, hit EBUSY on a file cargo held open. That killed the dev server and with it `beforeDevCommand`, so the app never came up. Nothing under `src-tauri` needs HMR.
- **`yarn run publish` stopped printing DEP0190 and stopped needing a shell** — `npx` is a `.cmd` shim on Windows that Node cannot spawn without `shell: true`, and Node ≥22 deprecates an args array combined with it. The release scripts now run the Tauri CLI's own entry with the running `node`, and call `gh` without a shell at all.

### Internal

- `build.rs` watches `icons/` and `tauri.conf.json`; `cargo clean` is no longer part of the icon workflow
- `scripts/release.mjs`, `scripts/gen-latest-json.mjs` and `scripts/upload-release.mjs` spawn without `shell: true`, signing included
- README documents the `gh auth login` + publish steps
- New shortcut registry (`src/lib/keybindings.ts`), `ShortcutsPane`, `useShortcuts`; `App.tsx` / `Terminal.tsx` / `FileEditor.tsx` read bindings through it
- Regression specs for rebinding (conflicts, reserved keys, reset), the ghost tail retiring on history recall, and the `cd` list

---

## v0.0.10 — 2026-10-11

Gives the terminal something to complete from: command history is persisted and reachable from every pane, a grey tail continues what you are typing, and the commands installed on each device are indexed once and fed into those candidates. Adds a device identity taken from the host key, with an optional strict check and a new Security settings pane. Plus fixes to `ls` links, the live-line recolor, toasts, the file panel's up button and Docker "Enter Shell".

### Features

- **Persisted command history** — every command you run is stored, with the tab type and the host it ran on, and survives closing the terminal or restarting the app; the newest 300 are kept
- **Command-history dropdown** — `⌃ History` in the pane's status bar, or Ctrl+Shift+H for the focused terminal: rows grouped by This terminal / All terminals, ↑/↓ walk the list, Enter puts a command on the input line WITHOUT running it, Esc closes
- **Forget a command** — a ✕ on each row, or Delete / Backspace on the highlighted one, drops it from the persisted history
- **Ghost command completion** — while you type, the likeliest command continues the line in grey after the caret. Candidates are ranked from what has been run in this terminal, the persisted history, your command list and command sets, and what is installed on the device, and each one says where it came from. `→` applies the nearest part of the tail — one space-separated word at a time, so `git s` takes `tatus`, then ` -sb`, and a walk stops where a completion goes wrong — `End` applies the rest, `Alt+/` opens the candidate list where ↑↓ pick and Enter or a click puts the whole command on the line. Inserted, never run. On by default, switchable per terminal from the right-click menu or Settings → Terminal, with a choice of what `→` applies. Serial consoles are left out — they have no line editor to complete into
- **Tab is the shell's again** — the `cd` and command-candidate lists no longer take `Tab`, so path and command completion still reach the shell; the candidate list moved to `Alt+/`
- **Device command index** — the machine a terminal is connected to is enumerated once on first contact and refreshed at most weekly: `compgen` where it exists, with a `$PATH` scan underneath so busybox / ash routers, minimal containers and Windows PowerShell still produce something, capped at 5 000 commands per device. They rank last — anything you have run or saved outranks them. Settings → Terminal reports the count for the focused terminal with "Refresh now" and "Forget this device"; Settings → Data totals commands, devices and the space used
- **Device identity, with strict host key checking** — a session's host key fingerprint is the device's identity (an address can be reused or moved; the key is what says "same box") and appears as a shield chip with the short fingerprint in the status bar. A key that no longer matches raises a toast showing both the recorded and the presented fingerprint, and the new **Settings → Security** pane can refuse such a connection outright instead of only reporting it
- **Welcome page returns to recent hosts** — the host card now lists the six connections used most recently, saved connections and local terminals together, with the protocol tile (SSH / TEL / COM) and a relative time ("just now", "5 min ago", past a week an absolute date), so the page reflects where you actually work instead of sidebar order
- **`cd` suggestions open with nothing selected** — Enter runs what you typed rather than completing a row you never picked; ↑↓ select first and Enter then completes the name, `→` drills in

### Fixes

- Clicking a name in an `ls` / `dir` listing opens the file from the listing under your cursor. Two listings of different directories that share a file name both matched the hovered row, and xterm handed the click to the link stored first — the older listing — so it opened the other directory's file. One link is now built per occurrence and resolved to the entry whose own row is nearest, ties going to the newer listing
- Enter submits what you typed while only a grey tail is showing: the tail is an offer, not a decision, so it no longer inserted the suggestion and swallowed the key. Only a pick from the open candidate list is inserted
- The grey tail no longer vanishes a moment after appearing. A recolor that was still landing on the row briefly made it read as neither a prefix nor an extension of the line, which retired the tail; and once output scrolled or the shell printed a fresh prompt the tail could sit on an unrelated row
- Editing in the middle of a live input line keeps its syntax colouring and leaves the caret where you put it, and the trailing space between two words is no longer eaten by the recolor (`echo hi` came back as `echohi`)
- An error toast holds while the pointer is on it, and dismisses only from its ✕ — which is now keyboard reachable
- A serial or Telnet connection saved before the `kind` field existed opens as itself again: the kind is recovered from the fields only that kind ever writes, so `COM3` is no longer handed to russh as a hostname. Port 23 is deliberately not used as evidence — guessing there would silently downgrade a real SSH server to plaintext
- The file panel's up button walks from the directory the panel opened in all the way to the filesystem root. It had treated the panel's own root as a boundary, so it was grey from the very first frame and after every "Set as root" or jump home; a local pane opened at `""` — really your home — now recovers its displayed path from its own listing, which is what gives it a parent to offer
- Docker "Enter Shell" no longer leaves you at the host shell when the device-identity write lands during the post-connect settle window: the waiting command survives unrelated writes on the tab and is torn down only when the tab closes
- The command palette's dim label colours meet AA contrast
- The `cd` suggestion's folder glyph is drawn from the shared icon set

### Internal

- Five new SQLite tables — `command_history`, `connection_recents`, `hosts`, `connection_hosts`, `host_commands` — with migrations for existing databases
- New backend surface: history list / record / forget, recent connections, host command index collect / refresh / clear / count, and the host key decision taken inside the SSH handshake callback where refusing is still possible
- Device identity is keyed by fingerprint, so it survives the saved connection being renamed, re-grouped or edited; sessions with no host key (local, WSL, serial, Telnet) get a `kind:detail` fallback id
- The enumeration script and its output parser are split so both are testable without a shell; the local machine is never enumerated on behalf of a remote device
- Regression specs added for ghost completion, the `cd` list, command history, device identity, the host command index, `ls` links, toast hover, the file panel's up button, Docker enter-shell and the welcome page
- Version bumped to 0.0.10

---

## v0.0.9 — 2026-09-29

Rebuilds the app shell around an activity rail, a single mode column and a Ctrl+K command palette, and completes the UI redesign — a reskin on new design tokens, a full appearance pane, settings split into one pane per theme, `cd` path suggestions in the terminal, a markdown preview in the editor, and Docker support for a local daemon.

### Features

- **New app shell** — the stacked sidebar sections become an activity rail on the left edge: one mode at a time (hosts, files, transfers, containers, net tools, …) parked in the mode column instead of several panels open at once
- **Ctrl+K command palette** — one entry point for connections, commands, files, the dual-pane view, network scan and settings
- **Welcome page** — with no tab open the main area now shows the ways back in: new SSH connection, local terminal, saved hosts, file transfer, network tools and the command list
- **Dual-pane file view** (Ctrl+Shift+F) — two panes side by side for moving files between places
- **App-wide transfer queue** — transfers no longer live inside the file panel; they are one queue shared with the drawer, so a transfer outlives the panel that started it
- **Net tools docked** — the FTP / HTTP / TFTP tools are a mode in the mode column instead of a floating window
- **Three-column titlebar and a status bar** — workspace selector, tab strip and window controls share one band; the bar at the bottom reports connection state, session details and updates
- **Appearance settings** — accent colour picker, UI font size, density (compact / comfortable), motion (follow system / on / off), focus-visible ring and shape-based status indicators; display preferences apply instantly and are shared with the AI bridge
- **Settings split into one pane per theme** — what used to be a single long "General" scroll is now Appearance / Terminal / Data / Docker / AI / About
- **`cd` suggestions** — while the input line reads `cd <partial path>`, a dropdown under the caret lists that path's real subdirectories (read through the session itself — SFTP, local FS, docker exec, WSL); ↑↓ / Tab / Enter complete the name, and Enter inserts without running it
- **Terminal line numbers** — an opt-in gutter on the left of the terminal, switchable per pane from the pane status bar or the context menu, with the global default in Settings → Terminal and a choice of wrapped-line continuation marker. It takes real width (the remote end sees a resize), and the labels blank out while a full-screen app owns the screen
- **Tail room** — one viewport of scrollable blank space below the last line, so the last line can be scrolled to the top of the view; per-pane and global toggles, off by default
- **Local command output highlighting** — a local shell's command output is highlighted like a remote one (ConPTY input-line repaints are now recognised), `ls` / `dir` listings are coloured by kind while keeping the shell's own colours, and a local prompt stays highlighted
- **Markdown preview in the editor** — split preview for `.md` files, plus sticky-scroll and tail-room / word-wrap toggles, and a "scroll the tail to the top of the view" action
- **Files know where they came from** — the editor toolbar and the tab tooltip name the terminal a file was opened from
- **Docker: local daemon** — the Docker group follows the focused terminal, so a local daemon and a remote host can be used side by side; "Enter Shell" works on local containers too, each running in its own PTY
- **Docker log viewer** — line numbers, and a copy action in the right-click menu that keeps the selection
- **Command list: custom groups** — groups start collapsed and expand as you search; snippets can carry a description and be linked to one another
- **Floating windows resize from every edge and corner** — including the command list, whose handles are now all grabbable

### Fixes

- Version numbers with a trailing `%` are no longer split, and the port / date rules no longer misfire on versions and `file:line`
- A held `cwd` prefix no longer hides what you type
- `clear` uses the shell's native clear for local shells
- Keyboard focus stays in the terminal / editor instead of drifting to the shell chrome
- Light theme: accent text is clamped to AA contrast, and the chat input no longer paints a focus colour
- Docker: the "All" filter no longer collapses the panel, and the log viewer remounts per tab so it shows the right container's logs
- Saving a file refreshes only that file's directory
- Closing a file tab keeps the pane's view in sync
- The welcome page's card grid reflows in a narrow window instead of clipping its right column
- Dock seams (sidebar, drawer, inspector) light up on hover and stay lit while being dragged — each seam has its own drag class, so resizing the inspector no longer lights the sidebar's divider
- Setting hints that still pointed at "Settings → General" now name the pane they actually live on

### Internal

- ESLint configuration added
- The Playwright suite reports frontend coverage
- AI, analysis and command text sizes derive from the `--fs-*` UI font-size tokens
- Per-section collapse switches dropped from the mode column; README updated for the new shell and the MIT license

---

## v0.0.8 — 2026-09-13

Adds a light theme with a decoupled terminal palette, configurable terminal output highlighting, multi-line paste protection, WSL local terminals and an AI appearance bridge — plus a long list of terminal rendering and SSH stability fixes.

### Features

- **Light theme** — dark / light / follow system for the whole UI, applied instantly without a restart: every colour now comes from a CSS-variable token, and the window stays opaque in light mode (translucency over a light desktop looks dirty)
- **Terminal palette decoupled from the UI theme** — "follow interface theme / always dark / always light", so a dark terminal can live under a light UI
- **Terminal output highlighting** — 18 categories (IPv4/IPv6 with CIDR, MAC, UUID, URL, email, number, version, date, time, port, path, hash, error / warning / info / success keywords, TCP states, `$VAR` names) are colourised as output streams in; four built-in schemes (Default, Nord, Solarized, Pastel) plus per-category colours, with any edit switching the scheme to "Custom"
- **Multi-line paste protection** — bracketed paste where the remote supports it, otherwise a dialog asks whether to insert without executing, execute line by line, or cancel; configurable threshold, optional trailing `\` continuation for POSIX shells, and an "always ask / never execute / always execute" mode; serial sessions discard multi-line pastes with a hint, and command snippets now share the same pipeline as Ctrl+V
- **WSL local terminals** — pick a WSL distribution from a dropdown (or leave it as default) and the file panel browses that distribution's filesystem instead of the Windows one; the current directory can be pinned as the entry's startup directory
- **Confirm before closing a terminal with open files** — closing a pane or tab that still has open editors asks first, offering save all / discard all / cancel when something is unsaved; can be turned off in Settings
- **Clear input** — a new terminal context-menu action that erases the shell's current input line (Ctrl+A + Ctrl+K) without submitting it, disabled while the line is empty
- **AI appearance bridge** — the assistant can read and change display settings through `get_ui_settings` / `set_ui_settings` / `reset_ui_settings`: theme, terminal font and cursor, highlight scheme and colours, language. Settings gains a master switch, a per-category whitelist, "ask before applying" and an undo history of the last 20 changes. Credentials, API keys and the data directory stay out of reach, and font changes apply to open terminals immediately
- **Command snippets: parameters, options and connection scope** — snippets can declare parameters and options (value slots with defaults, `=` or space separators, mutually exclusive option groups) and be scoped to a connection; the "General" group now sorts last
- **Wheel scrolling for pane file tabs** — the pane's file/log tab strip scrolls horizontally with the wheel and no longer shows a raw scrollbar

### Fixes

- SSH sessions no longer freeze permanently with keys unresponsive: the PTY channel's bounded inbound queue had no consumer, so its read half is now drained by a background task; the keepalive probe also moved out of the input path and russh's native keepalive is back
- Wrapped command lines no longer erase the previous line or leave stray characters — wrapped input lines are no longer redrawn in place (readline owns that); only single-line input is recoloured
- The second "send straight to terminal" click no longer loses the ` && ` it just typed — the input line is recoloured from xterm's write-completion callback instead of reading a stale buffer
- A stale empty remembered option value no longer shadows its declared default
- `drwxrwxrwx` (other-writable) directories are readable again in the dark theme: low-contrast colour pairs keep their background but get a black or white foreground
- "Analyze Container" logs no longer print raw ANSI escapes and control bytes (cursor moves, screen clears, OSC titles, bell) in either the coloured or the plain-text path
- The hidden `pwd` query is no longer sent before the submitted newline — it could merge with a typed command (`lsecho`)
- Clicking an `ls` entry whose path has since moved now falls back to the current directory
- Windows drive-switch commands (`D:`) are tracked again
- `netstat`'s IPv6 wildcard port (`:::<port>`) is no longer mis-coloured as an IPv6 address
- The AI chat panel is no longer clipped at the right edge by long unbreakable strings
- Real gaps and borders between the terminal area and docked panels
- Session playback skips non-output events
- Recordings are attached to the connection's workspace and group
- Git Bash is located through the registry when it is not on `PATH`, and start-up fails loudly instead of silently
- Command snippet editor fields no longer clip their hints, and allowed-value lists are edited in a textarea

### Internal

- Introduced a generic command-driven filesystem (`CmdFs`) shared by the Docker and WSL backends
- Playwright end-to-end suite grown to 88 cases (theme, paste guard, contrast, highlighting, close guard, AI appearance, WSL, command snippets), plus a self-check script for the paste-guard logic
- Updated Rust and JS dependencies; hardened the redirect guard, timer cleanup and SFTP lifecycle
- Added a Chinese translation of these release notes

---

## v0.0.7 — 2026-09-07

Adds serial (COM) and Telnet sessions, built-in FTP/HTTP/TFTP file tools, a relocatable data directory, and file-based session recordings — plus a round of AI and terminal polish.

### Features
- **Serial port terminal** — connect to COM ports with configurable baud rate, data bits, parity, stop bits, and flow control; each port runs on its own reader thread and shares the same terminal, AI, and recording pipeline as SSH
- **Baud rate auto-detection** — scan common rates and rank the results with a confidence score (runs off the async runtime so the UI stays responsive), plus a dropdown of common rates and custom values
- **Telnet client** — Telnet sessions with IAC negotiation (ECHO, SGA, TERMINAL-TYPE, NAWS) and auto-login; terminal resizes are reported through NAWS
- **Network scanning** — scan a subnet for reachable SSH and Telnet hosts and create connections straight from the results
- **Built-in file transfer tools** — FTP server, HTTP/HTTPS file server with a browser upload page, TFTP server, and FTP / TFTP clients, all reachable from the new "Network tools" button in the titlebar
- **HTTPS self-signed certificate** — generate a certificate and key for the HTTP server with one click
- **Relocatable data directory** — move all app data (database, connections, recordings, config) to a folder of your choice in Settings; the directory is copied on the next start (restart required), with an option to keep `vault.key` next to the data
- **File-based session recordings** — recording events are appended to NDJSON files under `<data dir>/recordings/<workspace>/<group>/<connection>/…jsonl` instead of the SQLite database, keeping `wrolp.db` small and recordings easy to back up
- **Recording management** — session list shows a workspace / group breadcrumb and a "Show in folder" action, one-click migration of legacy recordings still stored in the database, a rescan action that rebuilds the index from the recordings folder, and asciinema v2 (`.cast`) export
- **AI chat improvements** — paste images into the chat input, click thumbnails for a full-size preview, send-to-terminal now works for local shells, serial, and Telnet sessions (text is inserted, not auto-executed), a chat mode selector replaces the read-only flag, endpoint settings live in an accordion, agent rounds can be unlimited, and AI chat is available for Telnet and serial sessions
- **Editor & UI** — configurable maximum file size for opening files in the editor, short container IDs next to container names, shell-specific icons for local terminals, and an easier grab zone for thin scrollbars
- **Database maintenance** — Settings shows the current `wrolp.db` footprint and how much of it is reclaimable, with a "Shrink now" button; deleting sessions now returns the freed pages to disk automatically instead of leaving the database at its old size

### Fixes
- Prevent duplicate terminal tabs for an already-open COM port
- Show the reconnect button on serial tabs
- Skip pager prompts when capturing commands and suspend live coloring on interactive prompts
- Improve prompt / command splitting and recoloring of wrapped command lines
- Apply command-panel opacity to the background only
- Allow clearing numeric settings inputs before committing the value
- Keep the pane terminal tab and its controls visible
- Prevent baud-rate suggestions from being clipped
- Stop dialogs from closing when the overlay is clicked, so an accidental click can't discard input
- Open web links from AI replies (and other markdown) in the OS browser instead of navigating the app's own webview, so there is always a way back to the app

### Internal
- Split the terminal implementation into focused helper modules and reuse a single `ClearableInput` across connection forms
- Add a Playwright end-to-end suite that drives the real UI against a mocked Tauri backend
- Add a user guide and update the README for Telnet, serial, and tunnel support

---

## v0.0.6 — 2026-08-22

Focused on SSH keepalive reliability, terminal rendering quality, and local shell workflows.

### Features
- **Configurable SSH keepalive** — set the keepalive interval (min 10s) and max consecutive failures (min 2) in Settings; persisted to `window.json` and applied to new connections
- **Keepalive probe with suspect status** — actively probe connectivity via a fresh channel (with timeout) so stalled connections are caught; the tab turns yellow ("suspect") after the first failed probe, returns to green when it recovers, and tears down after max consecutive failures
- **Open in File Manager** — right-click a local shell tab (follows the live `cd` cwd) or a local terminal entry in the sidebar to open its directory in the OS file manager
- **Pane duplicate** — right-click a split-pane tab to clone it as a new split pane, supporting SSH sessions, local shells, and Docker terminal sessions
- **Local shell display names** — named local shell entries shown in tab labels
- **Terminal rendering polish** — deferred fit-then-poll so the first frame of output renders at the correct geometry instead of an undersized initial size
- **Bundled nerd font** — ship the MesloLG Nerd Font with the app to fix glyph rendering in the terminal and session replay

### Fixes
- Skip line recolor in alternate-buffer apps (vim, htop, etc.) so full-screen UIs aren't corrupted
- Verify the `cd` target exists before updating the tracked working directory
- Preserve the colored prompt when highlighting the typed command
- Open the user home directory when a local terminal entry has an empty path
- Improve status tooltip readability
- Unify directory picker row styles

### Internal
- Split `commands.rs` into domain-scoped modules (ssh, window, recordings, etc.)
- Code formatting and cleanup across frontend and backend

---

## v0.0.5 — 2026-08-18

Focused on terminal `ls` integration, file transfer performance, SSH tunnels, and Docker container lifecycle management.

### Features
- **Clickable `ls`/`dir` output** — hover tooltips on terminal listings with click-to-open/enter, accurate path resolution from the real working directory, and support for plain multi-column `ls`, `ls -F`, and wrapped lines
- **Nested-session file browsing** — open files and browse directories from `docker exec` shells and nested SSH sessions, tracked via hidden `pwd` probes
- **Terminal output highlighting** — typed commands, table output, command arguments, and post-pipe commands colorized; AI-issued commands show an execution status badge
- **File panel partial refresh** — create, rename, delete, upload, and paste now refresh only the affected directory while preserving expanded subtrees
- **Remote copy/paste** — copy/paste files across directories with conflict prompts; paste files from the clipboard
- **Custom create dialog** — replace native prompts with an in-app dialog for creating files/folders
- **Drag-and-drop directory upload** — upload whole local directories with visual feedback
- **Recursive directory download** — download remote directories over SFTP
- **Chunked streaming uploads** — large file transfers streamed in 4 MB base64 chunks, shared SFTP connections, Rust-side `walkdir` directory streaming, and parallelized transfers
- **Transfer cancellation** — cancel in-flight transfers and directory deletes with progress feedback
- **SSH tunnels** — local port forwarding support with saved tunnel management (CRUD), surfaced forward failures, and auto-stop for refused tunnels
- **Docker container lifecycle** — stop, start, and remove stopped containers, with automatic container-list refresh after actions
- **Floating command snippet list** — floating command snippet panel with persisted panel preferences and append-to-input support
- **Startup directory option** — configure the initial working directory per SSH connection
- **Editor save prompt** — confirm before closing editor tabs with unsaved changes; language options sorted alphabetically
- **Location jump dropdown** — jump to common locations, including local drive roots, with Windows drive path handling
- **Per-target browse persistence** — file panel browse state survives tab switches

### Fixes
- Fix wrapped-line `ls` link detection and hover handling
- Resolve file vs. directory types correctly in `ls` output and terminal `cd` tracking for shell sync
- Improve link tooltip placement near the top edge
- Highlight command args and recolor post-pipe commands in `cmdEcho`
- Avoid empty sessions when recording is disabled
- Improve SFTP upload throughput and Windows drag-and-drop reliability
- Fix transfer row matching and duplicate key issues
- Fix new-item button click position and event propagation in the file panel
- Preserve user-expanded directory state correctly on refresh
- Keep overlays open in split panes when unfocused
- Refresh the Docker container list after actions
- Send snippets to the focused terminal pane and restore focus afterward
- Reduce idle SSH polling and reconnect overhead
- Add acknowledgments section to README

---

## v0.0.4 — 2026-08-08

Adding local terminal support, floating panes, binary file viewing, and AI workflow improvements.

### Features
- **Local terminal** — open PTY-backed shells on your local machine alongside remote SSH tabs, with full AI support
- **Floating panes** — drag any panel (editor, docker logs, hex viewer) out into an independent floating window
- **Hex dump viewer** — inspect binary files as a formatted hex dump with ASCII side-panel
- **Image preview** — view image files (PNG, JPG, GIF, WEBP) directly in the file panel
- **AI prompt templates** — built-in template categories, custom templates with dropdown picker in chat input
- **"Send to terminal"** — send AI-generated code blocks or selected text directly to the active terminal
- **User confirmation for sensitive commands** — AI prompts for confirmation before executing dangerous operations (e.g., `rm -rf`, `docker system prune`)
- **Edit last message** — modify and re-send your last AI chat message, with tool-call history preserved
- **Cancel in-flight AI streams** — stop a running AI response mid-stream
- **Always-on-top toggle** — pin the window above all others
- **Toast notifications** — show brief notifications for Docker container restart events
- **Server label in file panel** — display the connected host name in the file manager header
- **Local terminal entries** — configure named local shell entries in settings
- **HEX/image viewer integrated into tab headers** — seamless switching between file views
- **Improved AI chat UX** — react-markdown rendering, copy buttons on code blocks, simplified icon-only copy button
- **Docker log auto-scroll** — smart scroll anchoring when trimming logs
- **Per-pane session recording toggle** — enable/disable recording per terminal pane; global auto-record setting

### Fixes
- Persist tool calls per assistant message and refocus input after send
- Fall back to local execution when no remote shell is attached to the AI chat tab
- Isolate editor and log tabs per SSH session to prevent cross-session leakage
- Update titlebar icons to Feather style with adjusted spacing
- Support Log4j-style timestamps and improved ANSI color mapping
- Prevent context menu from clipping off-screen
- Fix resize handles on image and hex viewers

---

## v0.0.3 — 2026-08-02

Focusing on internationalization, AI enhancements, and Docker UX.

### Features
- **i18n support** — full English and Chinese (zh) localization; switch language in settings
- **AI endpoint & model picker** — configure OpenAI-compatible endpoint and model per chat session
- **Auto-inject server context** — AI automatically receives current server info; new `get_current_server` tool
- **Per-tab AI chat panels** — docked or floating AI chat windows, one per shell tab
- **Drag-and-drop tab reordering** — reorder tabs by dragging the tab bar
- **Host analysis panel** — gather CPU, memory, disk, network info from remote hosts
- **Docker log viewer enhancements** — ANSI color parsing, right-click "Ask AI Assistant", jump-to-bottom button
- **Docker compose detection** — identify and display compose project context
- **Docker container analysis** — inspect container config, environment, volumes, networks
- **Terminal scrollback control** — configurable max scrollback buffer and clear option
- **AI settings redesign** — tabbed settings layout, dedicated AI config section with new icons
- **Persistent AI chat state** — chat history survives tab switches
- **Configurable Docker log preferences** — line limit, follow mode, auto-scroll
- **Automated release pipeline** — scripts for building, signing, and publishing releases
- **Chinese README** — full translation of project documentation

### Fixes
- Strip leading whitespace from streaming AI text
- Improve dock resize behavior and prevent terminal interference
- Fix multi-column `ls` and `ls -F` output rendering
- Ensure AI edit replaces message and clears tool history correctly
- Sync API key input when switching profiles
- Prevent terminal resize errors during startup

---

## v0.0.2 — 2026-07-28

Significant UI and feature improvements across layout, file management, and security.

### Features
- **Split terminal panes** — split SSH sessions horizontally or vertically with resizable dividers
- **Pane reordering** — drag tabs and panes to rearrange layout
- **Panel docking** — dock any panel (file manager, AI chat, docker logs) to left, right, or bottom
- **Password visibility toggle** — show/hide password in connection form
- **Connection encryption at rest** — securely store SSH passwords and API keys using OS keychain
- **Unified remote filesystem** — shared filesystem abstraction across SSH and Docker targets
- **File transfer progress** — real-time progress bars for upload/download with pause & resume
- **Monaco editor enhancements** — nginx config and properties file language support, minimap toggle, smaller scrollbar
- **Inline remote editing** — open remote files directly from the terminal or file panel
- **Session recording & command sets** — record terminal sessions and save reusable command groups
- **SSH reconnection** — automatic reconnect for stale sessions with monotonic session ID guard
- **Drag-and-drop file upload** — drop files onto the file panel to upload
- **Editable file path input** — type a path directly instead of browsing
- **Workspace layout persistence** — remember split positions and panel states across restarts
- **Terminal status bar** — per-pane size indicator
- **Delete all sessions** — bulk clear with confirmation dialog
- **App icon updates** — refined SVG-based icon set replacing emoji icons
- **Tauri bundle** — MSI installer for Windows (Linux/macOS builds also available)

### Fixes
- Constrain resize handles to image bounds
- Suppress auxiliary channel output leaking into terminal
- Disable minimap by default to reduce visual clutter
- Fix context menu clipping at viewport edges
- Fix SSH key path tilde expansion and default to `~/.ssh/id_rsa`
- Fix tab remount when toggling editor overlay
- Fix Docker panel resize direction

---

## v0.0.1 — 2026-06-28

Initial release.

### Features
- **Multi-tab SSH terminal** using xterm.js with password and SSH key authentication
- **Remote file management** — SFTP file browser with upload/download via `russh-sftp`
- **Remote file editor** — Monaco-based editor with UTF-8/GBK encoding auto-detection
- **Session recording** — auto-record all terminal sessions to SQLite, replayable from the bottom panel
- **Command sets** — save and reuse frequently used command groups
- **Tab management** — drag-to-reorder tabs, duplicate tabs, tab context menu
- **Resizing & layout** — resizable sidebar, split-pane support, docked/floating panels
- **Docker integration** — inspect containers, view logs, enter container shells
- **Host analysis** — gather system info from remote hosts
- **AI assistant** — OpenAI-compatible chat integration with streaming, tool-calling agent loop, and multimodal (image) input
- **System tray** — minimize to tray, show/hide/quit via tray icon
- **Auto-updater** — check for and install updates automatically
- **Window controls** — custom titlebar, transparent/background mode, window geometry persistence
- **Encrypted secrets** — connection credentials encrypted at rest
