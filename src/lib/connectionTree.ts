/**
 * Connection groups as a tree, derived from the plain `ConnectionConfig.group`
 * string. A group path uses `/` as its hierarchy separator ("Prod/Asia/Shanghai");
 * the string itself is untouched in storage, so older builds read a nested path
 * back as one flat group name instead of losing data.
 *
 * Everything here is pure: the sidebar keeps the rendering and drag state, and
 * the backend keeps the persistence, so the rules can be reasoned about (and
 * exercised through the UI tests) without mounting React.
 */
import type { ConnectionConfig } from '../types'

export const GROUP_PATH_SEPARATOR = '/'
export const MAX_GROUP_DEPTH = 6
export const MAX_GROUP_SEGMENT_LENGTH = 48
export const MAX_GROUP_PATH_LENGTH = 200

/** Minimum shape the tree helpers need: an identity and an optional group path. */
export interface GroupedEntry {
  id: string
  group?: string
}

export interface ConnectionTreeNode<T extends GroupedEntry = ConnectionConfig> {
  /** Full path — the collapse key and the value written to `ConnectionConfig.group`. */
  path: string
  /** Last path segment, the label a header shows. */
  name: string
  /** 0 for a top-level group. */
  depth: number
  parentPath: string | null
  children: ConnectionTreeNode<T>[]
  /** Entries attached directly to this node, in list order. */
  connections: T[]
  /** Own entries plus every descendant's, for the header count. */
  totalCount: number
}

export interface ConnectionTree<T extends GroupedEntry = ConnectionConfig> {
  roots: ConnectionTreeNode<T>[]
  /** Entries without a group; rendered as their own block after the tree. */
  ungrouped: T[]
  /** Every node keyed by full path. */
  nodes: Map<string, ConnectionTreeNode<T>>
}

export interface ConnectionTreeBlock<T extends GroupedEntry = ConnectionConfig> {
  node: ConnectionTreeNode<T>
  collapsed: boolean
  /** Empty while collapsed. */
  connections: T[]
}

export interface GroupPathSuggestion {
  path: string
  name: string
  depth: number
}

export interface ConnectionMovePlan {
  orderedIds: string[]
  /** Empty string means "ungrouped". Only present when a group changed. */
  groupUpdates: Record<string, string>
}

/** Apply a move plan to an entry list: group overrides then the planned order. */
export function applyEntryMovePlan<T extends GroupedEntry>(
  entries: readonly T[],
  plan: ConnectionMovePlan,
): T[] {
  const updated = entries.map((entry) => {
    if (!Object.prototype.hasOwnProperty.call(plan.groupUpdates, entry.id)) return entry
    const group = normalizeGroupPath(plan.groupUpdates[entry.id])
    return { ...entry, group }
  })
  const byId = new Map(updated.map((entry) => [entry.id, entry]))
  const ordered: T[] = []
  for (const id of plan.orderedIds) {
    const entry = byId.get(id)
    if (!entry) continue
    ordered.push(entry)
    byId.delete(id)
  }
  return [...ordered, ...updated.filter((entry) => byId.has(entry.id))]
}

export const GROUP_SEGMENT_ESCAPE = '\\'

/**
 * A name typed in a group box may contain anything — including `/` (a subnet
 * group like `192.168.1.0/24`) and `\`. Stored paths are `/`-joined segments,
 * so a literal separator inside a name is written escaped (`\/`, `\\`); the
 * display helpers below undo that for what the user reads.
 */
export function escapeGroupName(name: string): string {
  return name.replace(/\\/g, '\\\\').replace(/\//g, '\\/')
}

/** Canonical segment → the name a user reads (`\/` → `/`, `\\` → `\`). */
export function unescapeGroupName(segment: string): string {
  let out = ''
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (ch === GROUP_SEGMENT_ESCAPE && i + 1 < segment.length) {
      const next = segment[i + 1]
      if (next === GROUP_PATH_SEPARATOR || next === GROUP_SEGMENT_ESCAPE) {
        out += next
        i++
        continue
      }
    }
    out += ch
  }
  return out
}

/** A canonical path as display text ("Prod\/Lab" → "Prod/Lab"). */
export function groupDisplayPath(path: string): string {
  return splitGroupSegments(path).map(unescapeGroupName).join(GROUP_PATH_SEPARATOR)
}

/** Escape-aware split that keeps empty segments (validation needs to see them). */
function splitRawGroupSegments(raw: string): string[] {
  const out: string[] = []
  let cur = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === GROUP_SEGMENT_ESCAPE && i + 1 < raw.length) {
      const next = raw[i + 1]
      if (next === GROUP_PATH_SEPARATOR || next === GROUP_SEGMENT_ESCAPE) {
        cur += ch + next
        i++
        continue
      }
    }
    if (ch === GROUP_PATH_SEPARATOR) {
      out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  out.push(cur)
  return out
}

/** Split on unescaped `/`, trim every segment and drop empty ones. Each
 *  returned segment keeps its canonical (escaped) form. */
export function splitGroupSegments(raw?: string | null): string[] {
  if (!raw) return []
  return splitRawGroupSegments(raw)
    .map((segment) => segment.trim())
    .filter(Boolean)
}

/** Canonical path, or `undefined` when the input means "no group". */
export function normalizeGroupPath(raw?: string | null): string | undefined {
  const segments = splitGroupSegments(raw)
  return segments.length > 0 ? segments.join(GROUP_PATH_SEPARATOR) : undefined
}

/**
 * Form-level validation for a group path. Empty input is valid (no group).
 * Rejects leading/trailing separators, `//`, oversized segments, too many
 * levels and an over-long full path — rendering never trusts this, because
 * historical data may predate the rule. `\/` is a literal slash, not a level.
 */
export function isValidGroupPath(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  const parts = splitRawGroupSegments(trimmed)
  if (parts.some((part) => part.trim().length === 0)) return false
  if (parts.length > MAX_GROUP_DEPTH) return false
  const segments = parts.map((part) => part.trim())
  if (segments.some((segment) => unescapeGroupName(segment).length > MAX_GROUP_SEGMENT_LENGTH))
    return false
  return segments.map(unescapeGroupName).join(GROUP_PATH_SEPARATOR).length <= MAX_GROUP_PATH_LENGTH
}

/** A single level's *name* as typed in the rename / new-group boxes: any text
 *  is allowed (a `/` is part of the name and gets escaped on join), as long as
 *  it is non-empty and bounded. */
export function isValidGroupSegment(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  return trimmed.length <= MAX_GROUP_SEGMENT_LENGTH
}

/** Index of the last unescaped separator of a canonical path, or -1. */
function lastGroupSeparator(path: string): number {
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i] !== GROUP_PATH_SEPARATOR) continue
    let backslashes = 0
    for (let j = i - 1; j >= 0 && path[j] === GROUP_SEGMENT_ESCAPE; j--) backslashes++
    if (backslashes % 2 === 0) return i
  }
  return -1
}

export function groupParentPath(path: string): string | null {
  const idx = lastGroupSeparator(path)
  return idx < 0 ? null : path.slice(0, idx)
}

/** Canonical (still escaped) last segment of a path — the internal form. */
export function groupBaseName(path: string): string {
  const idx = lastGroupSeparator(path)
  return idx < 0 ? path : path.slice(idx + 1)
}

/** Join a parent path and a *name* — any `/` in the name is escaped, so
 *  `joinGroupPath('Prod', '192.168.1.0/24')` is one level, not two. */
export function joinGroupPath(
  parentPath: string | null | undefined,
  name: string,
): string | undefined {
  const parent = normalizeGroupPath(parentPath)
  const seg = escapeGroupName(name.trim())
  if (!seg) return parent
  return parent ? `${parent}${GROUP_PATH_SEPARATOR}${seg}` : seg
}

function emptyNode<T extends GroupedEntry>(
  path: string,
  name: string,
  depth: number,
  parentPath: string | null,
): ConnectionTreeNode<T> {
  return { path, name, depth, parentPath, children: [], connections: [], totalCount: 0 }
}

/**
 * Build the group tree from connections in display order, plus the explicitly
 * declared group paths (`explicitGroups`, ordered).
 *
 * - A declared path exists even with no connections below it (empty group), and
 *   its position in the list decides the sibling order — independent of where
 *   its connections sit in the array.
 * - Ancestors are created on demand, so "Prod/Asia" exists even when only
 *   "Prod/Asia/Shanghai" has connections; undeclared siblings follow the
 *   declared ones, ordered by the first appearance of any path segment below.
 */
export function buildConnectionTree<T extends GroupedEntry>(
  connections: readonly T[],
  explicitGroups: readonly string[] = [],
): ConnectionTree<T> {
  const nodes = new Map<string, ConnectionTreeNode<T>>()
  const roots: ConnectionTreeNode<T>[] = []
  const ungrouped: T[] = []

  /** Create `path` and its missing ancestors, appending in creation order. */
  const ensureChain = (path: string) => {
    // Escape-aware: a `\/` inside a segment is part of its name, not a level.
    const segments = splitGroupSegments(path)
    let parentPath: string | null = null
    let prefix = ''
    for (let i = 0; i < segments.length; i++) {
      prefix = prefix ? `${prefix}${GROUP_PATH_SEPARATOR}${segments[i]}` : segments[i]
      let node = nodes.get(prefix)
      if (!node) {
        // `name` is what a header shows: unescaped ("192.168.1.0/24").
        node = emptyNode(prefix, unescapeGroupName(segments[i]), i, parentPath)
        nodes.set(prefix, node)
        if (parentPath) {
          nodes.get(parentPath)!.children.push(node)
        } else {
          roots.push(node)
        }
      }
      parentPath = prefix
    }
  }

  // Declared groups first, in list order: creation order is what sorts siblings.
  for (const raw of explicitGroups) {
    const path = normalizeGroupPath(raw)
    if (path) ensureChain(path)
  }

  for (const conn of connections) {
    const path = normalizeGroupPath(conn.group)
    if (!path) {
      ungrouped.push(conn)
      continue
    }
    ensureChain(path)
    nodes.get(path)!.connections.push(conn)
  }

  const countSubtree = (node: ConnectionTreeNode<T>): number => {
    let total = node.connections.length
    for (const child of node.children) total += countSubtree(child)
    node.totalCount = total
    return total
  }
  for (const root of roots) countSubtree(root)

  return { roots, ungrouped, nodes }
}

/**
 * Flatten visible group blocks in render order. Collapsed groups keep their own
 * header but drop both their connections and every descendant block; filtering
 * passes `forceExpand` so a match is never hidden behind a collapsed ancestor.
 */
export function flattenConnectionTree<T extends GroupedEntry>(
  tree: ConnectionTree<T>,
  collapsedPaths: readonly string[],
  forceExpand = false,
): ConnectionTreeBlock<T>[] {
  const blocks: ConnectionTreeBlock<T>[] = []
  const collapsed = new Set(collapsedPaths)
  const walk = (node: ConnectionTreeNode<T>) => {
    const isCollapsed = !forceExpand && collapsed.has(node.path)
    blocks.push({
      node,
      collapsed: isCollapsed,
      connections: isCollapsed ? [] : node.connections,
    })
    if (!isCollapsed) for (const child of node.children) walk(child)
  }
  for (const root of tree.roots) walk(root)
  return blocks
}

/** Existing group paths in tree order (declared + imagined), used by the editor's
 *  suggestion list. */
export function collectPathSuggestions<T extends GroupedEntry>(
  connections: readonly T[],
  explicitGroups: readonly string[] = [],
): GroupPathSuggestion[] {
  const tree = buildConnectionTree(connections, explicitGroups)
  const out: GroupPathSuggestion[] = []
  const walk = (node: ConnectionTreeNode<T>) => {
    out.push({ path: node.path, name: node.name, depth: node.depth })
    for (const child of node.children) walk(child)
  }
  for (const root of tree.roots) walk(root)
  return out
}

/** Existing group paths (including implied ancestors), tree-ordered. */
export function collectGroupPaths<T extends GroupedEntry>(
  connections: readonly T[],
  explicitGroups: readonly string[] = [],
): string[] {
  return collectPathSuggestions(connections, explicitGroups).map((s) => s.path)
}

/**
 * Plan persistence for dragging a connection:
 *  - onto a connection row → insert before/after it, and adopt its group;
 *  - onto a group header → append to that group (undefined = ungrouped).
 */
export function planConnectionMove<T extends GroupedEntry>(
  connections: readonly T[],
  dragId: string,
  target:
    | { kind: 'connection'; connId: string; position: 'before' | 'after' }
    | { kind: 'group'; groupPath: string | undefined },
): ConnectionMovePlan | null {
  const dragConn = connections.find((c) => c.id === dragId)
  if (!dragConn) return null

  let targetGroup: string | undefined
  if (target.kind === 'connection') {
    if (target.connId === dragId) return null
    const targetConn = connections.find((c) => c.id === target.connId)
    if (!targetConn) return null
    targetGroup = normalizeGroupPath(targetConn.group)
  } else {
    targetGroup = normalizeGroupPath(target.groupPath)
  }

  const remaining = connections.filter((c) => c.id !== dragId)
  let insertIdx: number
  if (target.kind === 'connection') {
    const idx = remaining.findIndex((c) => c.id === target.connId)
    if (idx < 0) return null
    insertIdx = target.position === 'after' ? idx + 1 : idx
  } else {
    // After the last connection of the target group or any of its descendants:
    // the new direct member lands at the end of that group, not inside a child.
    const targetPrefix = targetGroup ? `${targetGroup}${GROUP_PATH_SEPARATOR}` : null
    let lastIdx = -1
    remaining.forEach((c, i) => {
      const group = normalizeGroupPath(c.group)
      const matches =
        targetGroup === undefined
          ? group === undefined
          : group === targetGroup || group!.startsWith(targetPrefix!)
      if (matches) lastIdx = i
    })
    insertIdx = lastIdx >= 0 ? lastIdx + 1 : remaining.length
  }

  remaining.splice(insertIdx, 0, dragConn)
  const groupUpdates: Record<string, string> = {}
  if (normalizeGroupPath(dragConn.group) !== targetGroup) {
    groupUpdates[dragId] = targetGroup ?? ''
  }
  return { orderedIds: remaining.map((c) => c.id), groupUpdates }
}

/** What a group drop asks the backend to do. */
export interface GroupDropPlan {
  /** Cross-parent drop only: the subtree's path prefix rewrite (`rename_group`). */
  move: { from: string; to: string } | null
  /** The complete group path order after the drop (`reorder_groups` payload). */
  orderedPaths: string[]
}

/**
 * Plan a whole-group drag over the group tree. Unlike connections, the group
 * order is its own list — a drop never reorders connections:
 *  - same-parent drop reorders siblings;
 *  - cross-parent drop renames the subtree to the target's parent (so every
 *    descendant prefix moves with it) and places it beside the target;
 *  - dropping onto itself or any descendant is refused, as is a new path that
 *    already belongs to another group (merge is not implicit).
 *
 * The returned `orderedPaths` is the full pre-order path list of the tree after
 * the drop; siblings keep the relative order of this list.
 */
export function planGroupDrop<T extends GroupedEntry>(
  connections: readonly T[],
  explicitGroups: readonly string[],
  dragPathRaw: string,
  targetPathRaw: string,
  position: 'before' | 'after',
): GroupDropPlan | null {
  const dragPath = normalizeGroupPath(dragPathRaw)
  const targetPath = normalizeGroupPath(targetPathRaw)
  if (!dragPath || !targetPath) return null
  if (dragPath === targetPath) return null
  if (targetPath.startsWith(`${dragPath}${GROUP_PATH_SEPARATOR}`)) return null

  const allPaths = collectGroupPaths(connections, explicitGroups)
  if (!allPaths.includes(dragPath) || !allPaths.includes(targetPath)) return null

  const dragName = groupBaseName(dragPath)
  const targetParent = groupParentPath(targetPath)
  // `dragName` is already a canonical (escaped) segment — join without re-escaping.
  const newPath = targetParent ? `${targetParent}${GROUP_PATH_SEPARATOR}${dragName}` : dragName
  const moved = newPath !== dragPath
  const dragPrefix = `${dragPath}${GROUP_PATH_SEPARATOR}`

  if (moved) {
    // A destination owned by another group (declared or implied) is refused.
    const newPrefix = `${newPath}${GROUP_PATH_SEPARATOR}`
    const conflict = allPaths.some(
      (p) =>
        p !== dragPath && !p.startsWith(dragPrefix) && (p === newPath || p.startsWith(newPrefix)),
    )
    if (conflict) return null
  }

  // The subtree is one contiguous block in the pre-order list.
  const start = allPaths.indexOf(dragPath)
  let end = start + 1
  while (end < allPaths.length && allPaths[end].startsWith(dragPrefix)) end++
  const subtree = allPaths.slice(start, end)
  const rest = [...allPaths.slice(0, start), ...allPaths.slice(end)]

  const targetIdx = rest.indexOf(targetPath)
  if (targetIdx < 0) return null
  let insertIdx = targetIdx
  if (position === 'after') {
    const targetPrefix = `${targetPath}${GROUP_PATH_SEPARATOR}`
    insertIdx = targetIdx + 1
    while (insertIdx < rest.length && rest[insertIdx].startsWith(targetPrefix)) insertIdx++
  }

  const renamed = moved ? subtree.map((p) => `${newPath}${p.slice(dragPath.length)}`) : subtree
  const planned = [...rest.slice(0, insertIdx), ...renamed, ...rest.slice(insertIdx)]

  // Only paths that still exist after the drop belong in the order payload: a
  // group that existed only through the moved subtree (e.g. `A` when its sole
  // child moves to `B`) disappears with the move instead of lingering as an
  // empty folder. Explicitly declared groups always survive the filter.
  const movedConnections = moved
    ? connections.map((c) => {
        const g = normalizeGroupPath(c.group)
        if (!g || !(g === dragPath || g.startsWith(dragPrefix))) return c
        return { ...c, group: `${newPath}${g.slice(dragPath.length)}` } as T
      })
    : connections
  const movedExplicit = moved
    ? explicitGroups.map((p) => {
        const g = normalizeGroupPath(p)
        if (!g) return p
        if (g === dragPath) return newPath
        if (g.startsWith(dragPrefix)) return `${newPath}${g.slice(dragPath.length)}`
        return g
      })
    : explicitGroups
  const stillExists = new Set(collectGroupPaths(movedConnections, movedExplicit))
  const orderedPaths = planned.filter((p) => stillExists.has(p))

  return { move: moved ? { from: dragPath, to: newPath } : null, orderedPaths }
}

/** Every path on the way to `path`, itself included: "A/B/C" → [A, A/B, A/B/C]. */
export function groupPathChain(path: string): string[] {
  const segments = splitGroupSegments(path)
  return segments.map((_, i) => segments.slice(0, i + 1).join(GROUP_PATH_SEPARATOR))
}

/** Rewrite persist collapse keys after a subtree path changed (rename/move). */
export function rewriteCollapsedPrefix(
  keys: readonly string[],
  oldPath: string,
  newPath: string,
): string[] {
  const out: string[] = []
  for (const key of keys) {
    if (key === oldPath) out.push(newPath)
    else if (key.startsWith(`${oldPath}${GROUP_PATH_SEPARATOR}`)) {
      out.push(`${newPath}${key.slice(oldPath.length)}`)
    } else out.push(key)
  }
  return Array.from(new Set(out))
}

/** Rewrite collapse keys after a group was deleted and its subtree moved up a level. */
export function remapCollapsedOnDelete(keys: readonly string[], deletedPath: string): string[] {
  const parent = groupParentPath(deletedPath)
  const out: string[] = []
  for (const key of keys) {
    if (key === deletedPath) continue
    if (key.startsWith(`${deletedPath}${GROUP_PATH_SEPARATOR}`)) {
      const suffix = key.slice(deletedPath.length + 1)
      out.push(parent ? `${parent}${GROUP_PATH_SEPARATOR}${suffix}` : suffix)
    } else out.push(key)
  }
  return Array.from(new Set(out))
}

/**
 * Collapse state is scoped by workspace: `window.json`'s `collapsedGroups` holds
 * `"<workspaceId>\u0000<key>"` entries, so a group closed in one workspace is
 * still open in another (and the Local-terminals fold follows its workspace too).
 *
 * NUL never appears in a workspace id or a group path. Entries written before
 * scoping are recognisable by the absence of a NUL prefix: the only sentinel key
 * that carries one starts at position 0 (`\u0000local-terminals`), so a NUL
 * *after* the first character is always the scope separator.
 */
export const COLLAPSE_SCOPE_SEPARATOR = '\u0000'

export function scopeCollapseKey(workspaceId: string, key: string): string {
  return `${workspaceId}${COLLAPSE_SCOPE_SEPARATOR}${key}`
}

/** True when the persisted entry carries a workspace scope prefix. */
export function isScopedCollapseKey(entry: string): boolean {
  return entry.indexOf(COLLAPSE_SCOPE_SEPARATOR) > 0
}

/**
 * The active workspace's collapse keys. Unscoped (pre-scoping) entries are a
 * fallback, so a user upgrading keeps their folds until they touch one.
 */
export function workspaceCollapsedKeys(all: readonly string[], workspaceId: string): string[] {
  const prefix = `${workspaceId}${COLLAPSE_SCOPE_SEPARATOR}`
  const own = all.filter((e) => e.startsWith(prefix)).map((e) => e.slice(prefix.length))
  if (own.length > 0) return own
  return all.filter((e) => !isScopedCollapseKey(e))
}

/** Replace one workspace's slice, leaving every other workspace's keys alone. */
export function replaceWorkspaceCollapsedKeys(
  all: readonly string[],
  workspaceId: string,
  keys: readonly string[],
): string[] {
  const prefix = `${workspaceId}${COLLAPSE_SCOPE_SEPARATOR}`
  const others = all.filter((e) => isScopedCollapseKey(e) && !e.startsWith(prefix))
  return [...others, ...keys.map((k) => scopeCollapseKey(workspaceId, k))]
}

/**
 * Fold legacy unscoped keys into `workspaceId`'s scope. Called once after both
 * the window config and the workspace list are in; binds the old global folds to
 * whichever workspace was active when the upgraded build first opened.
 */
export function migrateLegacyCollapsedKeys(all: readonly string[], workspaceId: string): string[] {
  const legacy = all.filter((e) => !isScopedCollapseKey(e))
  if (legacy.length === 0) return all as string[]
  const prefix = `${workspaceId}${COLLAPSE_SCOPE_SEPARATOR}`
  const own = all.filter((e) => e.startsWith(prefix)).map((e) => e.slice(prefix.length))
  return replaceWorkspaceCollapsedKeys(
    all.filter((e) => isScopedCollapseKey(e)),
    workspaceId,
    Array.from(new Set([...own, ...legacy])),
  )
}
