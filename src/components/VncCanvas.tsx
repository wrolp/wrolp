import { useEffect, useRef, useState, useCallback } from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { base64 } from 'rfc4648'
import { save as saveDialog } from '@tauri-apps/plugin-dialog'
import { SpiceUsbPanel } from './SpiceUsbPanel'
import {
  closeSpice,
  closeVnc,
  connectSpice,
  connectVnc,
  pollSpiceFrame,
  pollVideo,
  readClipboardText,
  saveConsoleScreenshot,
  spiceDiagLines,
  spiceInput,
  spicePasteText,
  vncSelectScreen,
  vncSendKey,
  vncSendPointer,
} from '../commands'
import { useI18n } from '../i18n'
import { codeToScancode } from '../lib/spiceScancodes'
import type { ConnectionConfig, SpiceInputEvent, VncFrame, VncScreenRect } from '../types'

/** Chords the host OS would swallow before they ever reach the canvas
 *  (Ctrl+Alt+Del, Alt+Tab, Alt+F4...). Keysyms follow X11/RFB conventions. */
const VNC_SPECIAL_KEYS = [
  { labelKey: 'vncKeyCtrlAltDel', keysyms: [0xffe3, 0xffe9, 0xffff] },
  { labelKey: 'vncKeyAltTab', keysyms: [0xffe9, 0xff09] },
  { labelKey: 'vncKeyAltEsc', keysyms: [0xffe9, 0xff1b] },
  { labelKey: 'vncKeyCtrlShiftEsc', keysyms: [0xffe3, 0xffe1, 0xff1b] },
  { labelKey: 'vncKeyAltF4', keysyms: [0xffe9, 0xffc1] },
  { labelKey: 'vncKeySuper', keysyms: [0xffeb] },
  { labelKey: 'vncKeyPrintScreen', keysyms: [0xff61] },
] as const

/** The same host-swallowed chords for SPICE, as DOM codes resolved through
 *  the scancode table (the inputs channel wants PC set-1 scancodes). */
const SPICE_SPECIAL_KEYS = [
  { labelKey: 'vncKeyCtrlAltDel', codes: ['ControlLeft', 'AltLeft', 'Delete'] },
  { labelKey: 'vncKeyAltTab', codes: ['AltLeft', 'Tab'] },
  { labelKey: 'vncKeyAltEsc', codes: ['AltLeft', 'Escape'] },
  { labelKey: 'vncKeyCtrlShiftEsc', codes: ['ControlLeft', 'ShiftLeft', 'Escape'] },
  { labelKey: 'vncKeyAltF4', codes: ['AltLeft', 'F4'] },
  { labelKey: 'vncKeySuper', codes: ['MetaLeft'] },
  { labelKey: 'vncKeyPrintScreen', codes: ['PrintScreen'] },
] as const

interface Props {
  tabId: number
  /** Which remote-display protocol the tab speaks. Both stream frames into the
   *  same `video_frames` ring: VNC polls it with `pollVideo`, SPICE with the
   *  binary `pollSpiceFrame` (frame + pointer in one response). */
  kind?: 'vnc' | 'spice'
  /** The saved connection this tab renders. The session is opened here on
   *  mount so a tab restored into another pane reconnects on its own. */
  config: ConnectionConfig | null
  /** Bumped by the shell's reconnect action (Enter on a dead tab). */
  reconnectTrigger?: number
  onStatusChange?: (status: 'connected' | 'error', errorMessage?: string) => void
  /** When true, the native tab bar / sidebar is hidden and the canvas
   *  renders edge-to-edge inside the workspace pane. */
  fullscreen?: boolean
}

/**
 * Remote desktop canvas for VNC (RFB) and SPICE sessions.
 *
 * Lifecycle: the matching `connect*` command runs on mount here — the backend
 *  handshake either
 *  succeeds (frames start arriving in the shared `video_frames` ring) or
 *  fails, in which case we report it through `onStatusChange`; the shell's
 *  tab placeholder then shows the message and the Retry button. Unmount
 *  closes the session.
 *  The backend's `video_frames` ring buffer is shared per tab so reconnects
 *  just work without any UI-side re-binding.
 *
 * 1. requestAnimationFrame drives `pollVideo` (VNC) / `pollSpiceFrame` (SPICE)
 *     at up to ~60 Hz. We call the backend with the last frame seq we rendered
 *     so old frames are dropped before the wire round-trip — this keeps
 *     latency capped even when the frontend can't keep up with the server.
 * 2. Pixels are uploaded straight into a WebGL2 texture from the ArrayBuffer
 *     the backend returned (no `ImageData` copy, no 2D-canvas re-upload); the
 *     canvas keeps the server's native resolution and CSS does the scaling.
 * 3. Keyboard/mouse events are translated into the protocol's input events
 *     (RFB keysyms / SPICE scancodes; RFB pointer mask / absolute SPICE
 *     position). SPICE batches everything produced within one animation frame
 *     into a single `spiceInput` call; VNC keeps its per-event commands.
 */
/** Draws RGBA rectangles into the remote-display canvas. */
interface FrameRenderer {
  /**
   * Upload one rectangle and redraw. `frameW/frameH` is the whole framebuffer,
   * `x/y/w/h` the changed rectangle inside it.
   */
  paint(
    x: number,
    y: number,
    w: number,
    h: number,
    frameW: number,
    frameH: number,
    pixels: Uint8ClampedArray,
  ): void
}

const GL_VERTEX = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos;
  gl_Position = vec4(a_pos.x * 2.0 - 1.0, 1.0 - a_pos.y * 2.0, 0.0, 1.0);
}`

const GL_FRAGMENT = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform sampler2D u_tex;
out vec4 out_color;
void main() {
  out_color = texture(u_tex, v_uv);
}`

/**
 * WebGL2 renderer when available, plain 2D otherwise.
 *
 * `texSubImage2D` consumes the `Uint8ClampedArray` view over the IPC
 * ArrayBuffer directly: the pixels go from the WebView's buffer into a GPU
 * texture without the extra `ImageData` copy (and 2D-canvas rasterisation)
 * that `putImageData` costs on every frame.
 *
 * Only SPICE asks for it: that path is binary and delta-based, so the upload is
 * the last per-frame cost left. VNC still ships base64 whole frames (the base64
 * decode dominates), and keeping it on the 2D context preserves the exact
 * pixel semantics its tests assert.
 */
function createFrameRenderer(cv: HTMLCanvasElement, allowGl: boolean): FrameRenderer | null {
  const gl = allowGl
    ? cv.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        // Screenshots read the canvas back after compositing; without this the
        // drawing buffer is cleared and toDataURL would be black.
        preserveDrawingBuffer: true,
      })
    : null
  if (gl) {
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)
      if (!shader) return null
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null
    }
    const vs = compile(gl.VERTEX_SHADER, GL_VERTEX)
    const fs = compile(gl.FRAGMENT_SHADER, GL_FRAGMENT)
    const program = gl.createProgram()
    if (vs && fs && program) {
      gl.attachShader(program, vs)
      gl.attachShader(program, fs)
      gl.linkProgram(program)
    }
    const tex = gl.createTexture()
    if (program && tex && gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.useProgram(program)
      // One quad covering the viewport. `a_pos` is (0, 0) at the top-left,
      // which is also where texture row 0 lands — no extra Y flip on upload.
      const buffer = gl.createBuffer()
      if (!buffer) return null
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]),
        gl.STATIC_DRAW,
      )
      const pos = gl.getAttribLocation(program, 'a_pos')
      gl.enableVertexAttribArray(pos)
      gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0)
      gl.uniform1i(gl.getUniformLocation(program, 'u_tex'), 0)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
      let sized = { w: 0, h: 0 }
      return {
        paint(x, y, w, h, frameW, frameH, pixels) {
          if (sized.w !== frameW || sized.h !== frameH) {
            cv.width = frameW
            cv.height = frameH
            gl.bindTexture(gl.TEXTURE_2D, tex)
            gl.texImage2D(
              gl.TEXTURE_2D,
              0,
              gl.RGBA8,
              frameW,
              frameH,
              0,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              null,
            )
            gl.viewport(0, 0, frameW, frameH)
            sized = { w: frameW, h: frameH }
          }
          gl.bindTexture(gl.TEXTURE_2D, tex)
          gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
          gl.drawArrays(gl.TRIANGLES, 0, 6)
        },
      }
    }
  }
  const ctx = cv.getContext('2d', { alpha: false })
  if (!ctx) return null
  return {
    paint(x, y, w, h, frameW, frameH, pixels) {
      if (cv.width !== frameW || cv.height !== frameH) {
        cv.width = frameW
        cv.height = frameH
      }
      ctx.putImageData(new ImageData(pixels, w, h), x, y)
    },
  }
}

export function VncCanvas({
  tabId,
  kind = 'vnc',
  config,
  reconnectTrigger = 0,
  onStatusChange,
}: Props) {
  const { t } = useI18n()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  // Gates the "connecting" hint only; the error itself is rendered by the
  // shell's tab placeholder (single source, next to its Retry button).
  const [failed, setFailed] = useState(false)
  // Backend connection diagnostics, shown under the hint while no frame has
  // arrived: a screenshot then carries what actually failed.
  const [diagLines, setDiagLines] = useState<string[]>([])

  // Current frame metadata — set once from the first decoded frame so we know
  // how to map CSS coordinates back to the server's native pixel space.
  const [frameMeta, setFrameMeta] = useState<{ w: number; h: number } | null>(null)
  // Read-only console (saved on the connection): no keyboard, pointer or
  // paste input leaves the canvas.
  const viewOnly = config?.vncViewOnly === true
  // Xinerama screens reported by the server (empty for single-screen ones)
  // and the one currently focused (null = whole desktop).
  const [screens, setScreens] = useState<VncScreenRect[]>([])
  const [screenIndex, setScreenIndex] = useState<number | null>(null)
  const [usbOpen, setUsbOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  // Hand tool: only offered while the zoomed picture overflows, and while it
  // is on a drag pans the scroller instead of reaching the guest.
  const [panMode, setPanMode] = useState(false)
  const [panning, setPanning] = useState(false)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  // Float windows have no pane header: their console toolbar is a draggable
  // pill that collapses to a single grip button.
  const [floatToolsCollapsed, setFloatToolsCollapsed] = useState(false)
  // Anchored to the edge the grip was left on: `right` keeps the grip at the
  // right end (tools to its left), `left` mirrors that on the left edge.
  // `null` means the default top-right corner.
  const [floatToolsPos, setFloatToolsPos] = useState<
    { top: number; left: number } | { top: number; right: number } | null
  >(null)
  const [floatToolsDragging, setFloatToolsDragging] = useState(false)
  const floatToolsRef = useRef<HTMLDivElement | null>(null)
  const overlayDragRef = useRef(false)
  // The pane title bar hosts the console buttons (PNG / USB / Keys / Paste).
  // A floated window has no such header, so `null` keeps the overlay toolbar.
  const [toolbarHost, setToolbarHost] = useState<HTMLElement | null>(null)
  useEffect(() => {
    setToolbarHost(document.querySelector<HTMLElement>(`[data-console-tools="${tabId}"]`))
  }, [tabId])
  const screensKeyRef = useRef('')
  // Keep the last known aspect ratio during an in-place reconnect. The old
  // bitmap remains visible under the connecting hint and must not be stretched
  // across the whole pane while `frameMeta` is temporarily cleared.
  const lastFrameMetaRef = useRef<{ w: number; h: number } | null>(null)
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 })

  // Fit the canvas element itself, not only its bitmap. `object-fit: contain`
  // leaves the element covering the letterbox bars, so clicks there still reach
  // the guest; the bars must instead remain ordinary application space.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const measure = () => {
      const { width, height } = container.getBoundingClientRect()
      setContainerSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  const layoutFrame = frameMeta ?? lastFrameMetaRef.current
  // Focused Xinerama screen (null = whole desktop); the stage shows only that
  // region while the canvas still holds the full framebuffer, offset so the
  // screen lines up with the viewport.
  const selectedScreen = screenIndex !== null && screens[screenIndex] ? screens[screenIndex] : null
  const viewportW = selectedScreen ? selectedScreen.width : (layoutFrame?.w ?? 0)
  const viewportH = selectedScreen ? selectedScreen.height : (layoutFrame?.h ?? 0)
  const fitScale =
    layoutFrame &&
    viewportW > 0 &&
    viewportH > 0 &&
    containerSize.width > 0 &&
    containerSize.height > 0
      ? Math.min(containerSize.width / viewportW, containerSize.height / viewportH)
      : null
  // Manual zoom: `fit` follows the pane, `custom` is an explicit factor
  // (1 = one CSS pixel per framebuffer pixel). Only the CSS box changes; the
  // bitmap stays at the server's native resolution.
  const [zoomMode, setZoomMode] = useState<'fit' | 'custom'>('fit')
  const [zoom, setZoom] = useState(1)
  const scale = zoomMode === 'custom' ? zoom : fitScale
  const stageSize =
    layoutFrame && scale !== null
      ? { width: viewportW * scale, height: viewportH * scale }
      : { width: '100%' as const, height: '100%' as const }
  const canvasBox =
    layoutFrame && scale !== null
      ? {
          left: -(selectedScreen?.x ?? 0) * scale,
          top: -(selectedScreen?.y ?? 0) * scale,
          width: layoutFrame.w * scale,
          height: layoutFrame.h * scale,
        }
      : null
  const displayW = typeof stageSize.width === 'number' ? stageSize.width : 0
  const displayH = typeof stageSize.height === 'number' ? stageSize.height : 0
  // A custom zoom larger than the pane turns the middle layer into a scroller
  // anchored at the top-left; everything else stays centred.
  const overflows = displayW > containerSize.width + 0.5 || displayH > containerSize.height + 0.5
  // No scrollbar, no hand tool: zooming back to fit ends the mode so the next
  // overflow starts with ordinary remote input.
  useEffect(() => {
    if (!overflows) {
      setPanMode(false)
      setPanning(false)
    }
  }, [overflows])
  const effectiveScale = zoomMode === 'custom' ? zoom : fitScale
  const clampZoom = (z: number) => Math.min(8, Math.max(0.1, z))

  const lastSeqRef = useRef(0)
  // The canvas size currently installed. A ref, not local state of the render
  // loop: a reconnect resets it to 0×0 (below), so the first frame after the
  // reconnect re-runs the resize path — which is also what re-arms
  // `frameMeta`. As a loop-local variable it survived the reconnect, the
  // size comparison then skipped that path, and the "connecting" overlay
  // stayed up forever while frames kept painting underneath.
  const installedRef = useRef({ w: 0, h: 0 })

  // SPICE pointer overlay: the guest pointer is drawn by us, from the same
  // response that carries the frame, so frame updates carry screen content
  // only. While a remote pointer is drawn the local arrow is hidden — two
  // cursors on screen at once is the obvious symptom of forgetting that.
  const cursorCanvasRef = useRef<HTMLCanvasElement>(null)
  const cursorShapeRef = useRef<{ data: ImageData; hotX: number; hotY: number } | null>(null)
  const cursorPosRef = useRef<{ x: number; y: number; hotX: number; hotY: number } | null>(null)
  const cursorShapeSeqRef = useRef(0)
  const cursorPosSeqRef = useRef(0)
  // Sequence of the last VNC cursor shape applied (Cursor pseudo-encoding).
  const vncCursorSeqRef = useRef(0)
  // Last local mouse position in framebuffer coordinates, and whether the
  // overlay needs a repaint. The pointer is drawn from these so it follows the
  // mouse within a frame instead of waiting for the guest to report back.
  const localPosRef = useRef<{ x: number; y: number } | null>(null)
  const overlayDirtyRef = useRef(false)
  const [remotePointer, setRemotePointer] = useState(false)
  const remotePointerRef = useRef(false)
  // Whether the guest has a VDagent, i.e. whether its own Ctrl+V can paste the
  // host clipboard. Reported in every frame header; `null` until a frame has
  // arrived (the paste button only appears once this is known to be false).
  const [clipboardAgent, setClipboardAgent] = useState<boolean | null>(null)
  // `null` until a frame reports it, so the first "no agent" frame really does
  // flip the state (a `false` initial value would compare equal and leave the
  // paste button hidden forever).
  const clipboardAgentRef = useRef<boolean | null>(null)
  // The backend's verdict on "a key went out and the guest painted nothing for
  // two seconds". Shown as a badge: without it "typing is ignored" and "the
  // picture is frozen" are visually identical.
  const [noEcho, setNoEcho] = useState(false)
  const noEchoRef = useRef(false)
  // VNC only: menu of chords the host OS would swallow (see VNC_SPECIAL_KEYS).
  const [keysMenuOpen, setKeysMenuOpen] = useState(false)

  // While the backend reports "keys are not being echoed", pull the tab's
  // diagnostics so the canvas names the reason itself. A frozen picture is the
  // one symptom whose cause is never on screen, and a screenshot is usually all
  // a bug report carries.
  useEffect(() => {
    if (kind !== 'spice' || !noEcho) return
    let stopped = false
    const pull = () => {
      spiceDiagLines(tabId)
        .then((lines) => {
          if (!stopped) setDiagLines(lines.slice(-3))
        })
        .catch(() => {})
    }
    pull()
    const id = window.setInterval(pull, 1000)
    return () => {
      stopped = true
      window.clearInterval(id)
    }
  }, [kind, tabId, noEcho])

  // The connect effect must not re-run because the parent handed us a fresh
  // object literal; read the latest config/status callback through refs.
  const configRef = useRef(config)
  configRef.current = config
  const onStatusChangeRef = useRef(onStatusChange)
  onStatusChangeRef.current = onStatusChange

  // --- connection lifecycle ---

  useEffect(() => {
    const cfg = configRef.current
    if (!cfg) return
    let cancelled = false

    // Fresh session on this tab: drop seq + dimensions so the next frame
    // resizes the canvas instead of being skipped as "already rendered".
    setFailed(false)
    setFrameMeta(null)
    installedRef.current = { w: 0, h: 0 }
    cursorShapeRef.current = null
    cursorPosRef.current = null
    cursorShapeSeqRef.current = 0
    cursorPosSeqRef.current = 0
    vncCursorSeqRef.current = 0
    remotePointerRef.current = false
    setRemotePointer(false)
    localPosRef.current = null
    overlayDirtyRef.current = false
    noEchoRef.current = false
    setNoEcho(false)
    setDiagLines([])
    lastSeqRef.current = 0
    screensKeyRef.current = ''
    setScreens([])
    setScreenIndex(null)

    const connect =
      kind === 'spice'
        ? connectSpice(
            {
              id: cfg.id,
              name: cfg.name,
              host: cfg.host,
              port: cfg.port || 5900,
              password: cfg.password,
              group: cfg.group,
              workspaceId: cfg.workspaceId,
              viaConnectionId: cfg.vncViaConnectionId,
              viaRemoteHost: cfg.vncViaRemoteHost,
              tls: cfg.spiceTls === true,
              sharedFolder: cfg.spiceSharedFolder?.trim() || undefined,
              compression: cfg.spiceCompression || undefined,
              smartcard: cfg.spiceSmartcard === true,
            },
            tabId,
          )
        : connectVnc(
            {
              id: cfg.id,
              name: cfg.name,
              host: cfg.host,
              port: cfg.port || 5900,
              authType:
                (cfg.vncAuthType as 'none' | 'vnc' | 'vencrypt' | 'ra2' | 'macos' | undefined) ??
                'vnc',
              password: cfg.password,
              username: cfg.username || undefined,
              group: cfg.group,
              workspaceId: cfg.workspaceId,
              viaConnectionId: cfg.vncViaConnectionId,
              viaRemoteHost: cfg.vncViaRemoteHost,
              colorDepth: cfg.vncColorDepth === 16 ? 16 : 32,
              continuousUpdates: cfg.vncContinuousUpdates === true,
              tls: cfg.vncTls === true,
            },
            tabId,
          )
    connect
      .then(() => {
        if (!cancelled) onStatusChangeRef.current?.('connected')
      })
      .catch((e: unknown) => {
        if (cancelled) return
        setFailed(true)
        onStatusChangeRef.current?.('error', String(e))
      })

    return () => {
      cancelled = true
      if (kind === 'spice') {
        closeSpice(tabId)
      } else {
        closeVnc(tabId)
      }
    }
  }, [tabId, kind, config?.id, reconnectTrigger])

  // --- render loop ---

  // While a SPICE console has not produced a frame yet, poll the backend's
  // connection diagnostics so the hint can show where it is stuck.
  useEffect(() => {
    if (kind !== 'spice' || frameMeta || failed) return
    let cancelled = false
    const tick = async () => {
      try {
        const lines = await spiceDiagLines(tabId)
        // The e2e mock resolves unknown commands with nothing at all.
        if (!cancelled) setDiagLines(Array.isArray(lines) ? lines : [])
      } catch {
        // Diagnostics are best-effort only.
      }
    }
    void tick()
    const timer = window.setInterval(tick, 500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [kind, tabId, frameMeta, failed, reconnectTrigger])

  // --- SPICE input batching ------------------------------------------------
  // One IPC per animation frame instead of one per pointer move: the queue
  // holds everything produced since the last flush, and consecutive moves
  // collapse to the newest position (only that one is meaningful). Keys and
  // buttons flush immediately — their order relative to the motion matters.
  const inputQueueRef = useRef<SpiceInputEvent[]>([])
  const inputRafRef = useRef(0)
  const flushInput = useCallback(() => {
    if (inputRafRef.current) {
      cancelAnimationFrame(inputRafRef.current)
      inputRafRef.current = 0
    }
    const batch = inputQueueRef.current
    if (batch.length === 0) return
    inputQueueRef.current = []
    void spiceInput(tabId, batch)
  }, [tabId])
  const sendInput = useCallback(
    (events: SpiceInputEvent[]) => {
      const queue = inputQueueRef.current
      for (const event of events) {
        const last = queue[queue.length - 1]
        if (event.kind === 'move' && last?.kind === 'move') queue[queue.length - 1] = event
        else queue.push(event)
      }
      if (events.some((event) => event.kind !== 'move')) flushInput()
      else if (!inputRafRef.current) inputRafRef.current = requestAnimationFrame(flushInput)
    },
    [flushInput],
  )
  useEffect(
    () => () => {
      if (inputRafRef.current) cancelAnimationFrame(inputRafRef.current)
    },
    [],
  )

  useEffect(() => {
    let rafId = 0
    let stopped = false
    const canvas = canvasRef.current
    // Deliberately NOT WebGL for SPICE: when the WebView2 GPU context is lost
    // (driver reset, RDP session, sleep/wake) every later `texSubImage2D` is a
    // silent no-op — no exception, no lost-context event we act on — and the
    // console keeps accepting input while the picture never updates again. The
    // 2D path costs one `ImageData` copy per frame and cannot fail that way.
    const renderer = canvas ? createFrameRenderer(canvas, false) : null
    if (!renderer) return
    // One-shot: make the canvas the keyboard target as soon as the session
    // proves alive, but never steal focus from another control.
    let autoFocused = false
    // SPICE pointer overlay: the shape comes from the guest, the *position*
    // from the local mouse. In client (absolute) mouse mode the guest usually
    // sends one shape and then keeps its own cursor hidden, precisely so the
    // client can draw it without a round trip — drawing at the guest-reported
    // position instead left a stale arrow under a hidden local pointer, which
    // reads as "the mouse stopped moving". The guest position is only a
    // fallback for when the mouse is outside the canvas.
    const drawCursor = () => {
      const ov = cursorCanvasRef.current
      const dims = installedRef.current
      if (!ov || !dims.w || !dims.h) return
      if (ov.width !== dims.w || ov.height !== dims.h) {
        ov.width = dims.w
        ov.height = dims.h
      }
      const ctx = ov.getContext('2d')
      if (!ctx) return
      ctx.clearRect(0, 0, ov.width, ov.height)
      const shape = cursorShapeRef.current
      const guest = cursorPosRef.current
      const pos = localPosRef.current ?? guest
      if (shape && pos) {
        ctx.putImageData(shape.data, pos.x - shape.hotX, pos.y - shape.hotY)
      }
    }

    /** Make the canvas the keyboard target once, without stealing focus. */
    const focusOnce = () => {
      if (autoFocused) return
      autoFocused = true
      const cv = canvasRef.current
      if (
        cv &&
        (document.activeElement === document.body ||
          document.activeElement === document.documentElement)
      ) {
        cv.focus()
      }
    }

    /**
     * Track the framebuffer size. The renderer resizes the canvas itself;
     * re-assigning `cv.width` clears the surface, so this only fires when the
     * size actually changed (a reconnect resets the ref first).
     */
    const ensureSize = (frameWidth: number, frameHeight: number) => {
      const installed = installedRef.current
      if (installed.w === frameWidth && installed.h === frameHeight) return
      installedRef.current = { w: frameWidth, h: frameHeight }
      lastFrameMetaRef.current = installedRef.current
      setFrameMeta(installedRef.current)
      overlayDirtyRef.current = true // the overlay resized with it
    }

    // SPICE responses are a binary blob: a 92-byte header, then the frame's
    // pixels, then the pointer shape's pixels. The layout is documented next to
    // `poll_spice_frame` in `commands/spice.rs`.
    const SPICE_HEADER = 92
    const SPICE_MAGIC = 0x46505357 // "WSPF"
    const SPICE_FLAG_FRAME = 1 << 0
    const SPICE_FLAG_CURSOR = 1 << 1
    const SPICE_FLAG_CURSOR_SHAPE = 1 << 2
    const SPICE_FLAG_CLIPBOARD_AGENT = 1 << 3
    const SPICE_FLAG_NO_ECHO = 1 << 4
    // bit 5 = the head layout follows the cursor pixels: u32 count, then one
    // x/y/w/h quadruple per head.
    const SPICE_FLAG_SCREENS = 1 << 5

    /** Paint one `poll_spice_frame` response (frame and/or pointer). */
    const paintSpiceBlob = (buf: ArrayBuffer) => {
      if (buf.byteLength < SPICE_HEADER) return
      const view = new DataView(buf)
      if (view.getUint32(0, true) !== SPICE_MAGIC) return
      const flags = view.getUint32(44, true)
      const frameLen = view.getUint32(40, true)
      const agentConnected = (flags & SPICE_FLAG_CLIPBOARD_AGENT) !== 0
      if (agentConnected !== clipboardAgentRef.current) {
        clipboardAgentRef.current = agentConnected
        setClipboardAgent(agentConnected)
      }
      const stalled = (flags & SPICE_FLAG_NO_ECHO) !== 0
      if (stalled !== noEchoRef.current) {
        noEchoRef.current = stalled
        setNoEcho(stalled)
      }

      if (flags & SPICE_FLAG_FRAME) {
        const seq = Number(view.getBigUint64(8, true))
        const x = view.getUint32(16, true)
        const y = view.getUint32(20, true)
        const w = view.getUint32(24, true)
        const h = view.getUint32(28, true)
        // Validate before touching the canvas: `new ImageData` throws on a
        // payload that doesn't match the announced size, and by then the
        // canvas would already have been resized (and thus cleared).
        if (w > 0 && h > 0 && frameLen === w * h * 4 && SPICE_HEADER + frameLen <= buf.byteLength) {
          lastSeqRef.current = seq
          const frameW = view.getUint32(32, true)
          const frameH = view.getUint32(36, true)
          ensureSize(frameW, frameH)
          // SPICE sends only the changed rectangle; painting at the offset is
          // what turns a keystroke into a few hundred pixels instead of a
          // full-frame upload.
          const pixels = new Uint8ClampedArray(buf, SPICE_HEADER, frameLen)
          renderer.paint(x, y, w, h, frameW, frameH, pixels)
          focusOnce()
        }
      }

      const cursorLen = view.getUint32(88, true)
      if (flags & SPICE_FLAG_CURSOR) {
        if (!remotePointerRef.current) {
          remotePointerRef.current = true
          setRemotePointer(true) // hide the local arrow: the guest's is drawn
        }
        cursorPosSeqRef.current = Number(view.getBigUint64(56, true))
        cursorPosRef.current = {
          x: view.getInt32(64, true),
          y: view.getInt32(68, true),
          hotX: view.getInt32(80, true),
          hotY: view.getInt32(84, true),
        }
        overlayDirtyRef.current = true
        const cw = view.getUint32(72, true)
        const ch = view.getUint32(76, true)
        if (
          flags & SPICE_FLAG_CURSOR_SHAPE &&
          cw > 0 &&
          ch > 0 &&
          cursorLen === cw * ch * 4 &&
          SPICE_HEADER + frameLen + cursorLen <= buf.byteLength
        ) {
          const shape = new Uint8ClampedArray(buf, SPICE_HEADER + frameLen, cursorLen)
          cursorShapeRef.current = {
            data: new ImageData(shape, cw, ch),
            hotX: view.getInt32(80, true),
            hotY: view.getInt32(84, true),
          }
          cursorShapeSeqRef.current = Number(view.getBigUint64(48, true))
        }
      }

      if (flags & SPICE_FLAG_SCREENS) {
        const at = SPICE_HEADER + frameLen + cursorLen
        if (at + 4 <= buf.byteLength) {
          const count = view.getUint32(at, true)
          if (count <= 16 && at + 4 + count * 16 <= buf.byteLength) {
            const next: VncScreenRect[] = []
            for (let i = 0; i < count; i++) {
              const o = at + 4 + i * 16
              next.push({
                x: view.getUint32(o, true),
                y: view.getUint32(o + 4, true),
                width: view.getUint32(o + 8, true),
                height: view.getUint32(o + 12, true),
              })
            }
            const key = JSON.stringify(next)
            if (key !== screensKeyRef.current) {
              screensKeyRef.current = key
              setScreens(next)
              setScreenIndex((idx) => (idx !== null && idx < next.length ? idx : null))
            }
          }
        }
      }

      if (overlayDirtyRef.current) {
        overlayDirtyRef.current = false
        drawCursor()
      }
    }

    /** Paint one VNC frame (whole surface, base64 RGBA) and its cursor shape. */
    const paintVncFrame = (frame: VncFrame) => {
      if (frame.cursor) {
        vncCursorSeqRef.current = frame.cursor.seq
        const { width: cw, height: ch, hotX, hotY, pixelsBase64 } = frame.cursor
        if (cw > 0 && ch > 0) {
          const raw = base64.parse(pixelsBase64)
          if (raw.length === cw * ch * 4) {
            cursorShapeRef.current = {
              data: new ImageData(new Uint8ClampedArray(raw), cw, ch),
              hotX,
              hotY,
            }
            if (!remotePointerRef.current) {
              remotePointerRef.current = true
              setRemotePointer(true)
            }
          }
        } else {
          // 0×0 pseudo-rect: the server hid its cursor.
          cursorShapeRef.current = null
          if (remotePointerRef.current) {
            remotePointerRef.current = false
            setRemotePointer(false)
          }
        }
        overlayDirtyRef.current = true
      }
      if (frame.screens) {
        const key = JSON.stringify(frame.screens)
        if (key !== screensKeyRef.current) {
          screensKeyRef.current = key
          setScreens(frame.screens)
          setScreenIndex((idx) => (idx !== null && idx < frame.screens!.length ? idx : null))
        }
      }
      if (frame.seq === lastSeqRef.current) return
      const raw = base64.parse(frame.pixelsBase64)
      if (frame.width <= 0 || frame.height <= 0) return
      if (raw.length !== frame.width * frame.height * 4) return
      lastSeqRef.current = frame.seq
      ensureSize(frame.frameWidth, frame.frameHeight)
      renderer.paint(
        frame.x,
        frame.y,
        frame.width,
        frame.height,
        frame.frameWidth,
        frame.frameHeight,
        new Uint8ClampedArray(raw),
      )
      focusOnce()
    }

    async function loop() {
      if (stopped) return
      // The pointer is drawn from the local mouse position, so it is repainted
      // before (and independently of) the frame round trip below. Both
      // protocols end up here: SPICE ships the shape with the frame, VNC via
      // the Cursor pseudo-encoding.
      if (overlayDirtyRef.current) {
        overlayDirtyRef.current = false
        drawCursor()
      }
      try {
        if (kind === 'spice') {
          // One round trip per frame carries both the pixels and the pointer.
          const buf = await pollSpiceFrame(
            tabId,
            lastSeqRef.current,
            cursorShapeSeqRef.current,
            cursorPosSeqRef.current,
          )
          if (buf && !stopped) paintSpiceBlob(buf)
        } else {
          const frame = await pollVideo(tabId, lastSeqRef.current, vncCursorSeqRef.current)
          if (frame && !stopped) paintVncFrame(frame)
        }
      } catch {
        // Transport errors surface through the backend's `connection-closed`
        // event (tab status), so there is nothing to report here.
      }
      if (!stopped) rafId = requestAnimationFrame(loop)
    }
    rafId = requestAnimationFrame(loop)
    return () => {
      stopped = true
      cancelAnimationFrame(rafId)
    }
  }, [tabId, kind])

  // --- keyboard handlers ---

  const keyToKeysym = useCallback((e: KeyboardEvent): number => {
    const code = e.code
    // Modifier keys first — they have their own keysym and the RFB server
    // tracks them by receiving KeyEvent(down=1) then KeyEvent(down=0).
    switch (code) {
      case 'ControlLeft':
      case 'ControlRight':
        return 0xffe3 // Control_L
      case 'ShiftLeft':
      case 'ShiftRight':
        return 0xffe1 // Shift_L
      case 'AltLeft':
      case 'AltRight':
        return 0xffe9 // Alt_L
      case 'MetaLeft':
      case 'MetaRight':
        return 0xffeb // Super_L
      case 'Escape':
        return 0xff1b
      case 'Enter':
        return 0xff0d
      case 'Tab':
        return 0xff09
      case 'Backspace':
        return 0xff08
      case 'Delete':
        return 0xffff
      case 'Insert':
        return 0xff63
      case 'Home':
        return 0xff50
      case 'End':
        return 0xff57
      case 'PageUp':
        return 0xff55
      case 'PageDown':
        return 0xff56
      case 'ArrowUp':
        return 0xff52
      case 'ArrowDown':
        return 0xff54
      case 'ArrowLeft':
        return 0xff51
      case 'ArrowRight':
        return 0xff53
      case 'F1':
        return 0xffbe
      case 'F2':
        return 0xffbf
      case 'F3':
        return 0xffc0
      case 'F4':
        return 0xffc1
      case 'F5':
        return 0xffc2
      case 'F6':
        return 0xffc3
      case 'F7':
        return 0xffc4
      case 'F8':
        return 0xffc5
      case 'F9':
        return 0xffc6
      case 'F10':
        return 0xffc7
      case 'F11':
        return 0xffc8
      case 'F12':
        return 0xffc9
      case 'NumpadEnter':
        return 0xff0d
      default:
        break
    }
    // Printable characters: `key` already reflects the active layout, shift
    // and caps-lock, so it is the authoritative glyph. Latin-1 maps 1:1 onto
    // RFB keysyms; anything above uses the Unicode keysym range
    // (0x01000000 | codepoint).
    const k = e.key
    if (k.length === 1) {
      const cp = k.codePointAt(0) ?? 0
      if (cp >= 0x20 && cp <= 0x7e) return cp
      if (cp > 0x7e) return 0x01000000 | cp
    }
    // Named keys we didn't map (dead keys, IME composition) — skip.
    return 0
  }, [])

  // Protocol key translation: SPICE uses PC scancodes (physical keys), RFB
  // uses keysyms (glyphs). Both ignore unknown keys.
  const eventToKeyCode = useCallback(
    (e: KeyboardEvent): number => (kind === 'spice' ? codeToScancode(e.code) : keyToKeysym(e)),
    [kind, keyToKeysym],
  )

  // Send one chord through the normal key path, held long enough for the guest
  // to register it (a same-instant press/release burst is dropped by some
  // remote OSes). Only reachable for VNC — the menu is VNC-only.
  const sendSpecialKeys = useCallback(
    (chord: { keysyms?: readonly number[]; codes?: readonly string[] }) => {
      setKeysMenuOpen(false)
      canvasRef.current?.focus()
      if (kind === 'vnc' && chord.keysyms && chord.keysyms.length > 0) {
        const keysyms = chord.keysyms
        for (const ks of keysyms) void vncSendKey(tabId, ks, true)
        window.setTimeout(() => {
          for (const ks of [...keysyms].reverse()) void vncSendKey(tabId, ks, false)
        }, 60)
        return
      }
      if (kind === 'spice' && chord.codes && chord.codes.length > 0) {
        const codes = chord.codes.map(codeToScancode).filter((code) => code !== 0)
        if (codes.length === 0) return
        sendInput(codes.map((code) => ({ kind: 'key' as const, code, down: true })))
        window.setTimeout(() => {
          sendInput(
            [...codes].reverse().map((code) => ({ kind: 'key' as const, code, down: false })),
          )
        }, 60)
      }
    },
    [kind, tabId, sendInput],
  )

  // Host clipboard into a SPICE tab: push the text to the guest. The backend
  // decides the path — VDagent clipboard when the guest has the agent, simulated
  // typing otherwise. Used by both the shortcut and the canvas button.
  const pasteHostClipboard = useCallback(() => {
    if (kind !== 'spice') return
    // Rust reads the clipboard first: `navigator.clipboard.readText()` is
    // permission gated, and WebView2 can deny it without any prompt — the Ctrl+V
    // scancode still reached the guest, so the only visible symptom was that the
    // remote paste found nothing. The WebView API stays as the fallback (other
    // platforms, or a Rust read that fails).
    readClipboardText()
      .catch(() => navigator.clipboard.readText())
      .then((text) => {
        if (!text) {
          console.warn('[spice] paste: the host clipboard holds no text')
          return
        }
        return spicePasteText(tabId, text).then((sent) => {
          if (!sent) console.warn('[spice] paste: this tab has no live SPICE session')
        })
      })
      .catch((err) => console.warn('[spice] paste: cannot read the host clipboard', err))
  }, [kind, tabId])

  useEffect(() => {
    if (viewOnly) return
    const cv = canvasRef.current
    if (!cv) return

    const send = (code: number, down: boolean) => {
      if (kind === 'spice') sendInput([{ kind: 'key', code, down }])
      else vncSendKey(tabId, code, down)
    }
    // Which modifier keys the user currently holds, tracked by ourselves because
    // a keyup event still reports the released key in `ctrlKey`/`shiftKey`.
    const heldModifiers = new Set<string>()
    const isModifierCode = (code: string) =>
      code === 'ControlLeft' ||
      code === 'ControlRight' ||
      code === 'ShiftLeft' ||
      code === 'ShiftRight' ||
      code === 'AltLeft' ||
      code === 'AltRight' ||
      code === 'MetaLeft' ||
      code === 'MetaRight'
    // Set while the V of the host-paste shortcut was swallowed, so its keyup is
    // too: the guest never saw the down.
    let swallowVUp = false
    // Set while a host paste is waiting for every modifier to be released.
    let pendingPaste = false
    const down = (e: KeyboardEvent) => {
      if (e.repeat) return // OS auto-repeat — let the remote handle its own
      if (isModifierCode(e.code)) heldModifiers.add(e.code)
      // Ctrl/Cmd+Shift+V is the host paste. Plain Ctrl+V stays the guest's own
      // paste — swallowing it broke copy/paste *inside* the VM, which is the
      // guest's clipboard, not ours. With a VDagent installed the guest's own
      // Ctrl+V already pastes the host clipboard (the session keeps it synced),
      // so nothing is lost there either.
      if (
        kind === 'spice' &&
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        !e.altKey &&
        e.code === 'KeyV'
      ) {
        e.preventDefault()
        swallowVUp = true
        // The text is typed, so it must not start while a modifier is held —
        // that is what turned "ls -al" into "-al" and then "s -al". Wait for the
        // real keyups instead of synthesising releases.
        pendingPaste = true
        return
      }
      const sym = eventToKeyCode(e)
      if (sym === 0) return
      e.preventDefault()
      send(sym, true)
    }
    const up = (e: KeyboardEvent) => {
      if (e.repeat) return
      if (isModifierCode(e.code)) heldModifiers.delete(e.code)
      if (swallowVUp && e.code === 'KeyV') {
        swallowVUp = false
        e.preventDefault()
        return
      }
      const sym = eventToKeyCode(e)
      if (sym !== 0) {
        e.preventDefault()
        send(sym, false)
      }
      if (pendingPaste && heldModifiers.size === 0) {
        pendingPaste = false
        // Every keyup above is already queued for the guest, so the text that
        // follows arrives with no modifier held.
        pasteHostClipboard()
      }
    }
    cv.addEventListener('keydown', down)
    cv.addEventListener('keyup', up)
    return () => {
      cv.removeEventListener('keydown', down)
      cv.removeEventListener('keyup', up)
    }
  }, [tabId, kind, eventToKeyCode, sendInput, pasteHostClipboard, viewOnly])

  // --- screenshot ---

  useEffect(() => {
    if (!notice) return
    const id = window.setTimeout(() => setNotice(null), 3000)
    return () => window.clearTimeout(id)
  }, [notice])

  /**
   * Copy the framebuffer into a PNG and let the user pick where to save it.
   * The canvas keeps the full remote desktop even when the stage is cropped to
   * one screen, so the screenshot is the whole console.
   */
  const takeScreenshot = useCallback(async () => {
    const cv = canvasRef.current
    if (!cv || !cv.width || !cv.height) return
    const off = document.createElement('canvas')
    off.width = cv.width
    off.height = cv.height
    const ctx = off.getContext('2d')
    if (!ctx) return
    // Blank areas are transparent in the GL drawing buffer; a screenshot
    // should show a console, not an alpha channel.
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, off.width, off.height)
    ctx.drawImage(cv, 0, 0)
    const target = await saveDialog({
      title: t('consoleScreenshot'),
      defaultPath: `console-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.png`,
      filters: [{ name: 'PNG', extensions: ['png'] }],
    })
    if (!target) return
    const body = off.toDataURL('image/png').split(',')[1] ?? ''
    try {
      await saveConsoleScreenshot(target as string, body)
      setNotice(t('consoleScreenshotSaved'))
    } catch (e) {
      setNotice(String(e))
    }
  }, [t])

  // --- pointer handlers ---

  const canvasCoords = useCallback(
    (clientX: number, clientY: number) => {
      const cv = canvasRef.current
      if (!cv) return { x: 0, y: 0 }
      const rect = cv.getBoundingClientRect()
      const { w: vw, h: vh } = frameMeta ?? { w: cv.width, h: cv.height }
      if (!vw || !vh || !rect.width || !rect.height) return { x: 0, y: 0 }
      // The element has already been fitted to the framebuffer's aspect ratio,
      // so every point inside its border box belongs to the remote display.
      const x = Math.max(0, Math.min(vw - 1, Math.round(((clientX - rect.left) * vw) / rect.width)))
      const y = Math.max(0, Math.min(vh - 1, Math.round(((clientY - rect.top) * vh) / rect.height)))
      return { x, y }
    },
    [frameMeta],
  )

  const buttonMask = useCallback((buttons: number) => {
    let mask = 0
    if (buttons & 1) mask |= 1 // left
    if (buttons & 2) mask |= 2 // middle
    if (buttons & 4) mask |= 4 // right
    return mask
  }, [])

  useEffect(() => {
    if (viewOnly) return
    const cv = canvasRef.current
    if (!cv) return
    // VNC sends a button-mask bitfield with every pointer packet; SPICE sends
    // absolute positions plus separate press/release events (buttons 0..4,
    // where 3/4 are the wheel). SPICE motion goes through the per-frame input
    // batch, so hundreds of mousemove events still cost one IPC per frame.
    const move = (e: MouseEvent) => {
      if (panMode || overlayDragRef.current) return
      const { x, y } = canvasCoords(e.clientX, e.clientY)
      // The guest pointer is drawn here, not at the position the guest reports
      // back: that round trip is what made it look stuck.
      localPosRef.current = { x, y }
      overlayDirtyRef.current = true
      if (kind === 'spice') sendInput([{ kind: 'move', x, y }])
      else vncSendPointer(tabId, x, y, buttonMask(e.buttons))
    }
    const pressedButtons = new Set<number>()
    const down = (e: MouseEvent) => {
      if (panMode) return
      e.preventDefault() // prevent text selection while clicking on canvas
      pressedButtons.add(e.button)
      // preventDefault also suppresses the browser's focus-on-click, so grab
      // keyboard focus ourselves — otherwise keydown never fires and the
      // remote never sees a keystroke.
      cv.focus()
      const { x, y } = canvasCoords(e.clientX, e.clientY)
      if (kind === 'spice') {
        // Position and press travel together, in this order: the guest applies
        // the click at the position it was told about.
        sendInput([
          { kind: 'move', x, y },
          { kind: 'button', button: Math.min(e.button, 2), down: true },
        ])
      } else {
        vncSendPointer(tabId, x, y, buttonMask(e.buttons) | (1 << e.button))
      }
    }
    const up = (e: MouseEvent) => {
      if (panMode) return
      // Listen at window level so dragging from the picture into an application
      // side bar still releases the guest button. Ignore unrelated app clicks.
      if (!pressedButtons.delete(e.button)) return
      e.preventDefault()
      const { x, y } = canvasCoords(e.clientX, e.clientY)
      if (kind === 'spice') {
        sendInput([
          { kind: 'move', x, y },
          { kind: 'button', button: Math.min(e.button, 2), down: false },
        ])
      } else {
        vncSendPointer(tabId, x, y, buttonMask(e.buttons)) // released bit gone
      }
    }
    const wheel = (e: WheelEvent) => {
      // Pan mode leaves the wheel to the scroller.
      if (panMode) return
      e.preventDefault()
      const { x, y } = canvasCoords(e.clientX, e.clientY)
      if (kind === 'spice') {
        const button = e.deltaY < 0 ? 3 : 4
        sendInput([
          { kind: 'move', x, y },
          { kind: 'button', button, down: true },
          { kind: 'button', button, down: false },
        ])
      } else if (e.deltaY < 0) {
        vncSendPointer(tabId, x, y, 8)
        vncSendPointer(tabId, x, y, 0) // wheel up
      } else if (e.deltaY > 0) {
        vncSendPointer(tabId, x, y, 16)
        vncSendPointer(tabId, x, y, 0) // wheel down
      }
    }
    const leave = () => {
      // Outside the canvas there is no local position; fall back to the one the
      // guest last reported instead of leaving the arrow where it was.
      localPosRef.current = null
      overlayDirtyRef.current = true
    }
    cv.addEventListener('mousemove', move)
    cv.addEventListener('mouseleave', leave)
    cv.addEventListener('mousedown', down)
    window.addEventListener('mouseup', up)
    cv.addEventListener('wheel', wheel, { passive: false })
    // Prevent context menu on right-click — that's the remote right-click.
    const preventContextMenu = (e: Event) => e.preventDefault()
    cv.addEventListener('contextmenu', preventContextMenu)
    return () => {
      cv.removeEventListener('mousemove', move)
      cv.removeEventListener('mouseleave', leave)
      cv.removeEventListener('mousedown', down)
      window.removeEventListener('mouseup', up)
      cv.removeEventListener('wheel', wheel)
      cv.removeEventListener('contextmenu', preventContextMenu)
    }
  }, [tabId, kind, canvasCoords, buttonMask, sendInput, viewOnly, panMode])

  // --- hand tool ---

  // While pan mode is on, a left-drag on the picture pans the scroller. The
  // move/up listeners stay on `window` so the stroke keeps panning after the
  // pointer leaves the canvas.
  useEffect(() => {
    const cv = canvasRef.current
    const scroller = scrollerRef.current
    if (!panMode || !overflows || !cv || !scroller) return
    let startX = 0
    let startY = 0
    let startLeft = 0
    let startTop = 0
    let dragging = false
    const down = (e: MouseEvent) => {
      if (e.button !== 0) return
      e.preventDefault()
      // preventDefault also suppresses focus-on-click; the guest keyboard
      // still needs the canvas focused.
      cv.focus()
      dragging = true
      startX = e.clientX
      startY = e.clientY
      startLeft = scroller.scrollLeft
      startTop = scroller.scrollTop
      setPanning(true)
    }
    const move = (e: MouseEvent) => {
      if (!dragging) return
      scroller.scrollLeft = startLeft - (e.clientX - startX)
      scroller.scrollTop = startTop - (e.clientY - startY)
    }
    const up = () => {
      if (!dragging) return
      dragging = false
      setPanning(false)
    }
    cv.addEventListener('mousedown', down)
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    return () => {
      cv.removeEventListener('mousedown', down)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      setPanning(false)
    }
  }, [panMode, overflows])

  // Expanding the float toolbar makes it wider; pull the anchored box back
  // inside the canvas so neither edge (nor the grip) can hang off it.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const container = containerRef.current
      const el = floatToolsRef.current
      if (!container || !el) return
      const maxTop = Math.max(4, container.clientHeight - el.offsetHeight - 4)
      const maxLeft = Math.max(4, container.clientWidth - el.offsetWidth - 4)
      setFloatToolsPos((pos) => {
        if (!pos) return pos
        const top = Math.min(pos.top, maxTop)
        if ('right' in pos) {
          const right = Math.min(Math.max(4, container.clientWidth - 4 - el.offsetWidth), pos.right)
          return top === pos.top && right === pos.right ? pos : { top, right }
        }
        const left = Math.min(maxLeft, Math.max(4, pos.left))
        return top === pos.top && left === pos.left ? pos : { top, left }
      })
    })
    return () => cancelAnimationFrame(id)
  }, [floatToolsCollapsed])

  const zoomButtonStyle: CSSProperties = {
    background: 'transparent',
    border: 'none',
    color: '#ddd',
    cursor: 'pointer',
    fontSize: 11,
    lineHeight: '16px',
    padding: '0 4px',
  }

  // Actions for the remote console. In the pane header they take the same chip
  // style as the nearby Terminal / float / close controls; in a floated window
  // (no header) they fall back to the canvas overlay look.
  const headerMounted = toolbarHost !== null
  const toolClass = (base: string) => (headerMounted ? `${base} term-pane-file-tab` : base)
  const toolStyle: CSSProperties | undefined = headerMounted
    ? undefined
    : {
        padding: '3px 10px',
        fontSize: 12,
        lineHeight: 1.6,
        color: '#ddd',
        background: 'rgba(32,32,32,0.78)',
        border: '1px solid rgba(255,255,255,0.18)',
        borderRadius: 4,
        cursor: 'pointer',
      }

  // The float toolbar's grip: dragging moves the pill (and its children), a
  // press that never crosses the drag threshold toggles it collapsed. Kept on
  // window listeners so a fast stroke may leave the button.
  const startFloatToolsDrag = (e: ReactMouseEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return
    const box = floatToolsRef.current
    const container = containerRef.current
    if (!box || !container) return
    e.preventDefault()
    e.stopPropagation()
    const boxRect = box.getBoundingClientRect()
    const containerRect = container.getBoundingClientRect()
    const grip = e.currentTarget.getBoundingClientRect()
    const gripRect = { left: grip.left, right: grip.right, top: grip.top }
    // A null position is the default top-right corner, i.e. right-anchored.
    const anchoredRight = floatToolsPos === null || 'right' in floatToolsPos
    const originTop = boxRect.top - containerRect.top
    const originLeft = boxRect.left - containerRect.left
    const drag = { startX: e.clientX, startY: e.clientY, moved: false }
    overlayDragRef.current = true
    setFloatToolsDragging(true)
    setFloatToolsPos(
      anchoredRight
        ? { top: originTop, right: containerRect.right - boxRect.right }
        : { top: originTop, left: originLeft },
    )
    const move = (ev: globalThis.MouseEvent) => {
      const dx = ev.clientX - drag.startX
      const dy = ev.clientY - drag.startY
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true
      if (!drag.moved) return
      const maxLeft = Math.max(4, container.clientWidth - box.offsetWidth - 4)
      const left = Math.min(maxLeft, Math.max(4, originLeft + dx))
      const maxTop = Math.max(4, container.clientHeight - box.offsetHeight - 4)
      const top = Math.min(maxTop, Math.max(4, originTop + dy))
      setFloatToolsPos(
        anchoredRight
          ? { top, right: container.clientWidth - left - box.offsetWidth }
          : { top, left },
      )
    }
    const up = () => {
      overlayDragRef.current = false
      setFloatToolsDragging(false)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      if (drag.moved) return
      // Toggle with the grip pinned where it was clicked: the tools open on
      // the side with more room, so an edge grip never drags them off-screen.
      const center = (gripRect.left + gripRect.right) / 2 - containerRect.left
      const gripRight = center > containerRect.width / 2
      const top = gripRect.top - containerRect.top
      setFloatToolsPos(
        gripRight
          ? { top, right: containerRect.right - gripRect.right }
          : { top, left: gripRect.left - containerRect.left },
      )
      setFloatToolsCollapsed((collapsed) => !collapsed)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  // Grip on the right whenever the toolbar is docked to the right edge, so the
  // tools open to its left and the grip itself stays put.
  const floatGripRight = floatToolsPos === null || 'right' in floatToolsPos
  const floatToolsGrip = (
    <button
      type="button"
      className="vnc-float-tools-toggle"
      title={t('consoleToolsHint')}
      aria-expanded={!floatToolsCollapsed}
      onMouseDown={startFloatToolsDrag}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          setFloatToolsCollapsed((collapsed) => !collapsed)
        }
      }}
      style={{
        ...(toolStyle ?? {}),
        cursor: floatToolsDragging ? 'grabbing' : 'grab',
      }}
    >
      ⋯
    </button>
  )

  const consoleToolbar = (
    <>
      <button
        type="button"
        className={toolClass('vnc-shot-btn')}
        title={t('consoleScreenshot')}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation()
          void takeScreenshot()
        }}
        style={toolStyle}
      >
        {t('consoleScreenshotShort')}
      </button>
      {kind === 'spice' && (
        <button
          type="button"
          className={toolClass('vnc-usb-btn')}
          title={t('spiceUsbHint')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            setUsbOpen((open) => !open)
            setKeysMenuOpen(false)
          }}
          style={toolStyle}
        >
          {t('spiceUsb')}
        </button>
      )}
      {!viewOnly && (
        <button
          type="button"
          className={toolClass('vnc-keys-btn')}
          title={t('vncKeysHint')}
          // Keep the keyboard on the canvas: the click is a side trip.
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            setKeysMenuOpen((open) => !open)
            setUsbOpen(false)
          }}
          style={toolStyle}
        >
          ⌨ {t('vncSendKeys')}
        </button>
      )}
      {kind === 'spice' && !viewOnly && frameMeta && clipboardAgent === false && (
        // No guest agent: its own Ctrl+V can only reach the guest's clipboard,
        // so the host clipboard gets an explicit button.
        <button
          type="button"
          className={toolClass('vnc-paste-host')}
          title={t('spicePasteHostHint')}
          // Keep the keyboard on the canvas: without this the click blurs it
          // and the next keystroke goes nowhere.
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            canvasRef.current?.focus()
            pasteHostClipboard()
          }}
          style={toolStyle}
        >
          {t('paste')}
        </button>
      )}
      {layoutFrame && (
        // Zoom: fit ↔ explicit factor, with the percentage doubling as the
        // "actual size" button. In the pane header these are ordinary chips;
        // the float window keeps the compact pill look on its overlay.
        <span
          className={`vnc-zoom-group${headerMounted ? ' in-header' : ''}`}
          style={headerMounted ? undefined : { fontSize: 11, lineHeight: '16px', color: '#ddd' }}
        >
          {overflows && (
            // Hand tool: only exists while a scrollbar does. Turning it on
            // keeps the pointer local (drag pans) instead of clicking in the
            // guest.
            <button
              type="button"
              className={`${toolClass('vnc-pan-toggle')}${panMode ? ' is-on' : ''}`}
              title={t('vncPanTool')}
              aria-pressed={panMode}
              style={
                headerMounted
                  ? undefined
                  : { ...zoomButtonStyle, color: panMode ? 'var(--accent)' : '#ddd' }
              }
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation()
                setPanMode((on) => !on)
              }}
            >
              ✋
            </button>
          )}
          <button
            type="button"
            className={toolClass('vnc-zoom-fit')}
            title={t('vncZoomFit')}
            style={headerMounted ? undefined : zoomButtonStyle}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation()
              setZoomMode('fit')
            }}
          >
            ⤢
          </button>
          <button
            type="button"
            className={toolClass('vnc-zoom-out')}
            title={t('vncZoomOut')}
            style={headerMounted ? undefined : zoomButtonStyle}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation()
              setZoom(clampZoom((effectiveScale ?? 1) / 1.25))
              setZoomMode('custom')
            }}
          >
            −
          </button>
          <button
            type="button"
            className={toolClass('vnc-zoom-actual')}
            title={t('vncZoomActual')}
            style={
              headerMounted
                ? { minWidth: 28, textAlign: 'center' }
                : { ...zoomButtonStyle, minWidth: 40, textAlign: 'center' }
            }
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation()
              setZoom(1)
              setZoomMode('custom')
            }}
          >
            {effectiveScale ? Math.round(effectiveScale * 100) : 0}%
          </button>
          <button
            type="button"
            className={toolClass('vnc-zoom-in')}
            title={t('vncZoomIn')}
            style={headerMounted ? undefined : zoomButtonStyle}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation()
              setZoom(clampZoom((effectiveScale ?? 1) * 1.25))
              setZoomMode('custom')
            }}
          >
            +
          </button>
        </span>
      )}
    </>
  )

  return (
    <div
      ref={containerRef}
      className="vnc-container"
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        background: '#111',
        overflow: 'hidden',
      }}
    >
      {/* Scroller → stage → canvases. The stage is the framed CSS box; the
          cursor overlay sits inside it so it follows a zoomed, scrollable
          picture. Overlay controls live on the outer container so they stay
          pinned to the pane corner. */}
      <div
        ref={scrollerRef}
        className="vnc-scroller"
        style={{
          position: 'absolute',
          inset: 0,
          overflow: overflows ? 'auto' : 'hidden',
          display: 'flex',
          alignItems: overflows ? 'flex-start' : 'center',
          justifyContent: overflows ? 'flex-start' : 'center',
        }}
      >
        <div
          style={{
            position: 'relative',
            flex: 'none',
            width: stageSize.width,
            height: stageSize.height,
            overflow: 'hidden',
          }}
        >
          <canvas
            ref={canvasRef}
            className="vnc-canvas"
            tabIndex={viewOnly ? -1 : 0}
            style={{
              display: 'block',
              position: canvasBox ? 'absolute' : 'static',
              left: canvasBox?.left,
              top: canvasBox?.top,
              width: canvasBox?.width ?? '100%',
              height: canvasBox?.height ?? '100%',
              imageRendering: 'pixelated',
              outline: 'none',
              cursor: panMode
                ? panning
                  ? 'grabbing'
                  : 'grab'
                : remotePointer
                  ? 'none'
                  : 'default',
            }}
          />
          {/* The pointer layer covers exactly the main canvas's CSS box; the
              surrounding letterbox bars remain ordinary application space.
              Drawn for both protocols — SPICE ships the shape on its cursor
              channel, VNC via the Cursor pseudo-encoding. */}
          <canvas
            ref={cursorCanvasRef}
            className="vnc-cursor"
            style={{
              position: 'absolute',
              left: canvasBox?.left ?? 0,
              top: canvasBox?.top ?? 0,
              width: canvasBox?.width ?? '100%',
              height: canvasBox?.height ?? '100%',
              imageRendering: 'pixelated',
              pointerEvents: 'none',
              // The hand tool replaces the remote pointer as the affordance.
              opacity: panMode ? 0 : 1,
            }}
          />
        </div>
      </div>
      {kind === 'spice' && noEcho && (
        // The backend measured "key sent, nothing painted for 2 s". Saying it
        // turns an indistinguishable pair ("keys ignored" / "picture frozen")
        // into one visible fact.
        <div
          className="vnc-no-echo"
          style={{
            position: 'absolute',
            top: 8,
            left: 8,
            padding: '3px 10px',
            fontSize: 12,
            lineHeight: 1.6,
            color: '#ffd7d7',
            background: 'rgba(120,24,24,0.85)',
            border: '1px solid rgba(255,120,120,0.5)',
            borderRadius: 4,
            pointerEvents: 'none',
          }}
        >
          {t('spiceNoEcho')}
        </div>
      )}
      {screens.length > 1 && (
        // Focused head: the stage crops the canvas to it. VNC also asks the
        // backend to repaint only that region; a SPICE surface already holds
        // the whole desktop, so the crop is purely client-side there.
        <select
          value={screenIndex === null ? '' : String(screenIndex)}
          onChange={(e) => {
            const idx = e.target.value === '' ? null : Number(e.target.value)
            setScreenIndex(idx)
            if (kind === 'vnc') void vncSelectScreen(tabId, idx)
          }}
          title={t('vncScreensHint')}
          style={{
            position: 'absolute',
            left: 8,
            top: 8,
            zIndex: 1,
            padding: '2px 6px',
            fontSize: 12,
            color: '#ddd',
            background: 'rgba(32,32,32,0.78)',
            border: '1px solid rgba(255,255,255,0.18)',
            borderRadius: 4,
          }}
        >
          <option value="">{t('vncAllScreens')}</option>
          {screens.map((s, i) => (
            <option key={i} value={i}>
              {t('vncScreenN', { n: i + 1, w: s.width, h: s.height })}
            </option>
          ))}
        </select>
      )}
      {viewOnly && (
        <div
          style={{
            position: 'absolute',
            left: 8,
            bottom: 48,
            zIndex: 1,
            padding: '2px 8px',
            fontSize: 11,
            color: '#ddd',
            background: 'rgba(32,32,32,0.78)',
            border: '1px solid rgba(255,255,255,0.18)',
            borderRadius: 4,
            pointerEvents: 'none',
          }}
        >
          {t('vncViewOnlyBadge')}
        </div>
      )}
      {notice && (
        <div
          style={{
            position: 'absolute',
            left: 8,
            bottom: 76,
            zIndex: 1,
            padding: '2px 8px',
            fontSize: 11,
            color: '#ddd',
            background: 'rgba(32,32,32,0.78)',
            border: '1px solid rgba(255,255,255,0.18)',
            borderRadius: 4,
            pointerEvents: 'none',
          }}
        >
          {notice}
        </div>
      )}
      {(kind === 'vnc' || kind === 'spice') && (
        <>
          {!viewOnly && keysMenuOpen && (
            // Click-away shield: closes the menu without letting the click
            // reach the canvas (which would send a remote mouse-down).
            <div
              style={{ position: 'absolute', inset: 0, zIndex: 2 }}
              onMouseDown={(e) => {
                e.preventDefault()
                setKeysMenuOpen(false)
              }}
            />
          )}
          {toolbarHost ? (
            createPortal(consoleToolbar, toolbarHost)
          ) : (
            // Floated windows have no pane header: the toolbar becomes a
            // draggable pill whose grip collapses it. The tools open on the
            // inside of the docked edge, so the grip stays where it was left.
            <div
              ref={floatToolsRef}
              className={`vnc-float-tools${floatToolsDragging ? ' is-dragging' : ''}`}
              style={{
                position: 'absolute',
                zIndex: 3,
                ...(floatToolsPos
                  ? {
                      top: floatToolsPos.top,
                      ...('right' in floatToolsPos
                        ? { right: floatToolsPos.right }
                        : { left: floatToolsPos.left }),
                    }
                  : { top: 8, right: 8 }),
              }}
            >
              {floatGripRight && !floatToolsCollapsed && (
                <div className="vnc-float-tools-items">{consoleToolbar}</div>
              )}
              {floatToolsGrip}
              {!floatGripRight && !floatToolsCollapsed && (
                <div className="vnc-float-tools-items">{consoleToolbar}</div>
              )}
            </div>
          )}
          {usbOpen && kind === 'spice' && (
            <SpiceUsbPanel
              tabId={tabId}
              onClose={() => setUsbOpen(false)}
              // In the pane header the button sits above the canvas, so the
              // panel hangs right below it; a float window's overlay toolbar
              // is inside the canvas and must be cleared.
              offsetTop={headerMounted ? 4 : 44}
            />
          )}
          {!viewOnly && keysMenuOpen && (
            <div
              style={{
                position: 'absolute',
                // Header-mounted buttons live above the canvas, so the menu
                // hangs just below the title bar; the float toolbar is inside
                // the canvas and needs clearing.
                top: headerMounted ? 4 : 40,
                right: 8,
                zIndex: 3,
                display: 'flex',
                flexDirection: 'column',
                minWidth: 150,
                padding: 4,
                background: 'rgba(24,24,24,0.95)',
                border: '1px solid rgba(255,255,255,0.18)',
                borderRadius: 6,
                boxShadow: '0 6px 18px rgba(0,0,0,0.45)',
              }}
            >
              {(kind === 'vnc' ? VNC_SPECIAL_KEYS : SPICE_SPECIAL_KEYS).map((item) => {
                const chord = 'keysyms' in item ? { keysyms: item.keysyms } : { codes: item.codes }
                return (
                  <button
                    key={item.labelKey}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation()
                      sendSpecialKeys(chord)
                    }}
                    style={{
                      textAlign: 'left',
                      padding: '5px 10px',
                      fontSize: 12,
                      color: '#ddd',
                      background: 'transparent',
                      border: 'none',
                      borderRadius: 4,
                      cursor: 'pointer',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(255,255,255,0.1)'
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent'
                    }}
                  >
                    {t(item.labelKey)}
                  </button>
                )
              })}
            </div>
          )}
        </>
      )}
      {kind === 'spice' && noEcho && diagLines.length > 0 && (
        // The last diagnostics under the badge: they say which image/opcode was
        // skipped, which is the reason a "frozen" console is not updating.
        <pre
          style={{
            position: 'absolute',
            top: 38,
            left: 8,
            maxWidth: '72%',
            margin: 0,
            color: '#e6bcbc',
            fontSize: 11,
            lineHeight: 1.5,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            pointerEvents: 'none',
          }}
        >
          {diagLines.join('\n')}
        </pre>
      )}
      {!frameMeta && !failed && (
        <>
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#aaa',
              fontSize: 14,
              // Informational only: clicks must reach the canvas underneath so
              // the pane can take keyboard focus even before the first frame.
              pointerEvents: 'none',
            }}
          >
            … connecting …
          </div>
          {kind === 'spice' && diagLines.length > 0 && (
            <pre
              style={{
                position: 'absolute',
                left: 12,
                right: 12,
                bottom: 12,
                margin: 0,
                maxHeight: 180,
                overflow: 'hidden',
                color: '#8b8b8b',
                fontSize: 11,
                lineHeight: 1.5,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
                pointerEvents: 'none',
              }}
            >
              {diagLines.join('\n')}
            </pre>
          )}
        </>
      )}
    </div>
  )
}
