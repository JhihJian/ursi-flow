import { describe, expect, it } from 'vitest'
import { isCopyShortcut } from '../src/copy-shortcut'

function key(overrides: Partial<{ key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) {
  return { key: 'c', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...overrides }
}

describe('isCopyShortcut', () => {
  it('Ctrl+C / Cmd+C 是复制快捷键', () => {
    expect(isCopyShortcut(key({ ctrlKey: true }))).toBe(true)
    expect(isCopyShortcut(key({ metaKey: true }))).toBe(true)
    expect(isCopyShortcut(key({ ctrlKey: true, key: 'C' }))).toBe(true)
  })

  it('带修饰键组合时不判为复制（保持终端语义）', () => {
    expect(isCopyShortcut(key({ ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(isCopyShortcut(key({ ctrlKey: true, altKey: true }))).toBe(false)
    expect(isCopyShortcut(key({ ctrlKey: true, metaKey: true }))).toBe(false)
  })

  it('裸按键与其它键不是复制快捷键', () => {
    expect(isCopyShortcut(key())).toBe(false)
    expect(isCopyShortcut(key({ ctrlKey: true, key: 'v' }))).toBe(false)
    expect(isCopyShortcut(key({ ctrlKey: true, key: 'd' }))).toBe(false)
  })
})
