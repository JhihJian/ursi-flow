import markdownit from 'markdown-it'
import { baseKeymap, toggleMark } from 'prosemirror-commands'
import { history, redo, undo } from 'prosemirror-history'
import { InputRule, inputRules, wrappingInputRule, textblockTypeInputRule } from 'prosemirror-inputrules'
import { keymap } from 'prosemirror-keymap'
import { MarkdownParser, MarkdownSerializer, MarkdownSerializerState, defaultMarkdownSerializer } from 'prosemirror-markdown'
import { Schema, type DOMOutputSpec, type MarkType, type Node as ProseNode } from 'prosemirror-model'
import { schema as basicSchema } from 'prosemirror-schema-basic'
import { addListNodes, liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list'
import { EditorState, Plugin } from 'prosemirror-state'
import { EditorView, type NodeView } from 'prosemirror-view'
import { renderTexToSvg } from './latex.ts'
import { isMermaidParams, renderMermaidToSvg } from './mermaid.ts'

/**
 * 所见即所得的 Markdown 编辑器，做法对齐 prosemirror.net/examples/markdown（todo-web 同款）：
 * markdown-it 负责解析、prosemirror-markdown 负责序列化，编辑区直接显示渲染结果。
 */

/**
 * GFM 表格节点：table > table_row > (table_cell | table_header)。
 * 单元格内容为块级（同 basicSchema 限制），prosemirror-example-tables 的精简版。
 */
const tableNodesSpec = {
  table: {
    content: 'table_row+',
    tableRole: 'table',
    isolating: true,
    group: 'block',
    parseDOM: [{ tag: 'table' }],
    toDOM(): DOMOutputSpec {
      return ['table', ['tbody', 0]]
    },
  },
  table_row: {
    content: '(table_cell | table_header)*',
    tableRole: 'row',
    parseDOM: [{ tag: 'tr' }],
    toDOM(): DOMOutputSpec {
      return ['tr', 0]
    },
  },
  table_cell: {
    content: 'inline*',
    tableRole: 'cell',
    attrs: { colspan: { default: 1 }, rowspan: { default: 1 }, colwidth: { default: null } },
    isolating: true,
    parseDOM: [
      { tag: 'td', getAttrs: (dom: Element) => cellAttrsOf(dom) },
      { tag: 'th', getAttrs: (dom: Element) => cellAttrsOf(dom) },
    ],
    toDOM(): DOMOutputSpec {
      return ['td', 0]
    },
  },
  table_header: {
    content: 'inline*',
    tableRole: 'header_cell',
    attrs: { colspan: { default: 1 }, rowspan: { default: 1 }, colwidth: { default: null } },
    isolating: true,
    parseDOM: [{ tag: 'th', getAttrs: (dom: Element) => cellAttrsOf(dom) }],
    toDOM(): DOMOutputSpec {
      return ['th', 0]
    },
  },
}

const mathNodesSpec = {
  math_inline: {
    group: 'inline',
    inline: true,
    atom: true,
    attrs: { tex: { default: '' } },
    parseDOM: [
      {
        tag: 'span[data-math-inline]',
        getAttrs: (dom: Element) => ({ tex: dom.getAttribute('data-math-inline') ?? '' }),
      },
    ],
    toDOM(node: ProseNode): DOMOutputSpec {
      return ['span', { class: 'wsx-md-math-inline', 'data-math-inline': node.attrs.tex as string }]
    },
  },
  math_block: {
    group: 'block',
    atom: true,
    attrs: { tex: { default: '' } },
    parseDOM: [
      {
        tag: 'div[data-math-block]',
        getAttrs: (dom: Element) => ({ tex: dom.getAttribute('data-math-block') ?? '' }),
      },
    ],
    toDOM(node: ProseNode): DOMOutputSpec {
      return ['div', { class: 'wsx-md-math-block', 'data-math-block': node.attrs.tex as string }]
    },
  },
}

export const markdownSchema = new Schema({
  nodes: addListNodes(
    basicSchema.spec.nodes
      .append(tableNodesSpec)
      .append(mathNodesSpec)
      .update('code_block', {
        ...basicSchema.spec.nodes.get('code_block'),
        attrs: { params: { default: '' } },
        parseDOM: [
          {
            tag: 'pre',
            preserveWhitespace: 'full',
            getAttrs: (dom: Element) => ({ params: dom.getAttribute('data-params') ?? '' }),
          },
        ],
        toDOM(node: ProseNode): DOMOutputSpec {
          const params = String(node.attrs.params ?? '')
          return params ? ['pre', { 'data-params': params }, ['code', 0]] : ['pre', ['code', 0]]
        },
      })
      .update('doc', { content: 'block+' }),
    'paragraph block*',
    'block',
  ),
  marks: basicSchema.spec.marks,
})


function cellAttrsOf(dom: Element): Record<string, number | readonly number[] | null> {
  const width = dom.getAttribute('data-colwidth')
  return {
    colspan: Number(dom.getAttribute('colspan') || 1),
    rowspan: Number(dom.getAttribute('rowspan') || 1),
    colwidth: width && /^\d+(,\d+)*$/.test(width) ? width.split(',').map((n: string) => Number(n)) : null,
  }
}

/** markdown-it 开启 GFM table 后产生 table/thead/tbody/tr/th/td 的 open/close token：
 *  键名不带 _open 后缀（prosemirror-markdown 会自动派生），纯结构层（thead/tbody）标记忽略。 */
const tableTokenHandlers: Record<string, unknown> = {
  table: { block: 'table' },
  thead: { ignore: true },
  tbody: { ignore: true },
  tr: { block: 'table_row' },
  th: { block: 'table_header' },
  td: { block: 'table_cell' },
}

/** markdown-it 轻量 LaTeX 插件：解析行内 `$...$` 与块级 `$$...$$`。 */
function markdownItLatex(md: ReturnType<typeof markdownit>): void {
  md.inline.ruler.after('escape', 'math_inline', (state, silent) => {
    const start = state.pos
    if (state.src[start] !== '$') return false
    if (state.src[start + 1] === '$') return false

    const nextChar = state.src[start + 1]
    if (!nextChar || nextChar === ' ' || nextChar === '\t' || nextChar === '\n') return false

    let pos = start + 1
    while (pos < state.posMax) {
      if (state.src[pos] === '\\') {
        pos += 2
        continue
      }
      if (state.src[pos] === '$') {
        const prevChar = state.src[pos - 1]
        if (pos > start + 1 && prevChar !== ' ' && prevChar !== '\t' && prevChar !== '\n') {
          if (!silent) {
            const token = state.push('math_inline', 'math', 0)
            token.content = state.src.slice(start + 1, pos)
          }
          state.pos = pos + 1
          return true
        }
      }
      if (state.src[pos] === '\n') return false
      pos++
    }
    return false
  })

  md.block.ruler.after('fence', 'math_block', (state, startLine, endLine, silent) => {
    let pos = state.bMarks[startLine]! + state.tShift[startLine]!
    let max = state.eMarks[startLine]!
    if (pos + 2 > max || state.src.slice(pos, pos + 2) !== '$$') return false

    const firstRest = state.src.slice(pos + 2, max).trim()
    // 单行块公式：$$ ... $$
    if (firstRest.endsWith('$$') && firstRest.length >= 2) {
      if (silent) return true
      const token = state.push('math_block', 'math', 0)
      token.content = firstRest.slice(0, -2).trim()
      token.map = [startLine, startLine + 1]
      state.line = startLine + 1
      return true
    }

    let nextLine = startLine + 1
    let found = false
    while (nextLine < endLine) {
      pos = state.bMarks[nextLine]! + state.tShift[nextLine]!
      max = state.eMarks[nextLine]!
      if (state.src.slice(pos, max).trim() === '$$') {
        found = true
        break
      }
      nextLine++
    }
    if (!found) return false
    if (silent) return true

    const lines: string[] = []
    if (firstRest) lines.push(firstRest)
    for (let i = startLine + 1; i < nextLine; i++) {
      lines.push(state.src.slice(state.bMarks[i]!, state.eMarks[i]!))
    }
    const token = state.push('math_block', 'math', 0)
    token.content = lines.join('\n').trim()
    token.map = [startLine, nextLine + 1]
    state.line = nextLine + 1
    return true
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })
}

const mdParser = markdownit('commonmark', { html: false, linkify: true }).enable('table')
markdownItLatex(mdParser)

export const parser = new MarkdownParser(
  markdownSchema,
  mdParser,
  {
    ...tableTokenHandlers,
    math_inline: { node: 'math_inline', getAttrs: (token) => ({ tex: token.content }), noCloseToken: true },
    math_block: { node: 'math_block', getAttrs: (token) => ({ tex: token.content }), noCloseToken: true },
    blockquote: { block: 'blockquote' },
    paragraph: { block: 'paragraph' },
    list_item: { block: 'list_item' },
    bullet_list: { block: 'bullet_list' },
    ordered_list: { block: 'ordered_list', getAttrs: (token) => ({ order: Number(token.attrGet('start')) || 1 }) },
    heading: { block: 'heading', getAttrs: (token) => ({ level: Number(token.tag.slice(1)) }) },
    code_block: { block: 'code_block', noCloseToken: true },
    fence: {
      block: 'code_block',
      getAttrs: (token) => ({ params: token.info || '' }),
      noCloseToken: true,
    },
    hr: { node: 'horizontal_rule' },
    image: {
      node: 'image',
      getAttrs: (token) => ({
        src: token.attrGet('src'),
        title: token.attrGet('title') || null,
        alt: token.children?.[0]?.content || null,
      }),
    },
    hardbreak: { node: 'hard_break' },
    em: { mark: 'em' },
    strong: { mark: 'strong' },
    link: {
      mark: 'link',
      getAttrs: (token) => ({ href: token.attrGet('href'), title: token.attrGet('title') || null }),
    },
    code_inline: { mark: 'code', noCloseToken: true },
  },
)

const serializerNodes = {
  ...defaultMarkdownSerializer.nodes,
  table(state: MarkdownSerializerState, node: ProseNode) {
      // GFM 管道表：首行为表头，第二行固定分隔行，之后每行一条记录。
      // 逐单元格用 renderInline 序列化到临时 state（保留行内标记并转义管道符），再对齐拼行。
      const rows = [...node.children] as ProseNode[]
      const cellTexts = rows.map((row) => [...row.children].map((cell) => renderCellToText(cell)))
      const widths = cellTexts.reduce((acc, cells) => {
        cells.forEach((text, index) => { acc[index] = Math.max(acc[index] ?? 3, text.length) })
        return acc
      }, [] as number[])
      const line = (cells: string[]): string => `| ${cells.map((text, index) => text.padEnd(widths[index])).join(' | ')} |`
      const [head, ...body] = cellTexts
      state.write(
        `${line(head)}\n${`| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`}\n${body.map((cells) => line(cells)).join('\n')}`,
      )
      state.closeBlock(node)
    },
  table_row() {},
  table_cell(state: MarkdownSerializerState, node: ProseNode) {
    // 兜底：仅在 cell 未被 table() 直接处理时使用。
    state.renderInline(node)
  },
  table_header(state: MarkdownSerializerState, node: ProseNode) {
    state.renderInline(node)
  },
  math_inline(state: MarkdownSerializerState, node: ProseNode) {
    state.write(`$${String(node.attrs.tex ?? '')}$`)
  },
  math_block(state: MarkdownSerializerState, node: ProseNode) {
    state.write(`$$\n${String(node.attrs.tex ?? '')}\n$$`)
    state.closeBlock(node)
  },
  bullet_list(state: MarkdownSerializerState, node: ProseNode) {
      state.renderList(node, '  ', () => '- ')
    },
    ordered_list(state: MarkdownSerializerState, node: ProseNode) {
      const start = node.attrs.order || 1
      const maxWidth = String(start + node.childCount - 1).length
      const space = state.repeat(' ', maxWidth + 2)
      state.renderList(node, space, (index) => {
        const number = String(start + index)
        return state.repeat(' ', maxWidth - number.length) + number + '. '
      })
  },
}

const serializerMarks = defaultMarkdownSerializer.marks

export const serializer = new MarkdownSerializer(
  // 管道符是 GFM 表格的结构字符，序列化时必须转义，否则单元格内容会破坏表格结构。
  serializerNodes,
  serializerMarks,
  { tightLists: true, escapeExtraCharacters: /\|/g } as never,
)

/** 把单元格渲染成单行 markdown 文本（含行内标记，管道符转义），用于表格对齐拼行。 */
function renderCellToText(cell: ProseNode): string {
  // MarkdownSerializerState 的构造器与 out 未在类型里导出，但运行时稳定可用，这里局部断言。
  type StateCtor = new (
    nodes: never,
    marks: never,
    options: { tightLists?: boolean; escapeExtraCharacters?: RegExp },
  ) => MarkdownSerializerState & { out: string }
  const StateCtor = MarkdownSerializerState as unknown as StateCtor
  const state = new StateCtor(serializerNodes as never, serializerMarks as never, {
    tightLists: true,
    escapeExtraCharacters: /\|/g,
  })
  state.renderInline(cell)
  return state.out.replace(/[\n|]/g, (ch: string) => (ch === '|' ? '\\|' : ' ')).trim()
}

/**
 * 行内语法快捷输入：输入 `**加粗**`、`*斜体*`、`` `代码` `` 后自动去掉标记并套用样式。
 * `marker` 是标记符长度，加粗是两个字符。
 */
function markInputRule(regexp: RegExp, markType: MarkType, marker: number): InputRule {
  return new InputRule(regexp, (state, match, start) => {
    const inner = match[1]
    if (!inner) return null
    const from = start + match[0].indexOf(inner)
    const to = from + inner.length
    const tr = state.tr
    tr.delete(to - marker, to)
    tr.delete(from, from + marker)
    tr.addMark(from, to - marker * 2, markType.create())
    tr.removeStoredMark(markType)
    return tr
  })
}

function blockInputRules(schema: Schema): InputRule[] {
  return [
    textblockTypeInputRule(/^(#{1,6})\s$/, schema.nodes.heading, (match) => ({
      level: match[1].length,
    })),
    wrappingInputRule(/^\s*>\s$/, schema.nodes.blockquote),
    wrappingInputRule(/^([-+*])\s$/, schema.nodes.bullet_list),
    wrappingInputRule(
      /^(\d+)\.\s$/,
      schema.nodes.ordered_list,
      (match) => ({ order: Number(match[1]) }),
      (match, node) => node.childCount + (node.attrs.order as number) === Number(match[1]),
    ),
    textblockTypeInputRule(/^```$/, schema.nodes.code_block),
    wrappingInputRule(/^(?:---|\*\*\*|___)\s$/, schema.nodes.horizontal_rule),
  ]
}

function buildPlugins(schema: Schema): Plugin[] {
  return [
    inputRules({
      rules: [
        ...blockInputRules(schema),
        // 前置允许非单词字符，中文标点后面直接写 **加粗** 也能生效。
        markInputRule(/(?:^|[^\w*])(\*\*[^*]+\*\*)$/, schema.marks.strong, 2),
        markInputRule(/(?:^|[^\w*])(\*[^*]+\*)$/, schema.marks.em, 1),
        markInputRule(/(?:^|[^\w`])(`[^`]+`)$/, schema.marks.code, 1),
        new InputRule(/(?:^|\s)\$([^$\n]+)\$$/, (state, match, start, end) => {
          const tex = match[1]?.trim()
          if (!tex) return null
          const prefixLen = match[0].startsWith('$') ? 0 : 1
          return state.tr.replaceWith(start + prefixLen, end, schema.nodes.math_inline.create({ tex }))
        }),
        new InputRule(/^\$\$\s$/, (state, _match, start, end) =>
          state.tr.replaceWith(start, end, schema.nodes.math_block.create({ tex: '' })),
        ),
      ],
    }),
    keymap({
      'Mod-b': toggleMark(schema.marks.strong),
      'Mod-i': toggleMark(schema.marks.em),
      'Mod-`': toggleMark(schema.marks.code),
      Enter: splitListItem(schema.nodes.list_item),
      Tab: sinkListItem(schema.nodes.list_item),
      'Shift-Tab': liftListItem(schema.nodes.list_item),
    }),
    keymap({ 'Mod-z': undo, 'Shift-Mod-z': redo, 'Mod-y': redo }),
    history(),
    keymap(baseKeymap),
  ]
}

class MathNodeView implements NodeView {
  dom: HTMLElement
  private node: ProseNode
  private view: EditorView
  private getPos: () => number | undefined
  private display: boolean
  private editing = false
  private destroyed = false
  private renderToken = 0

  constructor(node: ProseNode, view: EditorView, getPos: () => number | undefined, display: boolean) {
    this.node = node
    this.view = view
    this.getPos = getPos
    this.display = display
    this.dom = document.createElement(display ? 'div' : 'span')
    this.dom.className = display ? 'wsx-md-math-block' : 'wsx-md-math-inline'
    this.dom.setAttribute(display ? 'data-math-block' : 'data-math-inline', String(node.attrs.tex ?? ''))
    this.renderDisplay()
    this.dom.addEventListener('click', (event) => {
      event.stopPropagation()
      if (!this.editing) this.enterEdit()
    })
  }

  private renderDisplay(): void {
    this.editing = false
    const token = ++this.renderToken
    const tex = String(this.node.attrs.tex ?? '')
    if (!tex.trim()) {
      this.dom.innerHTML = ''
      const fallback = document.createElement('code')
      fallback.className = 'wsx-md-math-error'
      fallback.textContent = this.display ? '$$ ... $$' : '$ ... $'
      fallback.title = 'LaTeX 渲染失败：空公式'
      this.dom.appendChild(fallback)
      return
    }

    if (!this.dom.querySelector('.wsx-md-math-svg')) {
      this.dom.innerHTML = ''
      const loading = document.createElement('code')
      loading.className = 'wsx-md-math-loading'
      loading.textContent = tex
      this.dom.appendChild(loading)
    }

    void renderTexToSvg(tex, this.display).then((rendered) => {
      if (this.destroyed || this.editing || token !== this.renderToken) return
      this.dom.innerHTML = ''
      if (rendered.ok) {
        const box = document.createElement(this.display ? 'div' : 'span')
        box.className = 'wsx-md-math-svg'
        box.innerHTML = rendered.svg
        box.title = tex
        this.dom.appendChild(box)
      } else {
        const fallback = document.createElement('code')
        fallback.className = 'wsx-md-math-error'
        fallback.textContent = tex || (this.display ? '$$ ... $$' : '$ ... $')
        fallback.title = `LaTeX 渲染失败：${rendered.error}`
        this.dom.appendChild(fallback)
      }
    })
  }

  private enterEdit(): void {
    this.editing = true
    this.renderToken++
    this.dom.innerHTML = ''
    const initial = String(this.node.attrs.tex ?? '')
    const input = document.createElement(this.display ? 'textarea' : 'input')
    input.className = 'wsx-md-math-input'
    input.value = initial
    input.placeholder = this.display ? '输入 LaTeX 块公式（Ctrl/Cmd+Enter 确认）' : '输入 LaTeX 公式（Enter 确认）'
    if (input instanceof HTMLTextAreaElement) {
      input.rows = Math.max(2, initial.split('\n').length)
    }

    const commit = (save: boolean): void => {
      if (!this.editing) return
      const nextTex = input.value.trim()
      this.editing = false
      const pos = this.getPos()
      if (save && pos !== undefined && nextTex !== initial) {
        const tr = this.view.state.tr.setNodeMarkup(pos, undefined, { tex: nextTex })
        this.view.dispatch(tr)
      } else {
        this.renderDisplay()
      }
      this.view.focus()
    }

    input.addEventListener('blur', () => commit(true))
    input.addEventListener('keydown', (rawEvent) => {
      const event = rawEvent as KeyboardEvent
      if (event.key === 'Escape') {
        event.preventDefault()
        commit(false)
      } else if (event.key === 'Enter' && (!this.display || event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        commit(true)
      }
    })

    this.dom.appendChild(input)
    input.focus()
    input.select()
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) return false
    this.node = node
    this.dom.setAttribute(this.display ? 'data-math-block' : 'data-math-inline', String(node.attrs.tex ?? ''))
    if (!this.editing) this.renderDisplay()
    return true
  }

  destroy(): void {
    this.destroyed = true
    this.renderToken++
  }

  stopEvent(): boolean {
    return this.editing
  }

  ignoreMutation(): boolean {
    return true
  }
}

class MermaidCodeBlockNodeView implements NodeView {
  dom: HTMLElement
  private node: ProseNode
  private view: EditorView
  private getPos: () => number | undefined
  private editing = false
  private destroyed = false
  private renderToken = 0
  private lastRenderedCode: string | null = null

  constructor(node: ProseNode, view: EditorView, getPos: () => number | undefined) {
    this.node = node
    this.view = view
    this.getPos = getPos
    this.dom = document.createElement('div')
    this.dom.className = 'wsx-md-mermaid-block'
    this.dom.setAttribute('data-mermaid-block', '')
    this.renderDisplay()
    this.dom.addEventListener('click', (event) => {
      event.stopPropagation()
      if (!this.editing) this.enterEdit()
    })
  }

  private renderDisplay(): void {
    this.editing = false
    const code = this.node.textContent
    const token = ++this.renderToken
    this.lastRenderedCode = code

    if (!code.trim()) {
      this.dom.innerHTML = ''
      const empty = document.createElement('code')
      empty.className = 'wsx-md-mermaid-placeholder'
      empty.textContent = '```mermaid ... ```（点击编辑）'
      this.dom.appendChild(empty)
      return
    }

    if (!this.dom.querySelector('.wsx-md-mermaid-svg')) {
      this.dom.innerHTML = ''
      const loading = document.createElement('div')
      loading.className = 'wsx-md-mermaid-loading'
      loading.textContent = 'Mermaid 渲染中…'
      this.dom.appendChild(loading)
    }

    void renderMermaidToSvg(code).then((rendered) => {
      if (this.destroyed || this.editing || token !== this.renderToken) return
      this.dom.innerHTML = ''
      if (rendered.ok) {
        const box = document.createElement('div')
        box.className = 'wsx-md-mermaid-svg'
        box.innerHTML = rendered.svg
        box.title = '点击编辑 Mermaid 源码'
        this.dom.appendChild(box)
      } else {
        const err = document.createElement('div')
        err.className = 'wsx-md-mermaid-error'
        err.textContent = `Mermaid 渲染失败：${rendered.error}`
        const pre = document.createElement('pre')
        const fallback = document.createElement('code')
        fallback.textContent = code
        pre.appendChild(fallback)
        this.dom.appendChild(err)
        this.dom.appendChild(pre)
      }
    })
  }

  private enterEdit(): void {
    this.editing = true
    this.renderToken++
    this.dom.innerHTML = ''
    const initial = this.node.textContent
    const input = document.createElement('textarea')
    input.className = 'wsx-md-mermaid-input'
    input.value = initial
    input.placeholder = '输入 Mermaid 图表源码（如 flowchart LR），Ctrl/Cmd+Enter 确认'
    input.rows = Math.max(4, initial.split('\n').length + 1)

    const commit = (save: boolean): void => {
      if (!this.editing) return
      const nextCode = input.value.replace(/\r\n/g, '\n')
      this.editing = false
      const pos = this.getPos()
      if (save && pos !== undefined && nextCode !== initial) {
        const from = pos + 1
        const to = pos + 1 + this.node.content.size
        const tr = nextCode.length > 0
          ? this.view.state.tr.replaceWith(from, to, this.view.state.schema.text(nextCode))
          : this.view.state.tr.delete(from, to)
        this.view.dispatch(tr)
      } else {
        this.renderDisplay()
      }
      this.view.focus()
    }

    input.addEventListener('blur', () => commit(true))
    input.addEventListener('keydown', (rawEvent) => {
      const event = rawEvent as KeyboardEvent
      if (event.key === 'Escape') {
        event.preventDefault()
        commit(false)
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        commit(true)
      }
    })

    this.dom.appendChild(input)
    input.focus()
    input.select()
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type || !isMermaidParams(node.attrs.params)) return false
    const codeChanged = node.textContent !== this.lastRenderedCode
    this.node = node
    if (!this.editing && codeChanged) this.renderDisplay()
    return true
  }

  stopEvent(): boolean {
    return this.editing
  }

  ignoreMutation(): boolean {
    return true
  }

  destroy(): void {
    this.destroyed = true
    this.renderToken++
  }
}

function createPlainCodeBlockNodeView(initialNode: ProseNode): NodeView {
  const pre = document.createElement('pre')
  const code = document.createElement('code')
  const syncParams = (node: ProseNode): void => {
    const params = String(node.attrs.params ?? '').trim()
    if (params) pre.setAttribute('data-params', params)
    else pre.removeAttribute('data-params')
  }
  syncParams(initialNode)
  pre.appendChild(code)
  return {
    dom: pre,
    contentDOM: code,
    update(node: ProseNode): boolean {
      if (node.type !== initialNode.type || isMermaidParams(node.attrs.params)) return false
      syncParams(node)
      return true
    },
  }
}

/**
 * 将 Markdown 图片链接解析为可访问的 URL：
 * - 外链、协议相对与 data/blob 等 URI 原样返回；
 * - 相对路径与根相对路径结合当前文档目录解析为 workspace 内的 segments，再交给 resolveImageUrl。
 */
export function resolveMarkdownImageSrc(
  rawSrc: string,
  baseDir: readonly string[] = [],
  resolveImageUrl?: (path: string[]) => string,
): string {
  const src = rawSrc.trim()
  if (!src || !resolveImageUrl) return rawSrc
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(src) || src.startsWith('//')) return rawSrc

  const suffixIndex = src.search(/[?#]/)
  const pathPart = suffixIndex >= 0 ? src.slice(0, suffixIndex) : src
  const suffix = suffixIndex >= 0 ? src.slice(suffixIndex) : ''
  if (!pathPart) return rawSrc

  const isRootRelative = pathPart.startsWith('/')
  const segments = isRootRelative ? [] : [...baseDir]
  for (const rawSeg of pathPart.split('/')) {
    if (!rawSeg || rawSeg === '.') continue
    let seg: string
    try {
      seg = decodeURIComponent(rawSeg)
    } catch {
      seg = rawSeg
    }
    if (seg === '..') {
      if (segments.length === 0) return rawSrc
      segments.pop()
      continue
    }
    segments.push(seg)
  }

  if (segments.length === 0) return rawSrc
  return `${resolveImageUrl(segments)}${suffix}`
}

class ImageNodeView implements NodeView {
  dom: HTMLElement
  private node: ProseNode
  private baseDir: readonly string[]
  private resolveImageUrl?: (path: string[]) => string
  private renderedKey = ''

  constructor(
    node: ProseNode,
    baseDir: readonly string[],
    resolveImageUrl?: (path: string[]) => string,
  ) {
    this.node = node
    this.baseDir = baseDir
    this.resolveImageUrl = resolveImageUrl
    this.dom = document.createElement('span')
    this.dom.className = 'wsx-md-image'
    this.render()
  }

  private render(): void {
    const rawSrc = String(this.node.attrs.src ?? '')
    const alt = this.node.attrs.alt == null ? '' : String(this.node.attrs.alt)
    const title = this.node.attrs.title == null ? '' : String(this.node.attrs.title)
    const resolvedSrc = resolveMarkdownImageSrc(rawSrc, this.baseDir, this.resolveImageUrl)
    const nextKey = JSON.stringify([resolvedSrc, alt, title])
    if (nextKey === this.renderedKey) return
    this.renderedKey = nextKey

    this.dom.innerHTML = ''
    this.dom.setAttribute('data-md-src', rawSrc)

    const img = document.createElement('img')
    img.src = resolvedSrc
    img.alt = alt
    if (title) img.title = title
    img.addEventListener('error', () => {
      if (!this.dom.contains(img)) return
      this.dom.innerHTML = ''
      const fallback = document.createElement('span')
      fallback.className = 'wsx-md-image-error'
      fallback.textContent = `图片加载失败：${alt || rawSrc}`
      fallback.title = rawSrc
      this.dom.appendChild(fallback)
    })
    this.dom.appendChild(img)
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) return false
    this.node = node
    this.render()
    return true
  }

  ignoreMutation(): boolean {
    return true
  }
}

export function createEditorView(
  host: HTMLElement,
  options: {
    value: string
    onChange: (markdown: string) => void
    baseDir?: readonly string[]
    resolveImageUrl?: (path: string[]) => string
  },
): EditorView {
  const baseDir = options.baseDir ?? []
  const view = new EditorView(host, {
    state: EditorState.create({
      doc: parser.parse(options.value),
      plugins: buildPlugins(markdownSchema),
    }),
    nodeViews: {
      image: (node) => new ImageNodeView(node, baseDir, options.resolveImageUrl),
      math_inline: (node, editorView, getPos) => new MathNodeView(node, editorView, getPos, false),
      math_block: (node, editorView, getPos) => new MathNodeView(node, editorView, getPos, true),
      code_block: (node, editorView, getPos) => (
        isMermaidParams(node.attrs.params)
          ? new MermaidCodeBlockNodeView(node, editorView, getPos)
          : createPlainCodeBlockNodeView(node)
      ),
    },
    dispatchTransaction(transaction) {
      const next = view.state.apply(transaction)
      view.updateState(next)
      if (transaction.docChanged) options.onChange(serializer.serialize(next.doc))
    },
  })
  return view
}
