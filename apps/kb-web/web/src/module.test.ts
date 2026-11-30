import { describe, expect, it } from 'vitest'
import {
  buildDefaultEntryTemplate,
  buildRevisePrompt,
  computeBodyStartLine,
  parseMarkdownBlocks,
  parseUnifiedDiff,
} from './annotations'
import { createKbModule, KB_ENTRY_KIND } from './module'

describe('kb-web Markdown 语义块解析与批注编译', () => {
  it('准确计算跳过 Frontmatter 后的正文起始行号与各语义块行跨度', () => {
    const raw = [
      '---',
      'title: nm105 网关规程',
      'when: 涉及 nm105 时必读',
      'tags: [device:nm105]',
      '---',
      '',
      '## 关键路径',
      '',
      '配置文件位于 `/etc/dae/config.dae`。',
      '',
      '```bash',
      'dae reload',
      '```',
    ].join('\n')

    const startLine = computeBodyStartLine(raw)
    expect(startLine).toBe(7)

    const body = raw.split('\n').slice(6).join('\n')
    const blocks = parseMarkdownBlocks(body, startLine)
    expect(blocks.map((b) => [b.kind, b.startLine, b.endLine])).toEqual([
      ['heading', 7, 7],
      ['paragraph', 9, 9],
      ['code', 11, 13],
    ])
  })

  it('解析 unified diff 的旧/新行号并组装确定性返工 Prompt', () => {
    const diff = [
      'diff --git a/devices/nm105.md b/devices/nm105.md',
      '--- a/devices/nm105.md',
      '+++ b/devices/nm105.md',
      '@@ -6,2 +6,3 @@',
      ' ## 关键路径',
      '-端口 1080',
      '+端口 8096',
      '+冗余说明待删',
    ].join('\n')

    const parsed = parseUnifiedDiff(diff)
    const adds = parsed.filter((l) => l.kind === 'add')
    expect(adds).toHaveLength(2)
    expect(adds[0]?.newLine).toBe(7)
    expect(adds[1]?.newLine).toBe(8)

    const prompt = buildRevisePrompt({
      rootDir: '/home/test/.ursi/kb',
      path: 'devices/nm105.md',
      annotations: [
        {
          id: 'a1',
          path: 'devices/nm105.md',
          type: 'DELETION',
          quote: '冗余说明待删',
          lineStart: 8,
          lineEnd: 8,
          createdAt: 1,
        },
        {
          id: 'a2',
          path: 'devices/nm105.md',
          type: 'COMMENT',
          quote: '端口 8096',
          comment: '补充说明仅绑定 127.0.0.1',
          lineStart: 7,
          lineEnd: 7,
          createdAt: 2,
        },
      ],
      lintIssues: [{ code: 'missing_when', message: '缺少 when 字段' }],
    })

    expect(prompt).toContain('/home/test/.ursi/kb/devices/nm105.md')
    expect(prompt).toContain('[划线删除 Redline] (第 8 行)')
    expect(prompt).toContain('[行内批注 Comment] (第 7 行)')
    expect(prompt).toContain('补充说明仅绑定 127.0.0.1')
    expect(prompt).toContain('[missing_when] 缺少 when 字段')
    expect(prompt).toContain('严禁执行 `git add` 或 `git commit`')
  })

  it('生成合规的新词条模板并导出标准 WorkspaceModule 契约', () => {
    const tpl = buildDefaultEntryTemplate({
      title: '测试词条',
      when: '涉及测试时必读',
      tags: ['project:ursi-flow', 'role:dev'],
    })
    expect(tpl).toContain('title: 测试词条')
    expect(tpl).toContain('when: 涉及测试时必读')
    expect(tpl).toContain('tags: ["project:ursi-flow", "role:dev"]')

    const mod = createKbModule({ apiBaseUrl: '/api/kb-web' })
    expect(mod.id).toBe('kb')
    expect(mod.context.kind).toBe(KB_ENTRY_KIND)
    expect(typeof mod.commands.openEntry).toBe('function')
    expect(typeof mod.commands.queryCatalog).toBe('function')
    expect(typeof mod.commands.readDocs).toBe('function')
    expect(mod.actions?.map((a) => a.id)).toEqual([
      'kb.approve',
      'kb.copy-markdown',
      'kb.open-in-files',
    ])
  })
})
