export interface FileViewPrefs {
  showDate: boolean
  showPermissions: boolean
}

export const DEFAULT_FILE_VIEW_PREFS: FileViewPrefs = {
  showDate: true,
  showPermissions: true,
}

const STORAGE_KEY = 'wrolp-file-view-prefs'

export function loadFileViewPrefs(): FileViewPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_FILE_VIEW_PREFS
    const parsed = JSON.parse(raw) as Partial<FileViewPrefs>
    return {
      showDate:
        typeof parsed.showDate === 'boolean' ? parsed.showDate : DEFAULT_FILE_VIEW_PREFS.showDate,
      showPermissions:
        typeof parsed.showPermissions === 'boolean'
          ? parsed.showPermissions
          : DEFAULT_FILE_VIEW_PREFS.showPermissions,
    }
  } catch {
    return DEFAULT_FILE_VIEW_PREFS
  }
}

export function saveFileViewPrefs(prefs: FileViewPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    /* storage unavailable */
  }
}
