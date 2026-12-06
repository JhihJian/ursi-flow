import type { ISearchOptions } from '@xterm/addon-search'
import type { ITheme } from '@xterm/xterm'

/**
 * 配色取向：终端不是独立的小黑窗，而是出版物版面的延续。
 * 两套主题的 ANSI 调色板都由 achromatic 灰阶 + 六种低饱和「印刷专色」组成，
 * 切换主题时版面观感不跳；滚动条滑块使用静态 rgba 字面量保证亮/暗底均可见。
 */

export const DARK_THEME: ITheme = {
  overviewRulerBorder: 'transparent',
  background: '#1a1a1a',
  foreground: '#e5e5e5',
  cursor: '#e5e5e5',
  cursorAccent: '#1a1a1a',
  selectionBackground: '#2b3c4d',
  selectionForeground: '#f5f5f5',
  black: '#333333',
  red: '#b06060',
  green: '#7f9a6b',
  yellow: '#c2a25e',
  blue: '#7d97b5',
  magenta: '#a8839c',
  cyan: '#7aa5a2',
  white: '#c8c8c8',
  brightBlack: '#6b6b6b',
  brightRed: '#cc8484',
  brightGreen: '#9cb989',
  brightYellow: '#d8bc7e',
  brightBlue: '#9db4cc',
  brightMagenta: '#c2a2b7',
  brightCyan: '#9cc0bd',
  brightWhite: '#eeeeee',
  scrollbarSliderBackground: 'rgba(229, 229, 229, 0.35)',
  scrollbarSliderHoverBackground: 'rgba(229, 229, 229, 0.55)',
  scrollbarSliderActiveBackground: 'rgba(229, 229, 229, 0.7)',
}

export const LIGHT_THEME: ITheme = {
  overviewRulerBorder: 'transparent',
  background: '#ffffff',
  foreground: '#1a1a1a',
  cursor: '#1a1a1a',
  cursorAccent: '#ffffff',
  selectionBackground: '#b9cade',
  selectionForeground: '#1a1a1a',
  black: '#2e2e2e',
  red: '#9c3a34',
  green: '#4a6b3f',
  yellow: '#7d6320',
  blue: '#3c5a7d',
  magenta: '#7a4a66',
  cyan: '#2f6260',
  // 白槽位取中灰：`\e[47m` 反显、块状进度条都要在白底上看得见。
  white: '#b4b4b4',
  brightBlack: '#6b6b6b',
  brightRed: '#822d28',
  brightGreen: '#3a5530',
  brightYellow: '#664f18',
  brightBlue: '#334c69',
  brightMagenta: '#653c54',
  brightCyan: '#274f4e',
  brightWhite: '#8c8c8c',
  scrollbarSliderBackground: 'rgba(26, 26, 26, 0.35)',
  scrollbarSliderHoverBackground: 'rgba(26, 26, 26, 0.55)',
  scrollbarSliderActiveBackground: 'rgba(26, 26, 26, 0.7)',
}

export const DARK_SEARCH_DECORATIONS: NonNullable<ISearchOptions['decorations']> = {
  matchBackground: '#4a4a4a',
  matchBorder: '#8f8f8f',
  matchOverviewRuler: '#8f8f8f',
  activeMatchBackground: '#7a3b36',
  activeMatchBorder: '#d9a19c',
  activeMatchColorOverviewRuler: '#b06060',
}

export const LIGHT_SEARCH_DECORATIONS: NonNullable<ISearchOptions['decorations']> = {
  matchBackground: '#cfcfcf',
  matchBorder: '#8f8f8f',
  matchOverviewRuler: '#8f8f8f',
  activeMatchBackground: '#e0b2ae',
  activeMatchBorder: '#9c3a34',
  activeMatchColorOverviewRuler: '#9c3a34',
}

const MINIMUM_CONTRAST_RATIO = { dark: 3, light: 4.5 } as const

export function terminalTheme(light: boolean): ITheme {
  return light ? LIGHT_THEME : DARK_THEME
}

export function terminalMinimumContrastRatio(light: boolean): number {
  return light ? MINIMUM_CONTRAST_RATIO.light : MINIMUM_CONTRAST_RATIO.dark
}

export function terminalBackground(light: boolean): string {
  return light ? '#ffffff' : '#1a1a1a'
}

export function terminalSearchDecorations(light: boolean): ISearchOptions['decorations'] {
  return light ? LIGHT_SEARCH_DECORATIONS : DARK_SEARCH_DECORATIONS
}

export function sameTerminalTheme(a: ITheme | undefined, b: ITheme): boolean {
  if (!a) return false
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof ITheme>
  for (const key of keys) {
    if (a[key] !== b[key]) return false
  }
  return true
}
