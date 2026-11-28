import { createRoot } from 'react-dom/client'
import { FsWebStandalone } from './src/standalone.tsx'
import type { FsHostBindings } from './src/tree-store.ts'
import '@ursi/sidebar/style.css'
import './src/standalone.css'
import './src/module.css'

/** fs-web 独立预览入口：vite 以本目录为 root，多页输入指向这里。 */

/**
 * 独立预览没有工作区外壳与组合根，「在此打开终端」落到 tmux-web 的独立站点：新标签页打开并带上设备与目录。
 * 两个独立站点都由 vite 托管，端口由 TMUX_WEB_PREVIEW 指定（默认 5193）。
 */
const tmuxPreview = process.env.TMUX_WEB_PREVIEW ?? 'http://127.0.0.1:5193'
const host: FsHostBindings = {
  openTerminal: async ({ device, cwd }) => {
    const url = `${tmuxPreview}/?device=${encodeURIComponent(device)}&cwd=${encodeURIComponent(cwd)}`
    window.open(url, '_blank', 'noopener')
  },
}

const Standalone = FsWebStandalone({ host })
const container = document.getElementById('root')
if (!container) throw new Error('缺少 #root 挂载点。')
createRoot(container).render(<Standalone />)
