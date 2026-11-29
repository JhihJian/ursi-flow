import { describe, expect, it } from 'vitest'
import { parseOsc7Cwd } from './osc7'
import { extractTerminalPathLinks } from './path-links'
import { resolveTabCwd, resolveTabPiSession, type TerminalTab } from '../store/tmux-store'

describe('parseOsc7Cwd', () => {
  it('解析标准 file://host/path 并还原 percent-encoding', () => {
    expect(parseOsc7Cwd('file://nm105/srv/my%20app/src')).toBe('/srv/my app/src')
    expect(parseOsc7Cwd('file:///data/dev')).toBe('/data/dev')
    expect(parseOsc7Cwd('/srv/direct')).toBe('/srv/direct')
  })

  it('拒绝空串或非 file scheme', () => {
    expect(parseOsc7Cwd('')).toBeNull()
    expect(parseOsc7Cwd('https://example.com/a/b')).toBeNull()
    expect(parseOsc7Cwd('file://host')).toBeNull()
  })
})

describe('extractTerminalPathLinks', () => {
  it('提取绝对路径与相对路径并解析行列号', () => {
    const line = 'error in apps/fs-web/SPEC.md:42:5 and /etc/nginx/nginx.conf'
    const links = extractTerminalPathLinks(line)
    expect(links.map((l) => ({ path: l.path, line: l.line, column: l.column }))).toEqual([
      { path: 'apps/fs-web/SPEC.md', line: 42, column: 5 },
      { path: '/etc/nginx/nginx.conf', line: undefined, column: undefined },
    ])
  })

  it('支持 ./ 与 ../ 开头的路径并忽略纯数字分数/日期和被 URL 占用的区间', () => {
    const line = '3/14 2026/11/29 https://example.com/a/b.ts ./src/main.ts ../README.md'
    const httpSpan = { startIndex: line.indexOf('https://'), endIndex: line.indexOf(' ./src') }
    const links = extractTerminalPathLinks(line, [httpSpan])
    expect(links.map((l) => l.path)).toEqual(['./src/main.ts', '../README.md'])
  })
})

describe('resolveTabCwd', () => {
  const tab: TerminalTab = {
    key: 'nm105/main',
    device: 'nm105',
    tmuxSession: null,
    cwd: '/initial/dir',
    state: 'live',
  }

  it('优先取当前激活 tmux window 的 pane_current_path，否则回退 OSC 7 与初始 cwd', () => {
    expect(
      resolveTabCwd(
        tab,
        [
          { index: 0, name: 'zsh', active: false, panes: 1, cwd: '/other' },
          { index: 1, name: 'nvim', active: true, panes: 1, cwd: '/srv/active' },
        ],
        '/osc/dir',
      ),
    ).toBe('/srv/active')
    expect(resolveTabCwd(tab, [], '/osc/dir')).toBe('/osc/dir')
    expect(resolveTabCwd(tab, undefined, undefined)).toBe('/initial/dir')
  })

  it('resolveTabPiSession 取激活 window 关联的 Pi 会话', () => {
    expect(
      resolveTabPiSession([
        { index: 0, name: 'zsh', active: false, panes: 1, pi_session: { session_id: 's0' } },
        {
          index: 1,
          name: 'pi',
          active: true,
          panes: 1,
          pane_id: '%3',
          pi_session: { session_id: 's1', status: 'running', subagents: 2 },
        },
      ]),
    ).toEqual({ session_id: 's1', status: 'running', subagents: 2 })
    expect(resolveTabPiSession([{ index: 0, name: 'zsh', active: true, panes: 1 }])).toBeNull()
  })
})
