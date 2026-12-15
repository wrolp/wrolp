import { parseFileModified } from './fileDate'

export type FileSortKey = 'name' | 'size' | 'modified'
export type FileSortDir = 'asc' | 'desc'

export interface FileSortState {
  key: FileSortKey
  dir: FileSortDir
}

export const DEFAULT_FILE_SORT: FileSortState = { key: 'name', dir: 'asc' }

const STORAGE_KEY = 'wrolp-file-sort'

export function loadFileSort(): FileSortState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_FILE_SORT
    const parsed = JSON.parse(raw) as Partial<FileSortState>
    const keyOk = parsed.key === 'name' || parsed.key === 'size' || parsed.key === 'modified'
    const dirOk = parsed.dir === 'asc' || parsed.dir === 'desc'
    if (keyOk && dirOk) return { key: parsed.key!, dir: parsed.dir! }
  } catch {
    /* ignore malformed storage */
  }
  return DEFAULT_FILE_SORT
}

export function saveFileSort(sort: FileSortState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sort))
  } catch {
    /* storage unavailable */
  }
}

interface SortableNode {
  name: string
  isDir: boolean
  size: number
  modified: string
  children?: SortableNode[]
}

function compareNames(a: SortableNode, b: SortableNode): number {
  const an = a.name.toLowerCase()
  const bn = b.name.toLowerCase()
  if (an < bn) return -1
  if (an > bn) return 1
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

export function compareFileNodes(a: SortableNode, b: SortableNode, sort: FileSortState): number {
  // Directories always stay above files; a missing date stays last in both
  // directions so unknown values never masquerade as the oldest file.
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
  if (sort.key === 'modified') {
    const ta = parseFileModified(a.modified)
    const tb = parseFileModified(b.modified)
    if (ta == null && tb == null) return compareNames(a, b)
    if (ta == null) return 1
    if (tb == null) return -1
    const cmp = (ta - tb) * (sort.dir === 'asc' ? 1 : -1)
    return cmp || compareNames(a, b)
  }
  if (sort.key === 'size') {
    if (a.isDir || b.isDir) return compareNames(a, b)
    const cmp = (a.size - b.size) * (sort.dir === 'asc' ? 1 : -1)
    return cmp || compareNames(a, b)
  }
  const cmp = compareNames(a, b)
  return sort.dir === 'asc' ? cmp : -cmp
}

export function sortFileNodes<T extends SortableNode>(nodes: T[], sort: FileSortState): T[] {
  return nodes
    .map((n) =>
      n.children ? ({ ...n, children: sortFileNodes(n.children as T[], sort) } as T) : n,
    )
    .sort((a, b) => compareFileNodes(a, b, sort))
}
