export type ResolvedThemeId = 'native' | 'paper' | 'pro' | 'graphite'

export interface ThemeMeta {
  id: ResolvedThemeId
  label: string
  subtitle: string
  bootBg: string
  isDark: boolean
  preview: {
    shell: string
    canvas: string
    ink: string
    accent: string
    secondaryAccent: string
    radius: number
    font: 'sans' | 'serif'
    weight: number
  }
}

const nativeBg = '#FFFFFF'
const paperBg = '#FAF7F0'
const proBg = '#FCFCFD'
const graphiteBg = '#20252E'

export const THEME_CATALOG: readonly ThemeMeta[] = [
  {
    id: 'native', label: '晴岚画廊', subtitle: '清透当代', bootBg: nativeBg, isDark: false,
    preview: { shell: '#EAEFF5', canvas: nativeBg, ink: '#1E2530', accent: '#3B6398',
      secondaryAccent: '#2F7A78', radius: 16, font: 'sans', weight: 650 },
  },
  {
    id: 'paper', label: '宣纸书卷', subtitle: '人文典籍', bootBg: paperBg, isDark: false,
    preview: { shell: '#E9E3D7', canvas: paperBg, ink: '#2B2A25', accent: '#4F6D57',
      secondaryAccent: '#A6543D', radius: 12, font: 'serif', weight: 600 },
  },
  {
    id: 'pro', label: '建筑手稿', subtitle: '瑞士精密', bootBg: proBg, isDark: false,
    preview: { shell: '#EAEAEF', canvas: proBg, ink: '#1C1D24', accent: '#5B52A3',
      secondaryAccent: '#3A6B8C', radius: 10, font: 'sans', weight: 700 },
  },
  {
    id: 'graphite', label: '墨韵夜读', subtitle: '静谧夜灯', bootBg: graphiteBg, isDark: true,
    preview: { shell: '#14171D', canvas: graphiteBg, ink: '#F2F5FA', accent: '#7FA8DC',
      secondaryAccent: '#D8AE76', radius: 16, font: 'sans', weight: 600 },
  },
]

export const THEME_BOOT_BACKGROUNDS = Object.fromEntries(
  THEME_CATALOG.map(({ id, bootBg }) => [id, bootBg]),
) as Record<ResolvedThemeId, string>

export function getThemeMeta(id: ResolvedThemeId): ThemeMeta {
  return THEME_CATALOG.find(theme => theme.id === id)!
}

export function isDarkTheme(id: ResolvedThemeId) {
  return getThemeMeta(id).isDark
}

export function normalizeTheme(value: unknown): ResolvedThemeId | 'auto' {
  if (value === 'auto') return value
  if (value === 'dark') return 'graphite'
  return THEME_CATALOG.find(theme => theme.id === value)?.id ?? 'native'
}
