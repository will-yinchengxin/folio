export type FontStyle = 'auto' | 'sans' | 'serif' | 'mono'
export interface UiPreferences {
  font: FontStyle
  autoSave: boolean
}

const key = 'folio:ui-prefs'
const defaults: UiPreferences = { font: 'auto', autoSave: false }

export function loadUiPreferences(): UiPreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    const font = saved?.font
    return { font: font === 'sans' || font === 'serif' || font === 'mono' ? font : defaults.font, autoSave: saved?.autoSave === true }
  } catch { return defaults }
}

export function saveUiPreferences(prefs: UiPreferences) {
  localStorage.setItem(key, JSON.stringify(prefs))
}
