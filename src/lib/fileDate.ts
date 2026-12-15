/** Formats the `modified` field returned by the file backends. Sources differ:
 *  SFTP / local / Docker use Unix seconds, FTP MLSD sends `YYYY-MM-DD HH:MM:SS`
 *  (UTC per RFC 3659), and some fallbacks emit `YYYYMMDDHHMMSS` or empty. */
export function parseFileModified(raw: string): number | null {
  const s = raw.trim()
  if (!s) return null
  if (/^\d+$/.test(s)) {
    if (s.length === 14) {
      return utcSeconds(
        s.slice(0, 4),
        s.slice(4, 6),
        s.slice(6, 8),
        s.slice(8, 10),
        s.slice(10, 12),
        s.slice(12, 14),
      )
    }
    const secs = Number(s)
    if (!Number.isFinite(secs) || secs <= 0) return null
    return secs * 1000
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/)
  return m ? utcSeconds(m[1], m[2], m[3], m[4], m[5], m[6]) : null
}

function utcSeconds(
  y: string,
  mo: string,
  d: string,
  h: string,
  mi: string,
  s: string,
): number | null {
  const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** Compact column text: same year `MM-DD HH:mm`, older years `YYYY-MM-DD`. */
export function formatFileDate(ms: number | null): string {
  if (ms == null) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  if (d.getFullYear() === new Date().getFullYear()) {
    return `${md} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  return `${d.getFullYear()}-${md}`
}

/** Full timestamp for the row's hover tooltip. */
export function formatFileDateFull(ms: number | null): string {
  if (ms == null) return ''
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** Parses a backend `mode` into permission bits (`0..0o7777`, preserving
 *  setuid/setgid/sticky). Returns null when the mode cannot be understood. */
export function parseFilePermissionBits(raw: string): number | null {
  const s = raw.trim()
  if (!s) return null
  if (/^[0-7]{3,6}$/.test(s)) return parseInt(s, 8) & 0o7777
  const symbolic = s.replace(/^[dlcbps-]/, '')
  if (!/^[rwxStTs-]{9}$/.test(symbolic)) return null
  const group = (triple: string, shift: number) => {
    let bits = 0
    if (triple[0] === 'r') bits |= 0o4
    if (triple[1] === 'w') bits |= 0o2
    if (triple[2] === 'x' || triple[2] === 's' || triple[2] === 't') bits |= 0o1
    return bits << shift
  }
  let bits =
    group(symbolic.slice(0, 3), 6) | group(symbolic.slice(3, 6), 3) | group(symbolic.slice(6, 9), 0)
  if (symbolic[2] === 's' || symbolic[2] === 'S') bits |= 0o4000
  if (symbolic[5] === 's' || symbolic[5] === 'S') bits |= 0o2000
  if (symbolic[8] === 't' || symbolic[8] === 'T') bits |= 0o1000
  return bits
}

/** Normalizes a backend `mode` into the 10-char `drwxr-xr-x` form. Accepts the
 *  symbolic strings from local/Docker listings and the octal `st_mode` from
 *  SFTP (`"100644"`, `"40755"`). Returns null when no usable mode is present. */
export function formatFilePermissions(raw: string, isDir = false): string | null {
  const s = raw.trim()
  if (!s) return null
  if (/^[dlcbps-][rwxStTs-]{9}$/.test(s)) return s
  if (/^[rwxStTs-]{9}$/.test(s)) return (isDir ? 'd' : '-') + s
  if (!/^[0-7]{3,6}$/.test(s)) return null
  const mode = parseInt(s, 8)
  if (!Number.isFinite(mode)) return null
  const typeBits = mode & 0o170000
  let type = isDir ? 'd' : '-'
  switch (typeBits) {
    case 0o040000:
      type = 'd'
      break
    case 0o120000:
      type = 'l'
      break
    case 0o020000:
      type = 'c'
      break
    case 0o060000:
      type = 'b'
      break
    case 0o010000:
      type = 'p'
      break
    case 0o140000:
      type = 's'
      break
  }
  const chars = [
    type,
    mode & 0o400 ? 'r' : '-',
    mode & 0o200 ? 'w' : '-',
    mode & 0o100 ? 'x' : '-',
    mode & 0o040 ? 'r' : '-',
    mode & 0o020 ? 'w' : '-',
    mode & 0o010 ? 'x' : '-',
    mode & 0o004 ? 'r' : '-',
    mode & 0o002 ? 'w' : '-',
    mode & 0o001 ? 'x' : '-',
  ]
  if (mode & 0o4000) chars[3] = mode & 0o100 ? 's' : 'S'
  if (mode & 0o2000) chars[6] = mode & 0o010 ? 's' : 'S'
  if (mode & 0o1000) chars[9] = mode & 0o001 ? 't' : 'T'
  return chars.join('')
}
