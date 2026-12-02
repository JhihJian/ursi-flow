import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import { normalizeApiBaseUrl } from './api'
import { renderSafeCardMarkdown } from './markdown'
import { createKbModule, type CardDetailResponse, type CardsListResponse, type SearchResponse } from './module'

const CARD_LIST_FIXTURE: CardsListResponse = {
  locationUri: 'file:///home/user/.ursi/kb',
  initialized: true,
  headSha: 'a1b2c3d4e5f6',
  cards: [
    {
      id: '19',
      root: 19,
      stem: '19',
      title: 'DNS报文拦截时序',
      cues: ['DNS', 'Hook'],
      refs: [],
      created: '2026-12-01',
      supersededBy: null,
    },
    {
      id: '32',
      root: 32,
      stem: '32',
      title: '虚拟地址映射反查',
      cues: ['FakeIP', '198.18.0.0/15'],
      refs: ['19'],
      created: '2026-12-01',
      supersededBy: null,
    },
    {
      id: '32a',
      root: 32,
      stem: '32',
      title: '移动端FakeIP缓存特例',
      cues: ['FakeIP', 'Mobile'],
      refs: ['32'],
      created: '2026-12-01',
      supersededBy: '32B',
    },
    {
      id: '32A',
      root: 32,
      stem: '32A',
      title: '客户端TTL缓存污染',
      cues: ['FakeIP', 'TTL'],
      refs: ['19'],
      created: '2026-12-01',
      supersededBy: null,
    },
    {
      id: '45',
      root: 45,
      stem: '45',
      title: '双栈代理回退策略',
      cues: ['DualStack'],
      refs: ['32'],
      created: '2026-12-01',
      supersededBy: null,
    },
  ],
  issueCounts: { error: 0, warn: 1 },
}

const CARD_DETAILS: Record<string, CardDetailResponse> = {
  '32': {
    headSha: 'a1b2c3d4e5f6',
    card: {
      id: '32',
      title: '虚拟地址映射反查',
      body: [
        '通过内联引用 [[19]] 建立地址池，并参考 [[33]] 处理边缘分支。',
        '',
        '```md',
        '代码块里的 [[99]] 不应变为跳转链接',
        '```',
        '',
        '<svg viewBox="0 0 120 40" width="120" height="40"><rect x="2" y="2" width="116" height="36" onclick="alert(1)" /><text x="10" y="24">FakeIP</text><script>alert(2)</script></svg>',
        '',
        '<svg viewBox="0 0 50 20"><circle cx="10" cy="10" r="8" /></svg>',
        '',
        '<img src="x" onerror="alert(3)" />',
      ].join('\n'),
      cues: ['FakeIP', '198.18.0.0/15'],
      refs: ['19'],
      created: '2026-12-01',
      supersededBy: null,
    },
    congeners: [{ id: '32a', title: '移动端FakeIP缓存特例', supersededBy: '32B' }],
    adjacents: [
      { id: '32A', title: '客户端TTL缓存污染', supersededBy: null },
      { id: '33', title: 'QUIC握手嗅探盲区', supersededBy: null },
    ],
    links: {
      refs: [{ id: '19', title: 'DNS报文拦截时序', supersededBy: null }],
      mentions: [{ id: '33', title: 'QUIC握手嗅探盲区', supersededBy: null }],
      citedBy: [{ id: '45', title: '双栈代理回退策略', supersededBy: null }],
      supersededBy: null,
      supersedes: [],
    },
    issues: [],
    facets: {},
  },
  '32a': {
    headSha: 'a1b2c3d4e5f6',
    card: {
      id: '32a',
      title: '移动端FakeIP缓存特例',
      body: '移动端切换蜂窝网络后需刷新缓存，详见 [[32B]]。',
      cues: ['FakeIP', 'Mobile'],
      refs: ['32'],
      created: '2026-12-01',
      supersededBy: '32B',
    },
    congeners: [{ id: '32', title: '虚拟地址映射反查', supersededBy: null }],
    adjacents: [],
    links: {
      refs: [{ id: '32', title: '虚拟地址映射反查', supersededBy: null }],
      mentions: [],
      citedBy: [],
      supersededBy: '32B',
      supersedes: [],
    },
    issues: [],
    facets: {},
  },
  '32A': {
    headSha: 'a1b2c3d4e5f6',
    card: {
      id: '32A',
      title: '客户端TTL缓存污染',
      body: 'TTL 过长会导致旧映射残留。',
      cues: ['FakeIP', 'TTL'],
      refs: ['19'],
      created: '2026-12-01',
      supersededBy: null,
    },
    congeners: [],
    adjacents: [{ id: '32', title: '虚拟地址映射反查', supersededBy: null }],
    links: {
      refs: [{ id: '19', title: 'DNS报文拦截时序', supersededBy: null }],
      mentions: [],
      citedBy: [],
      supersededBy: null,
      supersedes: [],
    },
    issues: [
      {
        level: 'warn',
        code: 'W_BODY_TOO_SHORT',
        target: '32A',
        message: '正文字数低于建议下限',
        hint: '补充前提条件',
      },
    ],
    facets: {},
  },
  '19': {
    headSha: 'a1b2c3d4e5f6',
    card: {
      id: '19',
      title: 'DNS报文拦截时序',
      body: '在网关入站前截获 DNS 查询并分配保留段 IP。',
      cues: ['DNS'],
      refs: [],
      created: '2026-12-01',
      supersededBy: null,
    },
    congeners: [],
    adjacents: [],
    links: {
      refs: [],
      mentions: [],
      citedBy: [{ id: '32', title: '虚拟地址映射反查', supersededBy: null }],
      supersededBy: null,
      supersedes: [],
    },
    issues: [],
    facets: {},
  },
  '33': {
    headSha: 'a1b2c3d4e5f6',
    card: {
      id: '33',
      title: 'QUIC握手嗅探盲区',
      body: 'QUIC 加密握手对 SNI 嗅探不可见。',
      cues: ['QUIC'],
      refs: [],
      created: '2026-12-01',
      supersededBy: null,
    },
    congeners: [],
    adjacents: [{ id: '32', title: '虚拟地址映射反查', supersededBy: null }],
    links: {
      refs: [],
      mentions: [],
      citedBy: [],
      supersededBy: null,
      supersedes: [],
    },
    issues: [],
    facets: {},
  },
  '45': {
    headSha: 'a1b2c3d4e5f6',
    card: {
      id: '45',
      title: '双栈代理回退策略',
      body: '基于 [[32]] 反查失败时回退直连或提示 DNS 重试。',
      cues: ['DualStack'],
      refs: ['32'],
      created: '2026-12-01',
      supersededBy: null,
    },
    congeners: [],
    adjacents: [],
    links: {
      refs: [{ id: '32', title: '虚拟地址映射反查', supersededBy: null }],
      mentions: [],
      citedBy: [],
      supersededBy: null,
      supersedes: [],
    },
    issues: [],
    facets: {},
  },
  '32B': {
    headSha: 'a1b2c3d4e5f6',
    card: {
      id: '32B',
      title: '移动端网络切换重建映射',
      body: '取代 [[32a]]：监测到网卡切换时立即清空旧 FakeIP 池。',
      cues: ['FakeIP', 'Mobile'],
      refs: ['32'],
      created: '2026-12-02',
      supersededBy: null,
    },
    congeners: [],
    adjacents: [],
    links: {
      refs: [{ id: '32', title: '虚拟地址映射反查', supersededBy: null }],
      mentions: [],
      citedBy: [],
      supersededBy: null,
      supersedes: [{ id: '32a', title: '移动端FakeIP缓存特例', supersededBy: '32B' }],
    },
    issues: [],
    facets: {},
  },
}

const SEARCH_FIXTURE: SearchResponse = {
  headSha: 'a1b2c3d4e5f6',
  query: 'FakeIP',
  hits: [
    {
      card: CARD_DETAILS['32A'].card,
      score: 6.42,
      snippet: 'TTL 过长会导致 FakeIP 旧映射残留…',
      congeners: [],
      adjacents: [{ id: '32', title: '虚拟地址映射反查', supersededBy: null }],
      links: CARD_DETAILS['32A'].links,
      facets: {},
    },
  ],
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function renderModule(module: ReturnType<typeof createKbModule>) {
  const Provider = module.Provider!
  const Sidebar = module.Sidebar
  const Workspace = module.Workspace
  return render(
    <WorkspaceProvider>
      <Provider>
        <div style={{ display: 'flex', height: '700px' }}>
          <div style={{ width: '300px' }}>
            <Sidebar collapsed={false} collapse={() => {}} expand={() => {}} />
          </div>
          <div style={{ flex: 1 }}>
            <Workspace />
          </div>
        </div>
      </Provider>
    </WorkspaceProvider>,
  )
}

describe('kb-web module', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'

      if (url.endsWith('/cards') && method === 'GET') {
        return jsonResponse(CARD_LIST_FIXTURE)
      }
      if (url.includes('/cards/') && method === 'GET') {
        const id = decodeURIComponent(url.split('/cards/')[1].split('?')[0])
        const detail = CARD_DETAILS[id]
        if (!detail) {
          return jsonResponse({ error: { code: 'E_CARD_NOT_FOUND', message: 'not found' } }, 404)
        }
        return jsonResponse(detail)
      }
      if (url.includes('/search?') && method === 'GET') {
        return jsonResponse(SEARCH_FIXTURE)
      }
      if (url.endsWith('/check') && method === 'GET') {
        return jsonResponse({
          headSha: 'a1b2c3d4e5f6',
          issues: CARD_DETAILS['32A'].issues,
        })
      }
      if (url.endsWith('/config') && method === 'PUT') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { locationUri: string }
        return jsonResponse({
          locationUri: parsed.locationUri,
          initialized: true,
          headSha: 'a1b2c3d4e5f6',
        })
      }
      if (url.endsWith('/init') && method === 'POST') {
        return jsonResponse({
          locationUri: 'file:///tmp/empty-kb',
          initialized: true,
          headSha: 'deadbeef0001',
        })
      }
      return jsonResponse({ error: { code: 'E_NOT_FOUND', message: `unexpected ${method} ${url}` } }, 404)
    })

    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('normalizes apiBaseUrl without double /api/api and exposes read-only commands', async () => {
    expect(normalizeApiBaseUrl(undefined)).toBe('/api')
    expect(normalizeApiBaseUrl('/api/')).toBe('/api')
    expect(normalizeApiBaseUrl('/api/kb-web/')).toBe('/api/kb-web')

    const modDefault = createKbModule()
    expect(Object.keys(modDefault.commands).sort()).toEqual(['getCard', 'search'])

    await modDefault.commands.getCard('32')
    expect(fetchMock).toHaveBeenCalledWith('/api/cards/32', expect.any(Object))

    const modMounted = createKbModule({ apiBaseUrl: '/api/kb-web/' })
    await modMounted.commands.search({ query: 'FakeIP', limit: 5 })
    expect(fetchMock).toHaveBeenCalledWith('/api/kb-web/search?q=FakeIP&limit=5', expect.any(Object))
  })

  it('rejects ssh:// and relative paths, normalizes /abs/path and calls PUT /config', async () => {
    const mod = createKbModule({ apiBaseUrl: '/api/kb-web' })
    renderModule(mod)

    const sidebar = screen.getByRole('region', { name: '知识卡邻域列表' })
    await within(sidebar).findByText('虚拟地址映射反查')

    fireEvent.click(screen.getByRole('button', { name: '切换知识库目录' }))
    const input = screen.getByLabelText('知识库位置 URI')

    // Reject ssh://
    fireEvent.change(input, { target: { value: 'ssh://nm105/srv/kb' } })
    fireEvent.click(screen.getByRole('button', { name: '绑定目录' }))
    await screen.findByText(/仅支持本机位置/)
    expect(fetchMock.mock.calls.some(([u, init]) => String(u).endsWith('/config') && init?.method === 'PUT')).toBe(false)

    // Reject relative path
    fireEvent.change(input, { target: { value: 'relative/kb' } })
    fireEvent.click(screen.getByRole('button', { name: '绑定目录' }))
    await screen.findByText(/不支持相对路径/)
    expect(fetchMock.mock.calls.some(([u, init]) => String(u).endsWith('/config') && init?.method === 'PUT')).toBe(false)

    // Accept /abs/path and normalize to file:///abs/path
    fireEvent.change(input, { target: { value: '/data/custom-kb/' } })
    fireEvent.click(screen.getByRole('button', { name: '绑定目录' }))

    await waitFor(() => {
      const putCall = fetchMock.mock.calls.find(
        ([u, init]) => String(u) === '/api/kb-web/config' && init?.method === 'PUT',
      )
      expect(putCall).toBeDefined()
      expect(JSON.parse(String(putCall![1]?.body))).toEqual({ locationUri: 'file:///data/custom-kb' })
    })
  })

  it('shows one-click init when initialized is false and triggers POST /init', async () => {
    let initializedState = false
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/cards') && method === 'GET') {
        return jsonResponse({
          locationUri: 'file:///tmp/empty-kb',
          initialized: initializedState,
          headSha: initializedState ? 'init1234' : null,
          cards: [],
          issueCounts: { error: 0, warn: 0 },
        })
      }
      if (url.endsWith('/init') && method === 'POST') {
        initializedState = true
        return jsonResponse({
          locationUri: 'file:///tmp/empty-kb',
          initialized: true,
          headSha: 'init1234',
        })
      }
      return jsonResponse({}, 404)
    })

    const mod = createKbModule({ apiBaseUrl: '/api' })
    renderModule(mod)

    const initButtons = await screen.findAllByRole('button', { name: '一键初始化知识库' })
    expect(initButtons.length).toBeGreaterThan(0)
    fireEvent.click(initButtons[0])

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/init', expect.objectContaining({ method: 'POST' }))
    })
    await screen.findByText('知识库暂无卡片')
  })

  it('clusters sidebar cards by root, dims superseded cards, and supports check badge & filtering', async () => {
    const mod = createKbModule({ apiBaseUrl: '/api' })
    renderModule(mod)

    const sidebar = screen.getByRole('region', { name: '知识卡邻域列表' })
    await within(sidebar).findByText('虚拟地址映射反查')

    // 32a is inside root 32 cluster and marked superseded
    const findRow = (id: string) =>
      Array.from(sidebar.querySelectorAll('[data-card-id]')).find(
        (el) => el.getAttribute('data-card-id') === id,
      ) ?? null

    const row32a = findRow('32a')
    expect(row32a).not.toBeNull()
    expect(row32a?.className).toContain('kb-row--superseded')
    expect(within(row32a as HTMLElement).getByText('已取代')).toBeTruthy()
    expect(within(row32a as HTMLElement).getByText(/同类/)).toBeTruthy()

    const row32A = findRow('32A')
    expect(row32A).not.toBeNull()
    expect(within(row32A as HTMLElement).getByText(/相邻/)).toBeTruthy()

    // Filter narrows list
    fireEvent.change(screen.getByLabelText('过滤卡片'), { target: { value: 'TTL' } })
    expect(findRow('32A')).not.toBeNull()
    expect(findRow('19')).toBeNull()

    // Click check badge to inspect GET /api/check
    fireEvent.click(screen.getByRole('button', { name: /校验 1 警告/ }))
    await screen.findByText('W_BODY_TOO_SHORT')
    expect(fetchMock).toHaveBeenCalledWith('/api/check', expect.any(Object))
  })

  it('supports panoramic reading and multi-hop jumps across congener, adjacent, refs, citedBy, wikilinks, and supersededBy', async () => {
    const mod = createKbModule({ apiBaseUrl: '/api' })
    renderModule(mod)

    const sidebar = screen.getByRole('region', { name: '知识卡邻域列表' })
    await within(sidebar).findByText('虚拟地址映射反查')
    fireEvent.click(within(sidebar).getByText('虚拟地址映射反查'))

    // Card 32 loaded with safe SVG (max 1) and sanitized XSS
    const article = await screen.findByRole('article', { name: '知识卡 32' })
    expect(within(article).getAllByText('FakeIP').length).toBeGreaterThanOrEqual(2)
    expect(article.querySelectorAll('.kb-card-body svg').length).toBe(1)
    expect(article.querySelector('script')).toBeNull()
    expect(article.querySelector('rect')?.getAttribute('onclick')).toBeNull()
    expect(article.querySelector('img')?.getAttribute('onerror')).toBeNull()
    expect(within(article).getByText(/已省略其余 1 张/)).toBeTruthy()

    // Code block [[99]] stayed plain code, body [[33]] became clickable wikilink
    expect(article.querySelector('[data-card-id="99"]')).toBeNull()
    const wikilink33 = article.querySelector('[data-card-id="33"]')
    expect(wikilink33).not.toBeNull()

    // Jump via wikilink [[33]]
    fireEvent.click(wikilink33!)
    await screen.findByRole('article', { name: '知识卡 33' })

    // Jump back to 32 via adjacent button
    const nav33 = screen.getByRole('navigation', { name: '隐含邻域导航' })
    fireEvent.click(within(nav33).getByRole('button', { name: /32\s*虚拟地址映射反查/ }))
    await screen.findByRole('article', { name: '知识卡 32' })

    // Jump to adjacent 32A
    const nav32 = screen.getByRole('navigation', { name: '隐含邻域导航' })
    fireEvent.click(within(nav32).getByRole('button', { name: /32A\s*客户端TTL缓存污染/ }))
    await screen.findByRole('article', { name: '知识卡 32A' })

    // Return to 32 via adjacent
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '隐含邻域导航' })).getByRole('button', {
        name: /32\s*虚拟地址映射反查/,
      }),
    )
    await screen.findByRole('article', { name: '知识卡 32' })

    // Jump via refs (19) and citedBy (45)
    const links32 = screen.getByRole('region', { name: '双向引文与代谢' })
    fireEvent.click(within(links32).getByRole('button', { name: /19\s*DNS报文拦截时序/ }))
    await screen.findByRole('article', { name: '知识卡 19' })

    const links19 = screen.getByRole('region', { name: '双向引文与代谢' })
    fireEvent.click(within(links19).getByRole('button', { name: /32\s*虚拟地址映射反查/ }))
    await screen.findByRole('article', { name: '知识卡 32' })

    fireEvent.click(
      within(screen.getByRole('region', { name: '双向引文与代谢' })).getByRole('button', {
        name: /45\s*双栈代理回退策略/,
      }),
    )
    await screen.findByRole('article', { name: '知识卡 45' })

    // Jump to 32, then to congener 32a, then follow supersededBy banner to 32B
    fireEvent.click(
      within(screen.getByRole('region', { name: '双向引文与代谢' })).getByRole('button', {
        name: /32\s*虚拟地址映射反查/,
      }),
    )
    await screen.findByRole('article', { name: '知识卡 32' })

    fireEvent.click(
      within(screen.getByRole('navigation', { name: '隐含邻域导航' })).getByRole('button', {
        name: /32a\s*移动端FakeIP缓存特例/,
      }),
    )
    await screen.findByRole('article', { name: '知识卡 32a' })

    fireEvent.click(screen.getByRole('button', { name: /查看新卡 \[\[32B\]\]/ }))
    await screen.findByRole('article', { name: '知识卡 32B' })
  })

  it('supports full-text search view and host.dispatchAgent delegation', async () => {
    const dispatchAgent = vi.fn(async () => ({
      target: 'pi',
      sessionId: 'sess-99',
      answer: '已开始延伸写卡',
    }))

    const mod = createKbModule({
      apiBaseUrl: '/api/kb-web',
      host: { dispatchAgent },
    })
    renderModule(mod)

    const sidebar = screen.getByRole('region', { name: '知识卡邻域列表' })
    await within(sidebar).findByText('虚拟地址映射反查')

    const searchInput = screen.getByLabelText('全文线索检索')
    fireEvent.change(searchInput, { target: { value: 'FakeIP' } })
    fireEvent.click(screen.getByRole('button', { name: '检索' }))

    await screen.findByText(/TTL 过长会导致 FakeIP 旧映射残留/)
    expect(fetchMock).toHaveBeenCalledWith('/api/kb-web/search?q=FakeIP&limit=10', expect.any(Object))

    const searchSection = screen.getByRole('region', { name: '全文线索检索结果' })
    fireEvent.click(within(searchSection).getByRole('button', { name: /32A\s*客户端TTL缓存污染/ }))
    await screen.findByRole('article', { name: '知识卡 32A' })

    const intentInput = screen.getByLabelText('委派意图说明')
    fireEvent.change(intentInput, { target: { value: '补充实验验证' } })
    fireEvent.click(screen.getByRole('button', { name: '委派 Agent' }))

    await waitFor(() => {
      expect(dispatchAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          target: 'pi',
          cwd: '/home/user/.ursi/kb',
          instruct: expect.stringContaining('[[32A]]'),
        }),
      )
    })
    await screen.findByText(/sess-99/)
  })

  it('sanitizes XSS vectors in renderSafeCardMarkdown while keeping valid SVG', () => {
    const res = renderSafeCardMarkdown(
      [
        '前文 [[12]]',
        '<script>window.pwn=1</script>',
        '<svg width="40" height="40"><foreignObject><div>bad</div></foreignObject><circle cx="20" cy="20" r="10" onload="alert(1)" /></svg>',
        '<a href="javascript:alert(1)">badlink</a>',
      ].join('\n'),
    )
    expect(res.hasSvg).toBe(true)
    expect(res.html).toContain('<circle')
    expect(res.html).not.toContain('<script')
    expect(res.html).not.toContain('foreignObject')
    expect(res.html).not.toContain('onload')
    expect(res.html).not.toContain('javascript:')
    expect(res.html).toContain('data-card-id="12"')
  })

  it('integrates host.listDir via DirCompleter dialog, supports collapsed sidebar rail, and copies card citation', async () => {
    const listDir = vi.fn(async (target: string) => ({
      location: { uri: `file://${target.startsWith('/') ? target : '/data/kb'}`, scheme: 'file' as const, device: null, path: target.startsWith('/') ? target : '/data/kb' },
      parent: null,
      entries: [{ name: 'notes' }],
    }))
    const writeText = vi.fn(async () => {})
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true })
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const mod = createKbModule({
      apiBaseUrl: '/api/kb-web',
      host: { listDir },
    })

    const Provider = mod.Provider!
    const Sidebar = mod.Sidebar
    const Workspace = mod.Workspace
    const expandFn = vi.fn()

    const { rerender } = render(
      <WorkspaceProvider>
        <Provider>
          <Sidebar collapsed={true} collapse={() => {}} expand={expandFn} />
          <Workspace />
        </Provider>
      </WorkspaceProvider>,
    )

    const railBtn = await screen.findByRole('button', { name: /知识库 · 卡片: 5/ })
    fireEvent.click(railBtn)
    expect(expandFn).toHaveBeenCalledTimes(1)

    rerender(
      <WorkspaceProvider>
        <Provider>
          <Sidebar collapsed={false} collapse={() => {}} expand={expandFn} />
          <Workspace />
        </Provider>
      </WorkspaceProvider>,
    )

    const sidebar = screen.getByRole('region', { name: '知识卡邻域列表' })
    await within(sidebar).findByText('虚拟地址映射反查')

    // Copy citation from card 32
    fireEvent.click(within(sidebar).getByText('虚拟地址映射反查'))
    await screen.findByRole('article', { name: '知识卡 32' })
    fireEvent.click(screen.getByRole('button', { name: '复制引用' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('[[32]] 虚拟地址映射反查')
    })

    // Open DirCompleter dialog and submit valid path
    fireEvent.click(screen.getByRole('button', { name: '切换知识库目录' }))
    const dialog = await screen.findByRole('dialog', { name: '切换本机知识库目录' })
    const pathInput = within(dialog).getByLabelText('目录路径')

    fireEvent.change(pathInput, { target: { value: 'ssh://remote/kb' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '绑定此知识库目录' }))
    await within(dialog).findByText(/仅支持本机位置/)

    fireEvent.change(pathInput, { target: { value: '/data/new-kb' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '绑定此知识库目录' }))

    await waitFor(() => {
      const putCall = fetchMock.mock.calls.find(
        ([u, init]) => String(u) === '/api/kb-web/config' && init?.method === 'PUT',
      )
      expect(putCall).toBeDefined()
      expect(JSON.parse(String(putCall![1]?.body))).toEqual({ locationUri: 'file:///data/new-kb' })
    })
  })

  it('creates a new card from UI via POST /commit, refreshes list, and navigates to the created card', async () => {
    const cardsList = [...CARD_LIST_FIXTURE.cards]
    const detailsMap: Record<string, CardDetailResponse> = { ...CARD_DETAILS }

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/cards') && method === 'GET') {
        return jsonResponse({
          locationUri: 'file:///tmp/kb',
          initialized: true,
          headSha: 'a1b2c3d4e5f6',
          cards: cardsList,
          issueCounts: { error: 0, warn: 1 },
        })
      }
      if (url.includes('/cards/') && method === 'GET') {
        const id = decodeURIComponent(url.split('/cards/')[1] ?? '')
        const detail = detailsMap[id]
        if (!detail) {
          return jsonResponse({ error: { code: 'E_CARD_NOT_FOUND', message: 'not found' } }, 404)
        }
        return jsonResponse(detail)
      }
      if (url.endsWith('/commit') && method === 'POST') {
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          ops: Array<{
            tempId?: string
            relation?: { kind: string; target: string }
            card: { title: string; body: string; cues: string[]; refs: string[] }
          }>
        }
        const op = payload.ops[0]
        cardsList.push({
          id: '46',
          root: 46,
          stem: '46',
          title: op.card.title,
          cues: op.card.cues,
          refs: op.card.refs,
          created: '2026-12-02',
          supersededBy: null,
        })
        detailsMap['46'] = {
          headSha: 'feedbeef0046',
          card: {
            id: '46',
            title: op.card.title,
            body: op.card.body,
            cues: op.card.cues,
            refs: op.card.refs,
            created: '2026-12-02',
            supersededBy: null,
          },
          congeners: [],
          adjacents: [],
          links: { refs: [], mentions: [], citedBy: [], supersededBy: null, supersedes: [] },
          issues: [],
        }
        return jsonResponse({
          status: 'committed',
          dryRun: false,
          headSha: 'feedbeef0046',
          assignedIds: { [op.tempId ?? '$c1']: '46' },
          issues: [],
        })
      }
      return jsonResponse({ error: { code: 'E_NOT_FOUND', message: `unexpected ${method} ${url}` } }, 404)
    })

    const mod = createKbModule({ apiBaseUrl: '/api/kb-web' })
    renderModule(mod)

    const sidebar = screen.getByRole('region', { name: '知识卡邻域列表' })
    await within(sidebar).findByText('虚拟地址映射反查')

    fireEvent.click(screen.getAllByRole('button', { name: '新建卡片' })[0])
    const dialog = await screen.findByRole('dialog', { name: '新建知识卡片' })

    fireEvent.change(within(dialog).getByLabelText('卡片标题'), {
      target: { value: '本地缓存失效判定' },
    })
    fireEvent.change(within(dialog).getByLabelText('检索线索'), {
      target: { value: '缓存, TTL，失效' },
    })
    fireEvent.change(within(dialog).getByLabelText('前序引用'), {
      target: { value: '32, 19' },
    })
    fireEvent.change(within(dialog).getByLabelText('卡片正文'), {
      target: { value: '当 TTL 归零且无刷新锁时直接触发回源校验。' },
    })

    fireEvent.click(within(dialog).getByRole('button', { name: '创建卡片' }))

    await waitFor(() => {
      const commitCall = fetchMock.mock.calls.find(
        ([u, init]) => String(u) === '/api/kb-web/commit' && init?.method === 'POST',
      )
      expect(commitCall).toBeDefined()
      expect(JSON.parse(String(commitCall![1]?.body))).toEqual({
        baseSha: 'a1b2c3d4e5f6',
        author: 'user:web',
        rationale: '新建卡片：本地缓存失效判定',
        ops: [
          {
            op: 'create_card',
            tempId: '$c1',
            card: {
              title: '本地缓存失效判定',
              cues: ['缓存', 'TTL', '失效'],
              refs: ['32', '19'],
              body: '当 TTL 归零且无刷新锁时直接触发回源校验。',
            },
          },
        ],
      })
    })

    await screen.findByRole('article', { name: '知识卡 46' })
    await within(sidebar).findByText('本地缓存失效判定')
  })

  it('defaults relation to selected card and displays commit validation issues on 409', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/cards') && method === 'GET') {
        return jsonResponse({
          locationUri: 'file:///tmp/kb',
          initialized: true,
          headSha: 'a1b2c3d4e5f6',
          cards: CARD_LIST_FIXTURE.cards,
          issueCounts: { error: 0, warn: 1 },
        })
      }
      if (url.includes('/cards/') && method === 'GET') {
        const id = decodeURIComponent(url.split('/cards/')[1] ?? '')
        return jsonResponse(CARD_DETAILS[id])
      }
      if (url.endsWith('/commit') && method === 'POST') {
        return jsonResponse(
          {
            error: {
              code: 'E_VALIDATION_FAILED',
              message: '校验未通过',
              issues: [
                {
                  level: 'error',
                  code: 'E_BODY_TOO_SHORT',
                  target: '$c1',
                  message: '正文过短',
                  hint: '补充上下文边界条件',
                },
              ],
            },
          },
          409,
        )
      }
      return jsonResponse({ error: { code: 'E_NOT_FOUND', message: 'not found' } }, 404)
    })

    const mod = createKbModule({ apiBaseUrl: '/api/kb-web' })
    renderModule(mod)

    const sidebar = screen.getByRole('region', { name: '知识卡邻域列表' })
    await within(sidebar).findByText('虚拟地址映射反查')
    fireEvent.click(within(sidebar).getByText('虚拟地址映射反查'))
    await screen.findByRole('article', { name: '知识卡 32' })

    fireEvent.click(screen.getAllByRole('button', { name: '新建卡片' })[0])
    const dialog = await screen.findByRole('dialog', { name: '新建知识卡片' })

    expect((within(dialog).getByLabelText('归属位置') as HTMLSelectElement).value).toBe('adjacent')
    expect((within(dialog).getByLabelText('关联目标卡片') as HTMLSelectElement).value).toBe('32')

    fireEvent.change(within(dialog).getByLabelText('卡片标题'), { target: { value: '短卡测试' } })
    fireEvent.change(within(dialog).getByLabelText('卡片正文'), { target: { value: '太短了' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '创建卡片' }))

    await within(dialog).findByText('校验未通过')
    await within(dialog).findByText('正文过短')
    expect((within(dialog).getByLabelText('卡片标题') as HTMLInputElement).value).toBe('短卡测试')
  })
})
