import { createRoot } from 'react-dom/client'
import App from './App'
import '@ursi/sidebar/style.css'
import './module.css'
import './standalone.css'
import { createTmuxController } from './tmux-context'

const container = document.getElementById('root')
if (!container) throw new Error('缺少 #root 挂载点。')

// 独立入口自建 controller：API 走同源 /api（vite 代理到 tmux-web）。
const controller = createTmuxController({ apiBaseUrl: '/api' })

/**
 * 从别的页面带着目标进来：`?device=nm105&cwd=/srv/app` 直接在该目录开终端。
 * 设备清单在 Provider 挂载后拉取，这里等清单到了再开，避免为一个还没登记的名字发请求。
 */
const params = new URLSearchParams(window.location.search)
const device = params.get('device')
const cwd = params.get('cwd')
if (device) {
  const open = () => {
    const store = controller.store
    if (store.getState().devices.length === 0) {
      void store.getState().loadDevices().then(() => {
        if (store.getState().devices.some((item) => item.name === device)) store.getState().openTerminal(device, null, cwd ?? undefined)
      })
    } else {
      store.getState().openTerminal(device, null, cwd ?? undefined)
    }
  }
  setTimeout(open, 0)
}

createRoot(container).render(<App controller={controller} />)
