import { useMemo } from 'react'
import { createFlowClient } from './api'
import { ExternalRunViewer } from './components/ExternalRunViewer'
import { FlowSidebar } from './components/FlowSidebar'
import { FlowWorkspace } from './components/FlowWorkspace'
import { FlowProvider } from './store'
import { version } from '../package.json'

/** 独立入口：不依赖外壳，按同样的侧边栏 + 工作区两块布局渲染；支持 embed=1 嵌入只读运行视图。 */
export default function App({ apiBaseUrl = 'api' }: { apiBaseUrl?: string }) {
  const embedParams = useMemo(() => {
    const qs = new URLSearchParams(window.location.search)
    if (qs.get('embed') !== '1') return null
    const runtimeDir = qs.get('runtimeDir') ?? ''
    const runId = qs.get('runId') ?? ''
    if (!runtimeDir || !runId) return null
    return {
      runtimeDir,
      runId,
      sessionDir: qs.get('sessionDir') || undefined,
      logDir: qs.get('logDir') || undefined,
      flowFile: qs.get('flowFile') || undefined,
    }
  }, [])

  const client = useMemo(() => createFlowClient(apiBaseUrl), [apiBaseUrl])

  if (embedParams) {
    return (
      <div className="flow-standalone is-embed">
        <ExternalRunViewer apiBaseUrl={apiBaseUrl} {...embedParams} />
      </div>
    )
  }

  return (
    <FlowProvider client={client}>
      <div className="flow-standalone">
        <aside className="flow-standalone-side">
          <FlowSidebar collapsed={false} collapse={() => {}} expand={() => {}} />
        </aside>
        <main className="flow-standalone-main">
          <FlowWorkspace />
        </main>
        <footer className="flow-standalone-version">flow-web v{version}</footer>
      </div>
    </FlowProvider>
  )
}
