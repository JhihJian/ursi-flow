import { useEffect, useRef } from 'react'
import type { EditorView } from 'prosemirror-view'
import { createEditorView } from './markdown-editor.ts'

interface MarkdownEditorProps {
  /** 初始 Markdown；value 后续变化由编辑器自身维护，不外部受控。 */
  value: string
  onChange: (markdown: string) => void
  /** 当前文档所在目录（workspace 内相对路径段），用于解析图片相对链接。 */
  baseDir?: readonly string[]
  /** 将 workspace 内相对路径段映射为可直接加载的图片 URL。 */
  resolveImageUrl?: (path: string[]) => string
}

/** 把 ProseMirror 视图包成挂载时创建、卸载时销毁的 React 组件（todo-web 同款）。 */
export default function MarkdownEditor({ value, onChange, baseDir, resolveImageUrl }: MarkdownEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const resolveImageUrlRef = useRef(resolveImageUrl)
  resolveImageUrlRef.current = resolveImageUrl

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const view: EditorView = createEditorView(host, {
      value,
      onChange: (markdown) => onChangeRef.current(markdown),
      baseDir,
      resolveImageUrl: resolveImageUrlRef.current
        ? (segments) => resolveImageUrlRef.current!(segments)
        : undefined,
    })
    return () => view.destroy()
    // 只在挂载时创建视图；切换文件由外层 key 重挂载。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return <div className="wsx-md-editor" ref={hostRef} />
}
