# Wrolp Terminal

<p align="center">
  <img src="src-tauri/icons/512x512.png" alt="Wrolp Terminal" width="128" />
</p>

<p align="center">
  <strong>面向运维人员的桌面端 SSH 终端与服务器管理工具</strong>
</p>

<p align="center">
  <a href="https://github.com/wrolp/wrolp/releases"><img src="https://img.shields.io/github/v/release/wrolp/wrolp?style=flat-square" alt="Release" /></a>
  <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey?style=flat-square" alt="Platform" />
  <img src="https://img.shields.io/badge/built%20with-Tauri%202%20%2B%20Rust-ff4124?style=flat-square" alt="Built with Tauri" />
</p>

[English](./README.md) · [中文](#)

**Wrolp Terminal** 是基于 Tauri 2 + React 19 + TypeScript 的桌面终端与远程运维客户端，支持 SSH、Telnet、串口（COM）、VNC / SPICE 远程控制台与 BMC（IPMI 2.0 SOL）。原生后端使用 Rust 编写，通过纯 Rust 异步库 [`russh`](https://github.com/warp-tech/russh) 直连远程服务器。文件传输与远程编辑使用 `russh-sftp`。以 Windows 为主要目标平台 —— 发布打包目标仅为 MSI —— 但也可以在 Linux / macOS 上运行与开发。

> 📖 **完整文档**：[wrolp.github.io](https://wrolp.github.io)

> **说明**：本 README 记录的是代码当前的状态，而非路线图。如有出入，以代码为准。

## ✨ 功能亮点

- 🖥️ **多标签 SSH 终端** — 基于 xterm.js，支持密码 / 密钥认证与基于保活的连接状态指示
- 🔌 **Telnet 与串口（COM）** — 带 IAC 协商的纯 TCP 会话，以及支持波特率自动检测的串口
- 🖼️ **VNC 与 SPICE 远程控制台** — 纯 Rust 实现的 RFB 3.8 / SPICE 客户端，WebGL 画布渲染，支持剪贴板、光标与可选的 SSH 跳板隧道
- 🖧 **BMC / IPMI 2.0 SOL 控制台** — RMCP+ RAKP 握手与双向串口转网口（SOL）流式透传
- 🔀 **SSH 隧道** — 按连接保存本地端口转发规则，可在侧栏启停
- 💻 **本地终端** — 在本机打开 Shell 并浏览本地文件，与远程标签并排使用
- 📂 **SFTP 文件管理** — 上传 / 下载支持暂停与续传，远程文件树浏览
- 📡 **终端 ZMODEM 传输** — 在 SSH / 本地 / 串口 / Telnet / BMC SOL 会话中与远端 `rz`/`sz` 双向传文件，支持自动接收、传输队列进度与取消不留半截文件
- ✍️ **远程文件编辑器**（Monaco）— 自动识别 UTF-8 / GBK 编码
- 🔍 **Hex 与图片查看** — 以十六进制转储查看二进制文件，或直接预览图片
- 🎬 **会话录制** — 按会话写入 NDJSON 文件，可在底部面板回放
- 🌐 **内置 FTP / HTTP / TFTP 工具** — 无需外部客户端即可分享或拉取文件
- 🐳 **Docker 与主机分析** — 查看容器、流式日志、分析服务器
- ☸️ **Kubernetes 面板** — 上下文与命名空间、十种资源、Pod 日志与 exec、端口转发、Helm 版本
- 🌿 **Git 面板** — 状态、diff、提交图、分支、fetch / pull / push、冲突、stash、blame、clone 与仓库扫描
- 🤖 **AI 助手** — 支持工具调用 Agent 模式、多模态输入，API Key 加密存储
- 🗄️ **可迁移的数据目录** — 全部数据可搬到任意位置，并可在设置中查看 / 瘦身 `wrolp.db`
- 🪟 **浮动窗口与分栏布局** — 自由分割终端区域，并将面板弹出为独立浮动窗口
- 🪟 **精致体验** — 自定义标题栏、窗口状态记忆、自动更新

## 📸 截图

### 首页

<p align="center">
  <img src="docs/images/home.png" alt="Wrolp Terminal - 首页：连接列表、最近主机与工具入口" width="720" />
</p>

### SSH 会话

<p align="center">
  <img src="docs/images/ssh-terminal.png" alt="Wrolp Terminal - Ubuntu 24.04 上的 SSH 会话" width="720" />
</p>

### SFTP 文件浏览

<p align="center">
  <img src="docs/images/file-transfer.png" alt="Wrolp Terminal - SFTP 文件面板与终端并排" width="720" />
</p>

### 新建连接

<p align="center">
  <img src="docs/images/new-connection.png" alt="Wrolp Terminal - 新建连接对话框" width="720" />
</p>

## 功能特性

### SSH 终端

- **连接管理**：增删改查连接配置、分组、拖拽排序、重命名分组。可右键连接进行连接 / 编辑 / 删除与分栏打开（右 / 下）；删除使用应用内确认对话框（`ConfirmDialog`），而非浏览器的 `confirm()`。编辑器底部还提供 **保存后打开** / **更新后打开** 按钮，保存配置后立即连接——当编辑的连接已处于打开状态时隐藏，因为再次连接只会重复打开标签。
- **交互式终端**：每个标签使用 xterm.js 渲染，支持多标签切换。
- **认证方式**：支持密码与 SSH 密钥认证。
- **PTY**：`xterm-256color` PTY + Shell，支持窗口大小调整。
- **连接健康状态**：SSH 层保活（间隔与最大重试次数，可在设置中配置）驱动标签状态点 —— 探测失败转黄（`connection-suspect`），重试耗尽转红（`connection-closed`）。通过 **重连** 按钮复用同一标签实例；通过过期的任务守卫（`session_id` 单调递增计数器）防止被取代的后台任务破坏状态。
- **工作目录同步**：SFTP 操作与在 Shell 中输入的 `cd` 保持同步（`poll_working_dir` 会在一次性 exec 通道上执行 `pwd`）。
- **`cd` 目录建议**：输入行呈 `cd <部分路径>` 时，光标下方弹出该目录的真实子目录列表（经会话自身读取 —— SFTP / 本地 FS / docker exec / WSL），↑↓ 选择、Tab 下钻、Enter 只补全不执行（再次回车才真正 `cd`）、Esc 关闭。本地 Windows 下键入 `cd C:` 时列出盘符。开关位于「设置 → 终端」或终端右键菜单，无文件系统的会话（Telnet / 串口）不生效。
- **网络扫描**：扫描网段内开放 SSH、Telnet、VNC 或 SPICE 端口的主机，并直接从结果创建连接 —— SSH/Telnet/VNC 靠 banner 自动识别，每行结果的保存协议可单独切换（`network_scan.rs`）。同一面板还提供 ICMP 存活探测，列出响应 echo 请求的主机与往返时延（`icmp_scan.rs`；Windows 走 IP Helper 的 ping API，无需管理员权限）；以及 UDP 扫描，对常见服务端口（DNS / NTP / SNMP / TFTP / mDNS / SSDP）发协议探针，只列出实际应答的端口（`udp_scan.rs`）。TCP 默认端口（22、23、5900、5930）覆盖这几种协议。目标框是可拖动高度的文本域，每行一个或逗号分隔多个目标（`192.168.1.0/24`、`10.0.0.5`、`192.168.1.1-254`）。

### SSH 隧道

- 可在连接上保存本地端口转发规则（`TunnelConfig`），并在侧栏管理 —— 增、改、删、启动、停止。
- 每条规则显示其本地地址与远端目标，转发中会被标记为活动状态。
- 隧道启动、停止或异常退出时后端会发出 `tunnel-changed`，侧栏因此保持同步（标签断开后同样适用）。

### Telnet

- 纯 TCP 会话（`connect_telnet`），内置轻量 IAC 协商状态机（ECHO / SGA / TERMINAL-TYPE / NAWS）。
- 窗口尺寸变化通过 NAWS 子选项上报给服务端（Telnet 没有 PTY）。
- 可选的尽力而为自动登录，匹配 `login:` / `Password:` 提示符 —— **默认关闭**，因为 Telnet 不加密。

### 串口（COM）

- 枚举可用端口并显示友好名称（USB 厂商 / 产品名、VID:PID）；可从列表选择，也可手动输入端口名。
- 可配置波特率、数据位、停止位、校验位与流控；波特率也可从常用值下拉框中选取。
- **波特率自动检测**：UART 没有时钟线也没有协商机制，因此无法读取对端的真实速率。后端改为逐个探测常用速率，监听（对静默设备发送换行试探）并对收到的字节像终端文本的程度打分 —— 结果按置信度排序返回，并附带样本预览。

### 远程控制台（VNC 与 SPICE）

- **VNC（RFB 3.8）**：纯 Rust 实现的 RFB 客户端（`vnc_rfb.rs`），支持 `none` / VNC Auth / VeNCrypt 0.2 认证——VeNCrypt 侧可协商 X509Vnc（TLS + VNC 密码）、X509None（仅 TLS）与旧式明文挑战，接受自签名证书并记录其 SHA-256 指纹；另支持 UltraVNC RA2/RA2ne（RSA 密钥交换；RA2/RA2_256 会话整体走 AES-EAX 加密，RA2ne 仅认证加密）与 Apple 的 macOS 登录方式：SRP-6a（类型 36，Mac 推荐）、RSA1（类型 33）与旧式 Diffie-Hellman ARD（类型 30）；类型 35 为 Kerberos，未实现。连接编辑器的「认证方式」可优先选择 TLS、RA2、macOS 或普通 VNC Auth，并提供用户名输入以配合 RA2 与 macOS 认证。支持 Raw / CopyRect / Tight / Hextile 解码。后端解码后推入按标签隔离的 `video_frames` 环形缓冲，并支持服务端光标形状（Cursor 伪编码）与可调整的桌面尺寸。前端 `VncCanvas` 以 `requestAnimationFrame` 轮询（最高约 60 Hz），并带上最后渲染的帧序号，让过期帧在网络往返前就被丢弃——即使 UI 跟不上，延迟也始终受控。画布还提供发送本机系统会截获的组合键（Ctrl+Alt+Del、Alt+Tab、Alt+F4 等）的菜单，以及缩放控件（适应窗口 / 100% / 步进）；放大到超出可视区域时出现手形工具，可直接拖动平移画面。按连接可选：16 位 RGB565 色深（带宽减半）、只读模式（丢弃全部输入）、多显示器（Xinerama）单屏聚焦选择，以及持续推送更新（RFB -313，需主动开启）。
- **SPICE**：完整的 SPICE 客户端（`spice_client.rs`）—— link/auth 握手（RSA-OAEP ticket）、可选的逐通道 TLS（自签名证书接受并记录指纹）、显示解码（bitmap / LZ / QUIC / JPEG，带 pixmap 缓存）、MJPEG / H.264 / VP8 / VP9 视频流（H.264 经 OpenH264，VP8/VP9 为纯 Rust 解码器；显示通道只声明这些编码）、client mouse mode 输入、cursor 通道、经主通道 agent 协议的 VDagent 剪贴板、音频播放（playback 通道的原始 S16 PCM，经 Windows 混音器输出，远端音量/静音作为采样增益）、只读 WebDAV 共享文件夹：webdav 通道承载客户机 `spice-webdavd` 发来的裸 HTTP，由内置的小型服务端（`spice_webdav.rs`）以连接编辑器中指定的目录应答 OPTIONS / GET / HEAD / PROPFIND；USB 重定向（`spice_usb.rs`）在 usbredir 通道上实现 usb-redir 协议，经 libusb 驱动本机设备，画布提供 USB 设备选择器（Windows 上设备需绑定 WinUSB / libusbK 驱动；列表显示产品名、序列号与接口类别（大容量存储 / HID / 视频等），无法打开读取字符串的设备回退显示 Windows 系统设备名）；智能卡重定向（`spice_smartcard.rs`，按连接开启）在虚拟机配置了 SPICE 智能卡设备时，以 VSC 协议桥接本机 PC/SC 读卡器；多显示器支持：显示通道声明 `MONITORS_CONFIG` 能力后，合成画面整体显示，并可用屏幕选择器聚焦单个 head；按连接选择的画质/带宽档位（不压缩 / 无损 LZ / 有损 QUIC，服务端支持时生效）。随附 QEMU QUIC 解码器（`spice_quic.rs`）与 US 扫描码表；画布的「按键」菜单（Ctrl+Alt+Del、Alt+Tab 等）同样适用于 SPICE。
- **一套画布，两种协议**：`VncCanvas.tsx` 同时承载两者。像素从后端返回的 `ArrayBuffer` 直接上传到 WebGL2 纹理（无 `ImageData` 拷贝、无 2D 画布重传）；画布保持服务器原生分辨率，由 CSS 负责缩放。键盘 / 鼠标被翻译成对应协议的输入事件（RFB keysym / SPICE 扫描码；RFB 指针掩码 / SPICE 绝对坐标）。SPICE 把一帧动画内产生的所有事件合并成一次 `spiceInput` IPC。
- **双向剪贴板**：VNC 通过 RFB `ClientCutText` 把主机剪贴板推给服务端（会话监视主机剪贴板变化），收到 `ServerCutText` 时写入主机剪贴板。SPICE 主机 → 客机经 VDagent 或模拟键入，客机 → 主机经 `CLIPBOARD_GRAB` / `REQUEST` / `DATA` 写入主机剪贴板；帧头带 `CLIPBOARD_AGENT` 标志，客机没有 agent 时画布只提供粘贴按钮。一个开关（设置 → 安全）可同时关闭两类控制台的自动剪贴板同步，对已打开的会话立即生效，显式粘贴按钮不受影响。
- **SSH 跳板隧道**：两种控制台都可把流量承载在已保存 SSH 连接的 `direct-tcpip` 通道内——在连接编辑器的「经隧道」选择器里挑选跳板机（远端端点默认 `127.0.0.1`），即可访问只监听 loopback 的显示服务。SPICE 的所有通道都走同一条隧道。
- 两者都作为独立标签打开（挂载在 `VncCanvas` 上），共用重连与浮动窗口生命周期，并在首页显示真实协议标签。画布工具栏可把当前控制台保存为 PNG 截图；两种协议都支持只读模式（不发送键盘、鼠标与粘贴输入）。

### BMC / IPMI 2.0 SOL

- 纯 Rust 实现的 IPMI 2.0 / RMCP+ 客户端（`bmc_ipmi.rs`），驱动 **串口转网口（SOL）** 控制台：RAKP 握手（SHA-1 与 SHA-256 加密套件）、带 flag 与争用重试的 SOL payload 激活、带 keep-alive 的双向流式透传，以及有保证的 payload / 会话清理。默认端口 623，仅密码认证。
- 在常规终端标签中渲染——SOL 字节流就是终端文本——因此 xterm 视图、录制与重连流程全部适用。
- **隐藏入口**：该控制台尚未在真实硬件上验证，因此连接编辑器的「新建」列表里不显示「BMC」选项（`BMC_ENTRY_VISIBLE`），但已保存的 BMC 连接仍可正常打开。随附仅用于开发者的 IPMI 模拟器 `cargo run --bin ipmi_sim`，供本地测试。

### SFTP 文件管理

- 远程文件树浏览器（侧边栏 `FilePanel`）。
- 列举 / 读取 / 写入 / 重命名 / 删除 / 新建目录。
- 上传与下载（文件或原始字节），支持**暂停 / 继续**，并通过 `transfer-progress` 事件上报进度。
- **传输队列**（`transferQueue.ts`）：每个文件一行，显示已完成 / 总字节与实时速度，文件面板与底部抽屉共用同一份队列。目录上传与拖拽上传在 Rust 侧用 `walkdir` 扫描一次、复用同一条 SFTP 连接流式写入，并**按每 4 MiB 块**上报进度——单个数 GB 文件也会持续走条并显示速度，而不是从 0% 直接跳到完成。
- **取消上传会删除本次产生的半截文件**，避免远端目录里堆满不可用的残件。取消前已经传完的文件保留；目标位置原本就存在的文件绝不删除（上传会截断它，删掉等于毁掉用户的原始文件）。
- 切换 SFTP 操作用户（`switch_sftp_user` / `revert_sftp_user`），以其他账号身份操作。

### 终端 ZMODEM 文件传输

- 面向没有 SFTP 的会话（串口、Telnet、BMC SOL，或装了 `lrzsz` 但无 `sftp-server` 的 SSH shell）：终端右键菜单 →「ZMODEM 接收 / 发送」，与远端 `sz` / `rz` 双向传文件。
- 纯 Rust ZMODEM 实现（`src-tauri/src/modem/`）：在五类会话中均在 UTF-8 解码前 tap 原始字节，协议帧不会进入终端显示、录制或 AI 采集；支持 CRC-16/32、ZDLE 转义、跨分片解码，先写 `.part` 再原子改名，取消 / 断线时自动清理残件。
- 检测到 `ZRQINIT` 默认自动接收（可在设置 → 终端中关闭，并配置下载目录与上传命令如 `rz -be`）；进度显示在传输队列中，传输期间可随时取消。

### 远程文件编辑器

- 基于 Monaco 的远程文件内联编辑器，以分栏树面板或浮动窗口形式呈现。
- 编码自动检测：UTF-8 → GBK（`encoding_rs`）；非 UTF-8 文件会被标记，必须以相同字符集重新保存。

### 本地终端与本地文件

- 可将**本地 Shell** 作为顶层标签打开，也可在现有工作区内作为分栏面板打开（`openLocalShellTab` / `handleOpenLocalSplit`）；在本机运行原生 Shell。
- **本地文件浏览器**：通过同一套 `FilePanel` / `FileEditor` 界面在本机浏览与编辑文件。一个 `LocalFs`（`local_fs.rs`）实现了与 SFTP 相同的 `RemoteFs` trait，因此本地与远程目标共用同一套代码路径。在 Windows 上本地根目录映射到当前盘符的根。

### Hex 与图片查看器

- 在编辑器中打开的二进制文件可以十六进制转储方式查看（`hex_base64` + `HexViewer.tsx`）。
- 图片文件支持内联预览；后端通过 `image_mime` / `detect_image_mime` 上报 MIME 类型。

### 网络文件工具

- 通过左侧活动栏的「网络工具」模式或标题栏的「网络文件工具」按钮进入（落在侧栏模式列，不是弹窗，可以一直开着）；全部功能在应用内部实现，无需外部客户端。
- **FTP 服务端** — 通过 FTP 分享本地目录（PASV / EPSV）。
- **HTTP/HTTPS 文件服务端** — 以内置页面提供目录浏览与上传；HTTPS 可一键生成自签名证书。
- **TFTP 服务端** — 为老设备 / PXE 场景提供最小化的 TFTP 服务。
- **FTP 客户端** — 连接远端 FTP 服务器（无 TLS / 显式 / 隐式），浏览、上传与下载文件。
- **TFTP 客户端** — 通过 TFTP 收发单个文件。

### 浮动窗口与分栏布局

- 终端区域采用**分栏树**布局（`splitTree.ts`）：标签可水平或垂直分割，每个叶节点显示终端、Docker 日志或已打开的文件编辑器。
- 任意面板都可**弹出**为浮动窗口（`floatPane` / `FloatingWindow.tsx`，`position: fixed`，z-index 从 1000 起）。终端浮动会从树中摘下该叶节点（会话保持存活）；文件编辑器 / Docker 日志的浮动以覆盖层形式渲染在依然挂载的 Shell 之上，关闭浮动时恢复 `shellView`。
- **按会话隔离的视图状态**（`shellView` / `activeEditorKey` 均为 `Record<number, ...>`）让每个标签打开的文件与 Docker 日志互不干扰 —— 在某个会话中打开的文件不会出现在另一个会话里。

### 会话录制

- 录制默认**关闭**。可在 **设置** 开启自动录制，或用环境变量 `WROLP_RECORDING=1` / `true` 全局强制开启（`0` / `false` 强制关闭）。
- 事件先缓存在内存中，每 5 秒（以及断开连接时）追加到该会话独立的 NDJSON 文件：`<数据目录>/recordings/<工作空间>/<分组>/<连接>/<YYYYMMDD-HHMMSS>_<会话前8位>.jsonl`。SQLite 的 `sessions` 表只保留索引（`events_file`、`event_count` 以及工作空间 / 分组快照），因此 `wrolp.db` 始终很小。
- 两类事件：`input`（原始按键）与 `command`（回车时捕获的完整命令行，保留 Tab 补全文本）。
- 底部面板提供浏览器（`SessionListPanel` / `SessionViewer`）：每行显示其「工作空间 / 分组」面包屑，可在文件管理器中显示、导出为 asciinema v2（`.cast`）、回放或删除。
- 维护操作：一键**迁移**仍存放在 `session_events` 中的旧录制，**重建索引**（扫描 `recordings/` 目录恢复索引，并清理空的孤儿文件）。

### 命令集

- 在 SQLite 中保存可复用的命令组（可选绑定到某个连接）。
- 通过底部面板的 `CommandSetPanel` 管理。

### Docker 与主机分析

- **两个 daemon，一套命令面。** 所有 Docker 能力都通过 `DockerHostRef` 决定去向：`{kind:'ssh', jumpTabId}` 是"已连接 SSH 会话那台跳板机上的容器"，经 exec 通道跑 `docker exec`；`{kind:'local'}` 是本机 daemon，直接 spawn CLI 进程（不经 shell，所以 `--format` 模板与容器名都不需要引号转义）。`probe_local_docker` 决定本机这半边存不存在：先试 `docker`、再试 `podman`，并区分"没安装"与"装了但 daemon 没起"；一旦设了 `DOCKER_HOST` 就只认 `docker`（podman 连的是它自己的 socket，报上来的不是用户配的那个端点）。侧栏只有一个 Docker 分组，它的宿主跟随当前聚焦的终端：本地 shell（或根本没有终端）读本机，已连接的 SSH / Telnet 会话读那台主机；串口没有可 exec 的 shell，因此不显示该分组。
- 列表、启动 / 停止 / 重启 / 删除、导出镜像为 tar（可直接写到 daemon 主机上的指定路径（`docker save -o`，路径可下拉选择目录），或经 SSH 流式回传到本机）、一次性与流式日志、三层分析报告、容器文件浏览、进容器 shell，两个宿主都已支持；进 shell 的路径不同：跳板机容器是在该会话里新开一个面板并注入 `docker exec -it …`（存为 `postConnectCmd`，重连会重发），本机容器则直接以 PTY 跑 exec（`open_local_docker_shell`，镜像里有 bash 就用 bash，否则退回 sh）。
- 日志视图通常覆盖在当前页签面板上，文件面板通常也属于某个会话，但当分组的宿主是本机时它并不依赖会话 —— 于是这两个入口都不再要求先打开终端：没有面板时，「查看日志」会作为一个独立页签占据主区域（与「设置」标签同一层级）；打开容器文件则会在空工作区上显示文件面板分区（那里只提供 Docker 模式，SSH 与跳板都要指向一个会话）。
- `analyze_host`：对连接中的服务器做只读分析（操作系统、内核、架构、软件包、已安装工具）。
- `analyze_docker_container` + `docker_container_logs`：检视容器并流式获取其日志（`docker_logs_stream_start` / `poll_docker_logs` / `stop_docker_logs_stream`）。
- **Docker 日志标签与浮动**：容器的日志可作为一个独立的日志标签打开，并弹出为浮动窗口。标签重连时会自动重新发送其 `postConnectCmd`（例如原始的 `docker exec`），从而让面板在重连后保持一致。
- `command_help`：查询连接服务器上某命令的帮助 / 手册文本。
- 相关 UI 面板：`DockerPanel`、`DockerLogViewer`（Docker 传输层，显示由共享的 `LogViewer` 负责）、`DockerAnalysisPanel`、`HostAnalysisPanel`。

### Kubernetes

- 活动栏的 **K8s** 模式与 Docker 一样跟随当前聚焦的终端：`K8sHostRef` 要么是 `{kind:'ssh', jumpTabId}`（`kubectl` 跑在已连接 SSH 会话的跳板机上），要么是 `{kind:'local'}`（使用本机 CLI 与 kubeconfig）。作用域（上下文 / 命名空间 / 资源类型）收在列表上方的一行摘要里，不用时把选择器折叠起来；行列表支持搜索过滤。**默认选中「所有命名空间」**（切换上下文也会回到它），kubeconfig 未指明的命名空间里出问题时第一眼就能看到。该模式下名字下方的命名空间文本按命名空间取一个稳定颜色，不同命名空间的行一眼可分。
- 十种资源共用一套通用行模型（`src-tauri/src/k8s_host.rs` 的 `K8sResource`）：pods、deployments、statefulsets、daemonsets、services、ingresses、jobs、cronjobs、configmaps、secrets。每行带状态 chip、`ready/total`、重启次数与一行摘要；Pod 的摘要是镜像，**节点名单独占一行**显示在其下方。
- 行级操作：把清单作为带 YAML 高亮的可编辑标签页打开（应用走 `k8s_apply_yaml`）、对 deployment / statefulset 扩缩容、带应用内确认的删除、把 Pod 日志开在标签页里（与 Docker 日志页同一个查看器：跟随、着色、换行、行号、时间戳 / 级别高亮），以及在 Pod 内开 shell——本机宿主直接开一个独立 PTY，SSH 宿主则新开分栏并自动键入 `kubectl exec`。开 shell 前会先探测（`/bin/sh`，其次 bash）；镜像里两者都没有时（distroless / scratch，如 coreDNS），面板改为提供临时调试容器 `kubectl debug`，而不是发一条注定失败的命令。
- **端口转发**：转发 Pod / Service 端口，面板里查看进行中的转发并复用已保存规则；后端与终端共用同一事件通道上报，标签页关闭不会留下孤儿转发。
- **Helm**：`helm_probe` 判断 CLI 是否存在；Helm 标签页列出该命名空间的 release，values 与修订历史各自开在标签页里，并支持回滚与卸载。

### Git 管理面板

- 活动栏的 **Git** 模式一次管理一个仓库，宿主跟随当前聚焦的终端：SSH 会话经 exec 通道，没有终端时就是本机；两端共用一套 UI 与一组命令（`src-tauri/src/commands/git.rs`）。
- 全部走真实的 `git` CLI（不捆绑第三方库）：远端以 `env LC_ALL=C GIT_TERMINAL_PROMPT=0 … bash -lc '<逐参数引用>'` 在新 exec 通道里执行，本机直接 spawn `git`（`HideConsole`）；`git_probe` 负责找到可执行文件（含 Windows 常见安装路径）。
- 状态（porcelain v2）、diff（2MB 上限）、分页历史、分支与远端；暂存 / 取消暂存 / 丢弃 / 提交（含 amend）、分支创建 / 切换 / 删除、abort merge 或 rebase、以及给普通目录 `git init`。
- **Fetch / pull / push** 通过 `git-progress` 事件回报进度，可用 `git_cancel` 取消；pull 固定 `--ff-only`，非快进以 `git_not_fast_forward` 结束并提示去终端 merge。强制推送只提供 `--force-with-lease`，且必须先二次确认。
- 历史带提交图 lane 列；展开提交列出变更文件，点文件看该提交作用域的 diff；已跟踪文件可打开只读 **blame** 视图。
- 冲突：列出未合并路径，提供 ours / theirs / 标记已解决、只读三方视图（base / ours / theirs），并可 abort 进行中的 merge / rebase / cherry-pick / revert。
- **Stash**（push / pop / apply / drop）、带进度的 **clone**、远端增删、`git init`、选择器里的**限深限时仓库扫描**，以及**本地忽略**（追加 `.git/info/exclude`，不改受版本控制的 `.gitignore`）。
- 设置项 `git.localBin` 可在 GUI 进程 `PATH` 没有 Git 时指定本机可执行文件；「git 不可用」状态里也能直接填路径。
- 路径永不拼进 shell：远端参数逐个引用，后端拒绝绝对路径、盘符、反斜杠与 `..`。

### AI 助手

- 聊天面板（`AiChatPanel`），含两种模式：
  - **对话**（非流式，`ai_chat_sync`）。
  - **智能体**（带工具调用的流式模式，`run_agent_stream`）—— 一个完整的智能体循环，可在连接的服务器上调用工具。
- **两份独立对话**：检查栏里的 AI 标签是应用级对话——它不属于任何终端，在没有会话时也能打开，后端会拒绝为它的运行执行任何 shell 工具。要在 shell 里干活，请用各面板自己的停靠 AI，`run_command`、读取文件与**发送到终端**只在那里可用。
- **多模态输入**：可在消息中附加图片（后端通过 `openai_content` 接受结构化的多段 `content`），让模型能理解截图、示意图等。也支持直接把图片粘贴进输入框，点击缩略图可查看大图。
- **发送到终端**：把 AI 生成的代码块或选中的文本发送到当前面板，按连接类型（SSH、本地 Shell、串口、Telnet）分流；只插入文本而不自动执行，便于先审阅。
- **模板与重发**：在图片按钮旁通过模板下拉框插入提示词；可**编辑并重新发送**任意历史消息（基于编辑后的内容重新运行）。
- **暂停**：通过 `cancel_ai_chat` 中止正在进行的对话 / 智能体生成，并从中断处继续。
- **多 API 端点**：可保存多个 `AiEndpointProfile`，各自拥有加密的 API Key、端点 URL、模型与系统提示词。可选择一个作为当前激活配置。旧版单端点配置会自动迁移。
- **模型获取**：`list_ai_models` 调用 `{endpoint}/v1/models` 填充模型下拉框；始终支持手动输入。
- **智能体工具**（分发到拥有 `AppState` 访问权限的 Rust 后端）：`run_command`、`analyze_server`、`list_directory`、`read_file`、`list_connections`、`search_help` 等。工具调用归组在其对应的助手消息下，以工具卡片形式展示，并带有生命周期事件（`pending` → `executing` → `done`/`error`）。助手消息中的 Bash 代码块提供一键**复制**按钮。
- **安全性**：API Key 通过 AES-256-GCM 文件保险库加密存储（`encrypt_api_key` / `decrypt_api_key`）。加密密钥为机器专属文件（`vault.key`），不使用操作系统密钥环。

### 数据目录与数据库

- **数据目录可迁移**：在「设置 → 常规」中选择任意目录，`wrolp.db`、`recordings/`、`connections.json` 与窗口配置都会迁移过去。选择会写入 `data_root.json` 锚点文件（固定保存在默认目录），并在下次启动时生效：目标为空则复制现有数据，否则直接使用其中已有内容 —— 不会覆盖任何文件。
- **密钥跟随选项**：可选在下次迁移时一并携带 `vault.key`，让数据目录可整体搬运；默认关闭，密钥保持锚定本机。
- **数据库维护**：设置页显示 `wrolp.db` 当前占用与可回收空间，并提供**立即瘦身**（`VACUUM`）。删除会话或迁移旧录制时，空闲页达到一定规模也会自动回收，因此删掉数据后数据库不会再保持原大小。

### 窗口与系统集成

- 自定义标题栏（窗口 `decorations: false`）；窗口位置 / 尺寸 / 透明度持久化（`window.json`）。
- **系统托盘**（默认显示，可在设置中关闭）：托盘图标显示时关闭窗口会让应用（含其中的会话）留在托盘；图标隐藏时关闭即退出。托盘菜单可显示 / 隐藏窗口、隐藏托盘图标本身（需确认，并提示可在设置中重新开启）、切换到任意打开的会话、重新打开最近使用的连接或本地终端，以及退出（需确认）。
- 自动更新（GitHub Release 端点 —— 发布前需在 `tauri.conf.json` 中设置真实 `pubkey`）。设置中的 **启动时自动检测更新** 开关控制是否在启动时探测新版本；手动的「检查更新」不受影响。
- 持久化的连接配置（`connections.json`，已加密 —— 同时保存工作区）与 SQLite 数据库（`wrolp.db`，WAL 模式）存放在 OS 配置目录下的 `wrolp-terminal/`。

### 快捷键

- 应用绑定的每一个组合键都集中在一张表里（`src/lib/keybindings.ts`），并由 **设置 → 快捷键** 直接编辑：点某行的按键框，再按下新的组合，下一次按键即生效。搜索框既能搜动作，也能搜按键。
- 匹配是精确的，修饰键也算 —— `Ctrl+B` 不会连带触发 `Ctrl+Alt+B`。每行可单独解绑、单独恢复默认，也可整体重置；改动保存在 `localStorage`。
- shell 或系统离不了的键（Tab、Enter、Ctrl+C/V/X/Z/D/W）会被直接拒绝绑定；readline 的其余控制键允许绑定，但会提示「此后不再传给 shell」。`Tab` 在任何位置都仍然留给 shell 做自己的补全。
- 默认值：`Ctrl+K` 命令面板 · `Ctrl+Shift+P` 命令片段 · `Ctrl+Shift+H` 命令历史 · `Ctrl+Shift+F` 双栏文件 · `Ctrl+B` / `Ctrl+Alt+B` 侧栏 · `Ctrl+J` / `Ctrl+Alt+J` 下栏 · `Ctrl+Alt+I` 检视器 · `Ctrl+\` 分屏 · `Alt+/` 补全 · `Shift+PgUp/PgDn/Home/End` 回滚 · `Ctrl+S` 保存 · `Esc` 关闭浮层。

## 系统依赖

### Linux（Debian / Ubuntu）

```bash
sudo apt-get install -y pkg-config libdbus-1-dev libssl-dev libgtk-3-dev libjavascriptcoregtk-4.1-dev libsoup-3.0-dev libwebkit2gtk-4.1-dev
```

### macOS / Windows

无需额外依赖。

## 安装

### 1. 安装 Rust 工具链

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

### 2. 安装前端依赖

已提交 `yarn.lock`，建议使用 `yarn`：

```bash
yarn        # 或：npm install
```

## 开发

```bash
yarn tauri dev      # 或：npm run tauri dev
```

Tauri 2 会在加载前端前，通过 `beforeDevCommand` 自动启动 Vite 开发服务器。

仅前端开发服务器（不含 Rust / SSH，适合界面开发）：

```bash
yarn dev
```

### 调试 Rust 后端

- **日志**：后端诊断信息通过 `eprintln!` 输出到 stderr（在 `yarn tauri dev` 终端中可见）。在需要处添加 `eprintln!("[module] ...")` 即可。
- **静态检查 / 测试**：
  ```bash
  cd src-tauri
  cargo check                 # 类型检查
  cargo build                 # 调试构建
  cargo clippy                # Lint
  cargo test                  # 运行全部 Rust 单元测试
  cargo run --bin ssh_test    # 独立的 russh 连通性探测（src/ssh_test.rs）
  ```
- **断点调试**：`.vscode/launch.json` 中的 `Debug Tauri (dev)`（需 CodeLLDB 扩展）会以 `RUST_BACKTRACE=1` 构建并启动二进制。注意它启动的是独立进程 —— 不要同时运行 `yarn tauri dev`。多数后端工作通常使用 `yarn tauri dev` 配合 `eprintln!` 日志即可。
- **注意事项**：终端输出通过轮询（`poll_output`）获取而非事件流；新增的 `#[tauri::command]` 需要重新构建后端（重启 `yarn tauri dev`）。

## 构建

```bash
yarn build:clean     # 先清理自己的构建目录再构建，适合要交付的安装包
yarn tauri build     # 增量开发构建，产物在 src-tauri/target/
```

`build:clean` 为两种 Windows 架构（x64 与 arm64）各构建一个 MSI 到 `src-tauri/target-release/`（产物在 `target-release/<triple>/release/bundle/msi/`），因此清理时不会和 rust-analyzer 或正在运行的开发构建抢 `src-tauri/target/` 里的文件——Windows 上那个占用会让 `cargo clean` 直接报 `os error 5`。打包目标仅 `["msi"]`。

arm64 一半需要一次性装好 Rust target、MSVC ARM64 工具链与 LLVM 的 clang（`aws-lc-sys` 和 `ring` 在 Windows ARM64 上都拒绝纯 `cl.exe`）：

```bash
rustup target add aarch64-pc-windows-msvc
# Visual Studio Installer -> Build Tools -> 单个组件：
#   “MSVC v143 - VS 2022 C++ ARM64/ARM64EC build tools”
#   “C++ Clang Compiler for Windows”（clang / clang-cl）
```

Clang 组件安装在 `VC\Tools\Llvm\x64\bin` 下，但不会把该目录加进 `PATH`；`ring` 的构建脚本要求能直接按名字找到 `clang.exe`。

构建成功后只保留各架构的 `release/`：`debug/`、`tmp/` 与 cargo 的 `.fingerprint` 缓存会被删除以回收磁盘，因此下次发布会重新编译整棵依赖树。需要在调试打包步骤时保留它们，可设 `RELEASE_KEEP_TARGET=1`。

### 清理重建

```bash
yarn clean           # 清理开发产物：cargo clean + 删除 dist/
yarn tauri build
```

`yarn clean` 是开发侧的清理，需要 `src-tauri/target/` 没有被占用（Windows 报「拒绝访问」时先关掉正在运行的应用，或在编辑器里重启 rust-analyzer）。发布流程不会碰这个目录。

## 发布

```bash
gh auth login -h github.com

yarn run publish
```

`publish` 会先清空自己的构建目录（`src-tauri/target-release`）再构建，因此发布产物不会继承上一次构建留下的对象——图标尤其如此，而且这个清理不会被开发目录里的文件占用挡住。它构建 x64 与 arm64 两个架构、上传两个 MSI，并生成同时带 `windows-x86_64` 与 `windows-aarch64` 条目的 `latest.json`，让各架构自行更新。构建成功后会删除该目录下除各架构 `release/` 之外的全部内容以回收磁盘。若只是在调试打包步骤本身，可设 `RELEASE_SKIP_CLEAN=1` 复用已有产物。

## 测试

### Rust 单元测试与集成

```bash
cd src-tauri
cargo test                 # 运行全部 Rust 单元测试（local_fs、ai_term 等模块内的 #[cfg(test)]）
cargo run --bin ssh_test   # 独立的 russh 连通性探测二进制
```

- 后端单测分散在各模块内（如 `local_fs.rs`、`ai_term.rs`），用 `#[cfg(test)]` + `#[tokio::test]` 编写，覆盖纯逻辑（路径解析、协议编解码、RemoteFs 适配、配置校验等）。
- 新增涉及纯逻辑的功能时，优先补单测；涉及真实网络/进程的功能用 `ssh_test` 这类独立二进制做冒烟探测。

### 前端 E2E（Playwright + 模拟 IPC）

E2E 基于 Playwright，阶段一：在真实浏览器中运行 Vite 前端（`yarn dev`），通过注入假的 `window.__TAURI_INTERNALS__` 把 Tauri 后端打桩（见 `e2e/ui/helpers/tauriMock.ts`），**无需编译 Rust 即可验证 UI**。

```bash
# 首次运行需安装 Playwright 浏览器
npx playwright install

# 运行全部 E2E
yarn test:e2e              # 等价于 npx playwright test

# 指定端口（CI 或本机已占用默认 1420 时）
E2E_PORT=1430 yarn test:e2e
```

- 用例位于 `e2e/ui/`（如 `terminal.spec.ts`、`connections.spec.ts`、`command-list.spec.ts`、`app-boot.spec.ts`）。
- 后端打桩点位于 `e2e/ui/helpers/tauriMock.ts`：按 `invoke` 的命令名返回固定或参数化的响应，便于在无真实 SSH / 服务器的情况下验证前端行为。

## 技术栈

- **前端**：React 19 + TypeScript + xterm.js + Monaco 编辑器 + Vite + SCSS
- **后端**：Tauri 2 + Rust (tokio) + russh / russh-sftp
- **SSH**：纯 Rust 异步 SSH 客户端 [`russh`](https://github.com/warp-tech/russh)
- **IPC**：Tauri `invoke` 命令 + 前端轮询终端输出（Windows 后台线程的权宜之计）。Tauri 事件仅用于少数前端无法轮询的推送通知：`connection-closed`、`connection-suspect`、`connection-ok`、`transfer-progress`、`tunnel-changed`、`ai-term-mark`、`native-drag-drop`、`baud-detect-progress`。
- **存储**：所有数据集中在一个可迁移的数据目录下 —— `window.json`（窗口位置尺寸、透明度、录制与保活设置）、**加密的** `connections.json`（连接与工作区）、`wrolp.db`（SQLite，WAL：会话索引、命令集、片段）与 `recordings/`（按会话保存的 NDJSON 事件文件）；机密通过 AES-256-GCM 文件保险库加密（不使用 OS 密钥环）。

## 约定

- 与 Rust 共享的类型在 Rust 侧使用 `#[serde(rename_all = "camelCase")]`，并在 `src/types.ts` 中使用对应的 camelCase 接口。
- 前端格式由 Prettier 强制约束（`.prettierrc`：singleQuote、no semi、printWidth 100）—— 运行 `yarn format`。
- 后端命令按职责拆分在 `src-tauri/src/commands/` 下的子模块中（如 `serial.rs`）；新增命令还要在 `src-tauri/src/lib.rs` 的 `generate_handler!` 列表中注册，前端包装函数放在 `src/commands.ts`。

## 许可证

本项目基于 [MIT 许可证](./LICENSE) 发布（Copyright (c) 2026 Wrolp），详见 [LICENSE](./LICENSE)。简要说明：

- 允许自由使用、复制、修改、合并、发布、分发、再授权和销售本软件的副本，包括用于商业目的。
- 在所有副本或重要部分中必须保留版权声明与本许可证声明。
- 本软件按「原样」提供，不含任何明示或暗示的担保；作者或版权持有人不对任何索赔、损害或其他责任负责。

## 致谢

- [russh](https://github.com/warp-tech/russh) —— 纯 Rust 异步 SSH 客户端
- [Tauri](https://tauri.app/) —— 应用框架
- [React](https://react.dev/) —— UI 库
- [xterm.js](https://xtermjs.org/) —— 终端渲染
- [Monaco Editor](https://microsoft.github.io/monaco-editor/) —— 代码编辑器
- ……以及许多其他让本项目得以实现的开源库。
