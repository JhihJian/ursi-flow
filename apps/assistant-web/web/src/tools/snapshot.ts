export const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'tab',
  'menuitem',
  'switch',
  'slider',
])

const LANDMARK_ROLES = new Set([
  'banner',
  'navigation',
  'main',
  'complementary',
  'region',
  'search',
  'form',
  'dialog',
  'article',
  'toolbar',
  'tablist',
  'tabpanel',
  'status',
  'alert',
  'group',
  'list',
  'table',
])

export function getImplicitRole(el: Element): string | null {
  const explicit = el.getAttribute('role')?.trim()
  if (explicit) return explicit

  const tag = el.tagName.toLowerCase()
  switch (tag) {
    case 'button':
      return 'button'
    case 'a':
      return el.hasAttribute('href') ? 'link' : null
    case 'select':
      return 'combobox'
    case 'textarea':
      return 'textbox'
    case 'input': {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase()
      if (type === 'hidden') return null
      if (type === 'search') return 'searchbox'
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button'
      return 'textbox'
    }
    case 'dialog':
      return 'dialog'
    case 'nav':
      return 'navigation'
    case 'main':
      return 'main'
    case 'aside':
      return 'complementary'
    case 'header':
      return 'banner'
    case 'article':
      return 'article'
    case 'table':
      return 'table'
    case 'ul':
    case 'ol':
      return 'list'
    case 'li':
      return 'listitem'
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      return 'heading'
    case 'section':
      return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : null
    case 'form':
      return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'form' : null
    default:
      return null
  }
}

export function isElementVisible(el: Element): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return false
  if (el.hasAttribute('hidden')) return false

  const htmlEl = el as HTMLElement
  if (htmlEl.style?.display === 'none' || htmlEl.style?.visibility === 'hidden') {
    return false
  }

  // 优先使用浏览器原生 checkVisibility，避免布局抖动
  const withCheck = el as Element & {
    checkVisibility?: (opts?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) => boolean
  }
  if (typeof withCheck.checkVisibility === 'function') {
    return withCheck.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  }
  return true
}

export function getAccessibleName(el: Element, doc: Document): string {
  const ariaLabel = el.getAttribute('aria-label')?.trim()
  if (ariaLabel) return ariaLabel

  const labelledBy = el.getAttribute('aria-labelledby')?.trim()
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => doc.getElementById(id)?.textContent?.trim() ?? '')
      .filter(Boolean)
    if (parts.length > 0) return parts.join(' ')
  }

  const tag = el.tagName.toLowerCase()
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    const id = el.getAttribute('id')
    if (id) {
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(id)
          : id.replace(/["\\]/g, '\\$&')
      const label = doc.querySelector(`label[for="${escaped}"]`)
      const text = label?.textContent?.trim()
      if (text) return text
    }
    const parentLabel = el.closest('label')
    if (parentLabel) {
      const text = parentLabel.textContent?.trim()
      if (text) return text
    }
    const placeholder = el.getAttribute('placeholder')?.trim()
    if (placeholder) return placeholder
  }

  const title = el.getAttribute('title')?.trim()
  const textContent = el.textContent?.replace(/\s+/g, ' ').trim() ?? ''
  if (textContent && (tag === 'button' || tag === 'a' || tag === 'option' || /^h[1-6]$/.test(tag) || el.getAttribute('role') === 'tab')) {
    return textContent.slice(0, 120)
  }

  return title || textContent.slice(0, 120)
}

export function getControlValue(el: Element): string | undefined {
  if (el instanceof HTMLInputElement) {
    if (el.type === 'checkbox' || el.type === 'radio') {
      return el.checked ? 'checked' : 'unchecked'
    }
    return el.value
  }
  if (el instanceof HTMLTextAreaElement) return el.value
  if (el instanceof HTMLSelectElement) {
    return el.selectedOptions[0]?.textContent?.trim() ?? el.value
  }
  return undefined
}

export interface ScanContext {
  doc: Document
  refMap: Map<string, Element>
  nextRefId: () => string
  maxDepth: number
  maxItemsPerGroup: number
}

export function formatA11yTree(root: Element, ctx: ScanContext): string {
  const lines: string[] = []

  const visit = (el: Element, depth: number) => {
    if (depth > ctx.maxDepth) return
    if (!isElementVisible(el)) return

    const role = getImplicitRole(el)
    const isInteractive = role !== null && INTERACTIVE_ROLES.has(role)
    const isNotable = role !== null && (isInteractive || LANDMARK_ROLES.has(role) || role === 'heading')

    let nextDepth = depth
    if (isNotable && role) {
      const name = getAccessibleName(el, ctx.doc)
      const indent = '  '.repeat(depth)
      const attrs: string[] = []

      if (isInteractive) {
        const ref = ctx.nextRefId()
        ctx.refMap.set(ref, el)
        attrs.push(`ref=${ref}`)
      }
      if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
        attrs.push('disabled')
      }
      if (el.getAttribute('aria-selected') === 'true') attrs.push('selected')
      if (el.getAttribute('aria-expanded') !== null) {
        attrs.push(`expanded=${el.getAttribute('aria-expanded')}`)
      }
      if (el.getAttribute('aria-invalid') === 'true') attrs.push('invalid')
      if (el.hasAttribute('required')) attrs.push('required')

      const val = getControlValue(el)
      const valStr = val !== undefined && val !== '' ? ` = ${JSON.stringify(val.slice(0, 80))}` : ''
      const nameStr = name ? ` ${JSON.stringify(name)}` : ''
      const attrStr = attrs.length > 0 ? ` [${attrs.join(', ')}]` : ''

      lines.push(`${indent}- ${role}${nameStr}${valStr}${attrStr}`)
      nextDepth = depth + 1
    }

    const children = Array.from(el.children)
    const limit = ctx.maxItemsPerGroup
    const visibleLimit = Math.min(children.length, limit)
    for (let i = 0; i < visibleLimit; i += 1) {
      visit(children[i], nextDepth)
    }
    if (children.length > limit) {
      const indent = '  '.repeat(nextDepth)
      lines.push(`${indent}- ... 还有 ${children.length - limit} 项（请用 find 检索）`)
    }
  }

  visit(root, 0)
  return lines.join('\n')
}
