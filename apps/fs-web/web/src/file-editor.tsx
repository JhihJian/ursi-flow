import Editor, { loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import CssWorker from 'monaco-editor/language/css/css.worker.js?worker'
import HtmlWorker from 'monaco-editor/language/html/html.worker.js?worker'
import JsonWorker from 'monaco-editor/language/json/json.worker.js?worker'
import TsWorker from 'monaco-editor/language/typescript/ts.worker.js?worker'

// 契约：编辑器必须本地打包，禁 CDN（内网不可达）。
loader.config({ monaco })

// Vite 会把 worker 打成独立 chunk；MonacoEnvironment 同步实例化对应 Worker。
self.MonacoEnvironment = {
  getWorker(_workerId, label) {
    if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker()
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker()
    if (label === 'typescript' || label === 'javascript') return new TsWorker()
    if (label === 'json') return new JsonWorker()
    return new EditorWorker()
  },
}

export interface FileEditorProps {
  value: string
  onChange: (value: string) => void
  pathLabel: string
}

/** 文件编辑器：Monaco 本地包，只渲染已读入的文本。 */
export default function FileEditor({ value, onChange, pathLabel }: FileEditorProps) {
  const language = languageOf(pathLabel)
  return (
    <Editor
      value={value}
      language={language}
      theme="vs"
      onChange={(next) => onChange(next ?? '')}
      options={{
        minimap: { enabled: false },
        fontSize: 13,
        tabSize: 2,
        wordWrap: 'on',
        scrollBeyondLastLine: false,
        automaticLayout: true,
      }}
    />
  )
}

function languageOf(name: string): string | undefined {
  const ext = name.split('.').pop()?.toLowerCase()
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    json: 'json',
    md: 'markdown',
    css: 'css',
    html: 'html',
    sh: 'shell',
    py: 'python',
    rs: 'rust',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'ini',
  }
  return map[ext ?? '']
}
