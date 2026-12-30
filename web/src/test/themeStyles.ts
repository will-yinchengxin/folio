import { readFileSync } from 'node:fs'
import type { ResolvedThemeId } from '../theme/catalog'

const styles = readFileSync('src/styles/themes.css', 'utf8')
type Color = [red: number, green: number, blue: number, alpha: number]

export function themeVariables(id: ResolvedThemeId) {
  const declarations = (rule: string) =>
    Object.fromEntries(Array.from(rule.matchAll(/(--[\w-]+):\s*([^;]+);/g), ([, key, value]) => [key, value]))
  const themeRule = (theme: ResolvedThemeId) =>
    styles.match(new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{([^}]+)\\}`))![1]
  const shared = styles.match(/:root\s*\{([^}]+)\}/)![1]
  return { ...declarations(shared), ...declarations(themeRule('native')), ...declarations(themeRule(id)) }
}

export function themeContrast(id: ResolvedThemeId) {
  const tokens = themeVariables(id)
  function color(value: string): Color {
    if (value === 'transparent') return [0, 0, 0, 0]
    if (/^#[\da-f]{6}$/i.test(value)) {
      const [r, g, b] = [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16))
      return [r, g, b, 1]
    }
    const rgba = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(value)
    if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4])]
    const alias = /^var\((--[\w-]+)\)$/.exec(value)
    if (alias) return color(tokens[alias[1]])
    const mix = /^color-mix\(in srgb, (var\(--[\w-]+\)) (\d+)%, (var\(--[\w-]+\)|transparent)\)$/.exec(value)
    if (mix) {
      const [first, second] = [color(mix[1]), color(mix[3])]
      const firstWeight = first[3] * Number(mix[2]) / 100
      const secondWeight = second[3] * (1 - Number(mix[2]) / 100)
      const alpha = firstWeight + secondWeight
      const channel = (index: 0 | 1 | 2) => (first[index] * firstWeight + second[index] * secondWeight) / alpha
      return [channel(0), channel(1), channel(2), alpha]
    }
    throw new Error(`Unsupported color in ${id}: ${value}`)
  }

  const paint = (name: string) => color(tokens[name])
  const composite = (fg: Color, bg: Color): Color => [
    fg[0] * fg[3] + bg[0] * (1 - fg[3]),
    fg[1] * fg[3] + bg[1] * (1 - fg[3]),
    fg[2] * fg[3] + bg[2] * (1 - fg[3]),
    1,
  ]
  const luminance = (paint: Color) => {
    const [r, g, b] = paint.slice(0, 3).map(value => value / 255)
      .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
    return .2126 * r + .7152 * g + .0722 * b
  }
  return {
    paint,
    ratio(fg: string, bg: string | Color, under = '--bg-app') {
      const backdrop = composite(typeof bg === 'string' ? paint(bg) : bg, paint(under))
      const levels = [luminance(composite(paint(fg), backdrop)), luminance(backdrop)]
      return (Math.max(...levels) + .05) / (Math.min(...levels) + .05)
    },
  }
}
