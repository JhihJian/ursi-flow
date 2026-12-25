/**
 * Excalidraw 场景 JSON 校验与规范化器。
 *
 * 借鉴社区 Excalidraw Skill 规范：允许 Agent 只写核心几何与语义字段，
 * 由工具自动补全 Excalidraw 运行时必需字段、双向绑定关系并做静态布局检查。
 */

import { compileLatexToSvg } from './latex.mjs'

const VALID_TYPES = new Set([
  'rectangle',
  'ellipse',
  'diamond',
  'arrow',
  'line',
  'text',
  'freedraw',
  'image',
  'frame',
  'formula',
])

const LINEAR_TYPES = new Set(['arrow', 'line'])
const CONTAINER_TYPES = new Set(['rectangle', 'ellipse', 'diamond'])

let seq = 0
function nextId(prefix = 'el') {
  seq += 1
  return `${prefix}_${Date.now().toString(36)}_${seq}`
}

function hashSeed(str) {
  let h = 2166136261
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return Math.abs(h) || 1
}

function normalizeBoundList(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => item && typeof item.id === 'string' && typeof item.type === 'string')
}

function addBoundRef(map, targetId, ref) {
  if (!targetId) return
  let list = map.get(targetId)
  if (!list) {
    list = []
    map.set(targetId, list)
  }
  if (!list.some((item) => item.id === ref.id && item.type === ref.type)) {
    list.push(ref)
  }
}

function estimateTextSize(text, fontSize) {
  const lines = String(text ?? '').split('\n')
  const maxChars = lines.reduce((max, line) => {
    let widthUnits = 0
    for (const ch of line) widthUnits += ch.charCodeAt(0) > 127 ? 1.8 : 1
    return Math.max(max, widthUnits)
  }, 1)
  const width = Math.max(12, Math.ceil(maxChars * fontSize * 0.6))
  const height = Math.max(fontSize * 1.25, Math.ceil(lines.length * fontSize * 1.25))
  return { width, height }
}

/**
 * 解析、补全并校验 Excalidraw 场景 JSON。
 * 返回 `{ sceneText, scene, elementCount, errors, warnings }`。
 */
export function normalizeAndValidateScene(rawInput) {
  const errors = []
  const warnings = []

  let parsed
  if (typeof rawInput === 'string') {
    try {
      parsed = JSON.parse(rawInput)
    } catch (error) {
      return {
        sceneText: '',
        scene: null,
        elementCount: 0,
        errors: [`场景 JSON 解析失败：${error.message}`],
        warnings,
      }
    }
  } else if (rawInput && typeof rawInput === 'object') {
    parsed = structuredClone(rawInput)
  } else {
    return {
      sceneText: '',
      scene: null,
      elementCount: 0,
      errors: ['场景必须是 JSON 对象或数组'],
      warnings,
    }
  }

  const rawElements = Array.isArray(parsed) ? parsed : parsed.elements
  if (!Array.isArray(rawElements)) {
    return {
      sceneText: '',
      scene: null,
      elementCount: 0,
      errors: ['场景缺少 elements 数组'],
      warnings,
    }
  }

  const now = Date.now()
  const elements = []
  const byId = new Map()
  const baseObj = Array.isArray(parsed) ? {} : parsed
  const files =
    baseObj.files && typeof baseObj.files === 'object' ? { ...baseObj.files } : {}

  for (let index = 0; index < rawElements.length; index += 1) {
    const item = rawElements[index]
    if (!item || typeof item !== 'object') {
      errors.push(`elements[${index}] 必须是对象`)
      continue
    }
    if (!VALID_TYPES.has(item.type)) {
      errors.push(`elements[${index}] 不支持的类型：${String(item.type)}`)
      continue
    }

    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : nextId(item.type)
    if (byId.has(id)) {
      errors.push(`elements[${index}] 存在重复 id：${id}`)
      continue
    }

    const x = typeof item.x === 'number' && Number.isFinite(item.x) ? item.x : 0
    const y = typeof item.y === 'number' && Number.isFinite(item.y) ? item.y : 0

    let width = typeof item.width === 'number' && Number.isFinite(item.width) ? item.width : undefined
    let height =
      typeof item.height === 'number' && Number.isFinite(item.height) ? item.height : undefined

    const base = {
      id,
      type: item.type,
      x,
      y,
      width: width ?? 160,
      height: height ?? 80,
      angle: typeof item.angle === 'number' ? item.angle : 0,
      strokeColor: typeof item.strokeColor === 'string' ? item.strokeColor : '#1e1e1e',
      backgroundColor: typeof item.backgroundColor === 'string' ? item.backgroundColor : 'transparent',
      fillStyle: typeof item.fillStyle === 'string' ? item.fillStyle : 'solid',
      strokeWidth: typeof item.strokeWidth === 'number' ? item.strokeWidth : 2,
      strokeStyle: typeof item.strokeStyle === 'string' ? item.strokeStyle : 'solid',
      roughness: typeof item.roughness === 'number' ? item.roughness : 1,
      opacity: typeof item.opacity === 'number' ? item.opacity : 100,
      groupIds: Array.isArray(item.groupIds) ? item.groupIds : [],
      frameId: item.frameId ?? null,
      roundness:
        item.roundness !== undefined
          ? item.roundness
          : item.type === 'rectangle'
            ? { type: 3 }
            : LINEAR_TYPES.has(item.type)
              ? { type: 2 }
              : null,
      seed: typeof item.seed === 'number' ? item.seed : hashSeed(id),
      version: typeof item.version === 'number' ? item.version : 1,
      versionNonce: typeof item.versionNonce === 'number' ? item.versionNonce : hashSeed(`${id}_v`),
      isDeleted: Boolean(item.isDeleted),
      boundElements: normalizeBoundList(item.boundElements),
      updated: typeof item.updated === 'number' ? item.updated : now,
      link: item.link ?? null,
      locked: Boolean(item.locked),
    }

    if (item.customData && typeof item.customData === 'object') {
      base.customData = item.customData
    }

    if (item.type === 'text') {
      const text = typeof item.text === 'string' ? item.text : ''
      if (!text.trim() && !base.isDeleted) {
        warnings.push(`文本元素 ${id} 内容为空`)
      }
      const fontSize = typeof item.fontSize === 'number' && item.fontSize > 0 ? item.fontSize : 16
      const estimated = estimateTextSize(text, fontSize)
      base.text = text
      base.fontSize = fontSize
      base.fontFamily = typeof item.fontFamily === 'number' ? item.fontFamily : 5
      base.textAlign = typeof item.textAlign === 'string' ? item.textAlign : item.containerId ? 'center' : 'left'
      base.verticalAlign =
        typeof item.verticalAlign === 'string' ? item.verticalAlign : item.containerId ? 'middle' : 'top'
      base.containerId = typeof item.containerId === 'string' ? item.containerId : null
      base.originalText = typeof item.originalText === 'string' ? item.originalText : text
      base.autoResize = item.autoResize !== undefined ? Boolean(item.autoResize) : true
      base.lineHeight = typeof item.lineHeight === 'number' ? item.lineHeight : 1.25
      if (width === undefined) base.width = estimated.width
      if (height === undefined) base.height = estimated.height
    } else if (LINEAR_TYPES.has(item.type)) {
      const points = Array.isArray(item.points) && item.points.length >= 2 ? item.points : [[0, 0], [base.width, 0]]
      for (const pt of points) {
        if (!Array.isArray(pt) || pt.length < 2 || typeof pt[0] !== 'number' || typeof pt[1] !== 'number') {
          errors.push(`线性元素 ${id} 的 points 必须是 [dx, dy] 数字对数组`)
          break
        }
      }
      const xs = points.map((p) => p[0] ?? 0)
      const ys = points.map((p) => p[1] ?? 0)
      base.points = points
      base.width = Math.max(1, Math.max(...xs) - Math.min(...xs))
      base.height = Math.max(1, Math.max(...ys) - Math.min(...ys))
      base.startBinding = item.startBinding ?? null
      base.endBinding = item.endBinding ?? null
      base.startArrowhead = item.startArrowhead ?? null
      base.endArrowhead = item.endArrowhead !== undefined ? item.endArrowhead : item.type === 'arrow' ? 'arrow' : null
      base.elbowed = Boolean(item.elbowed)
    } else if (item.type === 'frame') {
      base.name = typeof item.name === 'string' ? item.name : null
    } else if (item.type === 'formula') {
      try {
        const compiled = compileLatexToSvg(item.latex, {
          display: item.display,
          exToPx: item.exToPx,
          color: item.color ?? item.strokeColor,
        })
        const fileId =
          typeof item.fileId === 'string' && item.fileId.trim()
            ? item.fileId.trim()
            : `formula_${id}`
        files[fileId] = {
          id: fileId,
          mimeType: compiled.mimeType,
          dataURL: compiled.dataUrl,
          created: now,
          lastRetrieved: now,
        }
        base.type = 'image'
        base.fileId = fileId
        base.status = 'saved'
        base.scale = [1, 1]
        base.roundness = null
        base.strokeColor = 'transparent'
        base.backgroundColor = 'transparent'
        base.width = width ?? compiled.width
        base.height = height ?? compiled.height
        base.customData = { ...(base.customData ?? {}), latex: compiled.latex }
      } catch (error) {
        errors.push(`公式 ${id} 编译失败：${error.message}`)
        continue
      }
    }

    elements.push(base)
    byId.set(id, base)
  }

  // 校验并同步绑定关系（containerId、startBinding、endBinding）
  const boundRefs = new Map()
  for (const el of elements) {
    if (el.isDeleted) continue
    if (el.type === 'text' && el.containerId) {
      const container = byId.get(el.containerId)
      if (!container || container.isDeleted) {
        errors.push(`文本 ${el.id} 引用的 containerId=${el.containerId} 不存在`)
      } else {
        if (!CONTAINER_TYPES.has(container.type) && !LINEAR_TYPES.has(container.type)) {
          warnings.push(`文本 ${el.id} 绑定到非容器类型 ${container.type}`)
        }
        addBoundRef(boundRefs, container.id, { id: el.id, type: 'text' })
        // 自动将容器内未显式定位的文本居中对齐到容器内
        if (CONTAINER_TYPES.has(container.type)) {
          const pad = 12
          const availW = Math.max(20, container.width - pad * 2)
          if (el.width > availW) {
            warnings.push(`文本 ${el.id} 宽度(${el.width})超出容器 ${container.id} 可用宽度(${availW})`)
          }
          el.x = container.x + (container.width - Math.min(el.width, availW)) / 2
          el.y = container.y + (container.height - el.height) / 2
        }
      }
    }
    if (LINEAR_TYPES.has(el.type)) {
      for (const side of ['startBinding', 'endBinding']) {
        const binding = el[side]
        if (binding && typeof binding === 'object') {
          const target = byId.get(binding.elementId)
          if (!target || target.isDeleted) {
            errors.push(`连线 ${el.id} 的 ${side}.elementId=${binding.elementId} 不存在`)
          } else {
            addBoundRef(boundRefs, target.id, { id: el.id, type: el.type })
          }
        }
      }
    }
  }

  for (const el of elements) {
    const refs = boundRefs.get(el.id)
    if (refs) {
      for (const ref of refs) {
        if (!el.boundElements.some((b) => b.id === ref.id && b.type === ref.type)) {
          el.boundElements.push(ref)
        }
      }
    }
  }

  const elementCount = elements.filter((el) => !el.isDeleted).length
  const scene = {
    type: 'excalidraw',
    version: typeof baseObj.version === 'number' ? baseObj.version : 2,
    source: typeof baseObj.source === 'string' ? baseObj.source : 'ursi-draw-cli',
    elements,
    appState: {
      viewBackgroundColor: '#ffffff',
      gridSize: null,
      ...(baseObj.appState && typeof baseObj.appState === 'object' ? baseObj.appState : {}),
    },
    files,
  }

  return {
    sceneText: JSON.stringify(scene),
    scene,
    elementCount,
    errors,
    warnings,
  }
}
