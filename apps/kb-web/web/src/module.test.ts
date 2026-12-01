import { describe, expect, it } from 'vitest'
import {
  buildDefaultEntryTemplate,
  buildKnowledgeTree,
  buildPrRevisePrompt,
  buildRevisePrompt,
  computeBodyStartLine,
  computeSiblingNavigation,
  parseMarkdownBlocks,
  parseUnifiedDiff,
} from './annotations'
import { createKbModule, KB_ENTRY_KIND, type KbCatalogItem } from './module'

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

  it('解析 unified diff 的旧/新行号并按体裁组装返工 Prompt', () => {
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
      path: 'netops/01-arch.md',
      kind: 'article',
      annotations: [
        {
          id: 'a1',
          path: 'netops/01-arch.md',
          type: 'DELETION',
          quote: '冗余说明待删',
          lineStart: 8,
          lineEnd: 8,
          createdAt: 1,
        },
        {
          id: 'a2',
          path: 'netops/01-arch.md',
          type: 'COMMENT',
          quote: '端口 8096',
          comment: '补充说明仅绑定 127.0.0.1',
          lineStart: 7,
          lineEnd: 7,
          createdAt: 2,
        },
      ],
      lintIssues: [{ code: 'section_too_long', message: '章节超过 200 行' }],
    })

    expect(prompt).toContain('/home/test/.ursi/kb/AGENTS.md')
    expect(prompt).toContain('/home/test/.ursi/kb/netops/01-arch.md')
    expect(prompt).toContain('kind: article')
    expect(prompt).toContain('[划线删除 Redline] (第 8 行)')
    expect(prompt).toContain('[行内批注 Comment] (第 7 行)')
    expect(prompt).toContain('[section_too_long] 章节超过 200 行')
    expect(prompt).toContain('严禁执行 `git add` 或 `git commit`')

    const prPrompt = buildPrRevisePrompt({
      worktreePath: '/home/test/.ursi/kb/.kb-worktrees/pr-12',
      prNumber: 12,
      branch: 'kb/lan',
      path: 'lan/ports.md',
      kind: 'card',
      annotations: [],
      globalNote: '补充 caddy 端口',
    })
    expect(prPrompt).toContain('PR #12')
    expect(prPrompt).toContain('git push origin kb/lan')
    expect(prPrompt).toContain('补充 caddy 端口')
  })

  it('构建多级专题目录树（INDEX.md 置顶 + 自然数字序）并计算上下篇连读导航', () => {
    const entries: KbCatalogItem[] = [
      {
        path: 'netops/10-advanced.md',
        kind: 'article',
        isIndex: false,
        title: '进阶篇',
        when: '进阶',
        tags: ['role:netops'],
        lineCount: 180,
        sections: [{ heading: '高可用', slug: '高可用', lineCount: 60 }],
      },
      {
        path: 'netops/02-security.md',
        kind: 'article',
        isIndex: false,
        title: '安全边界篇',
        when: '安全',
        tags: ['role:netops'],
        lineCount: 160,
        sections: [{ heading: '边界', slug: '边界', lineCount: 50 }],
      },
      {
        path: 'netops/INDEX.md',
        kind: 'article',
        isIndex: true,
        title: '网关专题总纲',
        when: '总纲',
        tags: ['role:netops'],
        lineCount: 40,
        sections: [{ heading: '导读', slug: '导读', lineCount: 20 }],
      },
      {
        path: 'netops/runbooks/nm105.md',
        kind: 'card',
        isIndex: false,
        title: 'nm105 参数卡',
        when: 'nm105',
        tags: ['device:nm105'],
        lineCount: 35,
        sections: [],
      },
    ]

    const tree = buildKnowledgeTree(entries)
    expect(tree.folders).toHaveLength(1)
    const netops = tree.folders[0]!
    expect(netops.hasIndex).toBe(true)
    expect(netops.totalCount).toBe(4)
    expect(netops.entries.map((e) => e.path)).toEqual([
      'netops/INDEX.md',
      'netops/02-security.md',
      'netops/10-advanced.md',
    ])
    expect(netops.children[0]?.prefix).toBe('netops/runbooks/')

    const nav = computeSiblingNavigation(entries, 'netops/02-security.md')
    expect(nav.indexEntry?.path).toBe('netops/INDEX.md')
    expect(nav.prevEntry?.path).toBe('netops/INDEX.md')
    expect(nav.nextEntry?.path).toBe('netops/10-advanced.md')
  })

  it('生成 card / article / index 三种合规模板并导出标准 WorkspaceModule 契约', () => {
    const cardTpl = buildDefaultEntryTemplate({
      preset: 'card',
      title: '测试词条',
      when: '涉及测试时必读',
      tags: ['project:ursi-flow', 'role:dev'],
    })
    expect(cardTpl).not.toContain('kind: article')
    expect(cardTpl).toContain('title: 测试词条')

    const articleTpl = buildDefaultEntryTemplate({
      preset: 'article',
      title: '测试长文',
      when: '涉及架构时必读',
      tags: ['project:ursi-flow'],
    })
    expect(articleTpl).toContain('kind: article')
    expect(articleTpl).toContain('## 核心原理与设计取舍')

    const mod = createKbModule({ apiBaseUrl: '/api/kb-web' })
    expect(mod.id).toBe('kb')
    expect(mod.context.kind).toBe(KB_ENTRY_KIND)
    expect(typeof mod.commands.openEntry).toBe('function')
    expect(typeof mod.commands.search).toBe('function')
    expect(typeof mod.commands.queryCatalog).toBe('function')
    expect(typeof mod.commands.readDocs).toBe('function')
  })
})
