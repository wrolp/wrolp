/**
 * How a filesystem-listing failure should be presented.
 *
 * `CmdFs` implements container / WSL browsing by running `sh -c` inside the
 * target, so a distroless image fails with a very specific (and very long) OCI
 * error. Retrying that cannot help, and showing the raw daemon text as the whole
 * panel is what the card exists to replace.
 */
export type FsErrorKind = 'noShell' | 'permission' | 'connection' | 'other'

/** Docker: `exec: "sh": executable file not found in $PATH`.
 *  OCI:    `exec: "/bin/sh": stat /bin/sh: no such file or directory`. */
const NO_SHELL_RE =
  /executable file not found|exec:\s*["']?[^\s"']*\/?sh["']?\s*:\s*(?:stat\b[^\n]*)?no such file/i
const PERMISSION_RE = /permission denied|operation not permitted|access denied/i
const CONNECTION_RE =
  /not connected|no active session|session (?:is )?(?:closed|gone|not found)|channel (?:is )?closed|broken pipe|connection (?:reset|refused)|timed? ?out|no such (?:container|pod)|container .{0,40}(?:not running|exited)/i
/** A path that is not there, as opposed to a shell that is not there. */
const MISSING_RE = /no such file or directory|does not exist|not a directory/i

export function classifyFsError(message: string): FsErrorKind {
  if (NO_SHELL_RE.test(message)) return 'noShell'
  if (PERMISSION_RE.test(message)) return 'permission'
  if (CONNECTION_RE.test(message)) return 'connection'
  return 'other'
}

/**
 * Whether waiting could change the outcome. Only "the session behind the panel is
 * not up yet" qualifies — the first-load retry exists for a jump/docker target
 * reached through a session whose handle is still being opened. A missing shell, a
 * denied path or a vanished container stays broken no matter how often it is asked.
 */
export function isTransientFsError(message: string): boolean {
  const kind = classifyFsError(message)
  if (kind === 'noShell' || kind === 'permission') return false
  if (MISSING_RE.test(message)) return false
  return true
}
