import {
  formatA11yTree,
  getAccessibleName,
  getControlValue,
  getImplicitRole,
  INTERACTIVE_ROLES,
  isElementVisible,
} from './snapshot.ts'
import {
  ToolBridgeError,
  type DispatchHandler,
  type DomBridge,
  type FindMatch,
  type FindOptions,
  type PresentSvgOptions,
  type PresentSvgResult,
  type ReadResult,
  type ScrollOptions,
  type SnapshotOptions,
  type SnapshotResult,
  type SvgArtifactVersion,
  type WaitOptions,
} from './types.ts'
import {
  createSvgIdGenerator,
  createSvgGallery,
  sanitizeSvgId,
  sanitizeSvgTitle,
  validateSvg,
  type SvgGallery,
} from './svg-gallery.ts'

export interface CreateDomBridgeOptions {
  root?: Element | Document
  dispatchers?: Record<string, DispatchHandler>
  svgGallery?: SvgGallery
  defaultMaxDepth?: number
  defaultMaxItemsPerGroup?: number
}

function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value')
  if (descriptor?.set) {
    descriptor.set.call(el, value)
  } else {
    el.value = value
  }
}

/**
 * 主线程 DOM 桥接器：
 * - MutationObserver 仅做惰性脏标记，不实时扫描；
 * - ref 强校验 isConnected + disabled，失效时返回 STALE_REF；
 * - fill 使用原生原型 setter + input/change 事件，兼容 React 受控组件。
 */
export function createDomBridge(options: CreateDomBridgeOptions = {}): DomBridge {
  const rootNode = options.root ?? document
  const doc = rootNode instanceof Document ? rootNode : rootNode.ownerDocument
  const dispatchers = options.dispatchers ?? {}
  const svgGallery = options.svgGallery ?? createSvgGallery()
  const nextAutoSvgId = createSvgIdGenerator()
  const defaultMaxDepth = options.defaultMaxDepth ?? 10
  const defaultMaxItemsPerGroup = options.defaultMaxItemsPerGroup ?? 40

  let version = 0
  let refCounter = 0
  let refMap = new Map<string, Element>()
  let lastSnapshot: SnapshotResult | null = null
  let dirty = true

  const observer =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          dirty = true
        })
      : null

  const observeTarget = rootNode instanceof Document ? rootNode.body : rootNode
  if (observer && observeTarget) {
    observer.observe(observeTarget, {
      childList: true,
      subtree: true,
      attributes: true,
    })
  }

  const nextRefId = () => {
    refCounter += 1
    return `r${refCounter}`
  }

  const resolveScopeRoot = (scope?: string): Element => {
    const base = rootNode instanceof Document ? rootNode.body : rootNode
    if (!scope || !scope.trim()) {
      const openDialog = base.querySelector('[role="dialog"], dialog[open]')
      if (openDialog && isElementVisible(openDialog)) return openDialog
      return base
    }
    const trimmed = scope.trim()
    if (trimmed === 'dialog') {
      const dialog = base.querySelector('[role="dialog"], dialog[open]')
      if (!dialog) throw new ToolBridgeError('NOT_FOUND', '当前没有打开的对话框')
      return dialog
    }
    const bySelector =
      trimmed.startsWith('#') || trimmed.startsWith('.') || trimmed.startsWith('[')
        ? base.querySelector(trimmed)
        : null
    if (bySelector) return bySelector

    const byRoleOrLabel = Array.from(
      base.querySelectorAll('[role], main, nav, aside, header, section, form, article'),
    ).find((el) => {
      const role = getImplicitRole(el)
      const name = getAccessibleName(el, doc)
      return role === trimmed || name === trimmed || name.includes(trimmed)
    })
    if (byRoleOrLabel) return byRoleOrLabel

    throw new ToolBridgeError('NOT_FOUND', `未找到指定区域: ${scope}`)
  }

  const getValidElement = (ref: string): Element => {
    const el = refMap.get(ref)
    if (!el || !el.isConnected) {
      throw new ToolBridgeError('STALE_REF', `引用 ${ref} 已失效，请重新执行 snapshot 或 find`)
    }
    return el
  }

  return {
    async snapshot(opts: SnapshotOptions = {}): Promise<SnapshotResult> {
      if (!dirty && lastSnapshot && !opts.scope && opts.maxDepth === undefined) {
        return lastSnapshot
      }

      const target = resolveScopeRoot(opts.scope)
      version += 1
      refCounter = 0
      refMap = new Map()

      const text = formatA11yTree(target, {
        doc,
        refMap,
        nextRefId,
        maxDepth: opts.maxDepth ?? defaultMaxDepth,
        maxItemsPerGroup: opts.maxItemsPerGroup ?? defaultMaxItemsPerGroup,
      })

      const result: SnapshotResult = {
        version,
        text,
        refCount: refMap.size,
      }
      if (!opts.scope) {
        lastSnapshot = result
        dirty = false
      }
      return result
    },

    async find(opts: FindOptions): Promise<FindMatch[]> {
      const target = resolveScopeRoot(opts.scope)
      const limit = opts.limit ?? 20
      const matches: FindMatch[] = []
      const roleFilter = opts.role?.trim().toLowerCase()
      const nameFilter = opts.name?.trim().toLowerCase()
      const textFilter = opts.text?.trim().toLowerCase()

      const walker = doc.createTreeWalker(target, NodeFilter.SHOW_ELEMENT)
      let current: Node | null = walker.currentNode
      while (current && matches.length < limit) {
        if (current instanceof Element && isElementVisible(current)) {
          const role = getImplicitRole(current) ?? ''
          const name = getAccessibleName(current, doc)
          const rawText = current.textContent?.replace(/\s+/g, ' ').trim() ?? ''

          const roleOk = !roleFilter || role.toLowerCase() === roleFilter
          const nameOk = !nameFilter || name.toLowerCase().includes(nameFilter)
          const textOk =
            !textFilter ||
            rawText.toLowerCase().includes(textFilter) ||
            name.toLowerCase().includes(textFilter)

          if (roleOk && nameOk && textOk && (role || name)) {
            const ref = nextRefId()
            refMap.set(ref, current)
            const val = getControlValue(current)
            matches.push({
              ref,
              role: role || current.tagName.toLowerCase(),
              name,
              ...(val !== undefined ? { value: val } : {}),
              ...((current as HTMLButtonElement).disabled ? { disabled: true } : {}),
            })
          }
        }
        current = walker.nextNode()
      }

      return matches
    },

    async read(ref: string): Promise<ReadResult> {
      const el = getValidElement(ref)
      const role = getImplicitRole(el) ?? el.tagName.toLowerCase()
      const name = getAccessibleName(el, doc)

      if (el instanceof HTMLSelectElement) {
        return {
          ref,
          role,
          name,
          text: el.selectedOptions[0]?.textContent?.trim() ?? '',
          value: el.value,
          options: Array.from(el.options).map((o) => ({
            value: o.value,
            label: o.textContent?.trim() ?? o.value,
            selected: o.selected,
          })),
        }
      }

      if (el instanceof HTMLInputElement) {
        const val = el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value
        return { ref, role, name, text: String(val), value: val }
      }

      if (el instanceof HTMLTextAreaElement) {
        return { ref, role, name, text: el.value, value: el.value }
      }

      return {
        ref,
        role,
        name,
        text: el.textContent?.replace(/\s+/g, ' ').trim() ?? '',
      }
    },

    async fill(ref: string, value: string | boolean) {
      const el = getValidElement(ref)
      if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
        throw new ToolBridgeError('UNSUPPORTED_CONTROL', `控件 ${ref} 当前处于禁用状态`)
      }

      if (el instanceof HTMLInputElement) {
        if (el.type === 'checkbox' || el.type === 'radio') {
          const targetChecked = typeof value === 'boolean' ? value : value === 'true'
          if (el.checked !== targetChecked) {
            el.click()
          }
          return { ok: true, value: el.checked }
        }
        const str = String(value)
        setNativeInputValue(el, str)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return { ok: true, value: str }
      }

      if (el instanceof HTMLTextAreaElement) {
        const str = String(value)
        setNativeInputValue(el, str)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return { ok: true, value: str }
      }

      if (el instanceof HTMLSelectElement) {
        const str = String(value)
        const matched = Array.from(el.options).find(
          (o) => o.value === str || o.textContent?.trim() === str,
        )
        if (!matched) {
          throw new ToolBridgeError('INVALID_ARGS', `选项中不存在: ${str}`)
        }
        setNativeInputValue(el, matched.value)
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return { ok: true, value: matched.value }
      }

      throw new ToolBridgeError(
        'UNSUPPORTED_CONTROL',
        `节点 ${ref} (${el.tagName.toLowerCase()}) 不支持 fill，仅支持表单控件`,
      )
    },

    async click(ref: string) {
      const el = getValidElement(ref)
      if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
        throw new ToolBridgeError('UNSUPPORTED_CONTROL', `控件 ${ref} 当前处于禁用状态`)
      }
      if (el instanceof HTMLElement) {
        el.click()
      } else {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      }
      dirty = true
      return { ok: true, message: `已点击 ${getAccessibleName(el, doc) || ref}` }
    },

    async scroll(opts: ScrollOptions) {
      const el = opts.ref ? getValidElement(opts.ref) : doc.documentElement
      const delta = opts.direction === 'up' ? -400 : opts.direction === 'down' ? 400 : 0
      if (typeof (el as HTMLElement).scrollTo === 'function') {
        if (opts.direction === 'top') {
          ;(el as HTMLElement).scrollTo({ top: 0 })
        } else if (opts.direction === 'bottom') {
          ;(el as HTMLElement).scrollTo({ top: el.scrollHeight })
        } else {
          ;(el as HTMLElement).scrollBy?.({ top: delta })
        }
      }
      return { ok: true }
    },

    async wait(opts: WaitOptions) {
      const timeoutMs = opts.timeoutMs ?? 5000
      const start = Date.now()

      const isSatisfied = (): boolean => {
        const base = rootNode instanceof Document ? rootNode.body : rootNode
        if (opts.idle) {
          if (base.querySelector('[aria-busy="true"]')) return false
        }
        if (opts.role || opts.name || opts.text) {
          const all = Array.from(base.querySelectorAll('*'))
          return all.some((el) => {
            if (!isElementVisible(el)) return false
            const role = getImplicitRole(el) ?? ''
            const name = getAccessibleName(el, doc)
            const txt = el.textContent ?? ''
            if (opts.role && role !== opts.role) return false
            if (opts.name && !name.includes(opts.name)) return false
            if (opts.text && !txt.includes(opts.text)) return false
            return true
          })
        }
        return true
      }

      while (!isSatisfied()) {
        if (Date.now() - start >= timeoutMs) {
          throw new ToolBridgeError('TIMEOUT', `等待超时（${timeoutMs}ms）`)
        }
        await new Promise((r) => setTimeout(r, 30))
      }
      return { ok: true }
    },

    async dispatch(action: string, args: Record<string, unknown>) {
      const handler = dispatchers[action]
      if (!handler) {
        throw new ToolBridgeError('UNAUTHORIZED_ACTION', `未授权或未注册的动作: ${action}`)
      }
      return await handler(args)
    },

    async presentSvg(opts: PresentSvgOptions): Promise<PresentSvgResult> {
      const svg = typeof opts.svg === 'string' ? opts.svg : ''
      if (!svg.trim()) {
        throw new ToolBridgeError('INVALID_ARGS', 'svg 参数必须是包含完整 <svg>…</svg> 的字符串')
      }
      const { width, height } = validateSvg(svg)
      const artifactId = opts.id !== undefined ? sanitizeSvgId(opts.id) : nextAutoSvgId()
      const history = svgGallery.get(artifactId)
      const version = (history.length > 0 ? history[history.length - 1].version : 0) + 1

      const title = sanitizeSvgTitle(opts.title)
      const note = typeof opts.note === 'string' && opts.note.trim() ? opts.note.trim() : undefined
      const artifact: SvgArtifactVersion = {
        artifactId,
        version,
        svg,
        ...(title ? { title } : {}),
        ...(note ? { note } : {}),
        width,
        height,
        bytes: svg.length,
        timestamp: Date.now(),
      }
      const totalVersions = svgGallery.add(artifact)
      return {
        ok: true,
        artifactId,
        version,
        width,
        height,
        bytes: artifact.bytes,
        totalVersions,
      }
    },

    dispose() {
      observer?.disconnect()
      refMap.clear()
      lastSnapshot = null
    },
  }
}

export { INTERACTIVE_ROLES }
