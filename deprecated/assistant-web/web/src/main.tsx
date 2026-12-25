import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import { createAssistantModule, type ModuleCapability } from './module.tsx'

const capabilities: ModuleCapability[] = [
  {
    moduleId: 'kb-web',
    selectionKindPrefix: 'kb.',
    skills: [
      {
        id: 'kb-create-card',
        title: '新建原子知识卡',
        content: '先确认归属关系（standalone / adjacent / congener），再填写标题与正文。',
      },
    ],
    dispatchers: {
      'kb.ping': async (args) => ({ ok: true, echoed: args }),
    },
  },
]

const assistantMod = createAssistantModule({
  capabilities,
  useWorker: true,
})

function DemoHostPage() {
  const [dialogOpen, setDialogOpen] = useState(false)
  const [cardTitle, setCardTitle] = useState('')
  const [cardBody, setCardBody] = useState('')
  const [savedCard, setSavedCard] = useState<string | null>(null)

  const Provider = assistantMod.Provider!
  const Sidebar = assistantMod.Sidebar

  return (
    <WorkspaceProvider>
      <Provider>
        <div style={{ display: 'flex', height: '100vh', fontFamily: 'sans-serif' }}>
          <main aria-label="知识库工作区" style={{ flex: 1, padding: 16 }}>
            <h1>知识库示例工作区</h1>
            <button type="button" onClick={() => setDialogOpen(true)}>
              新建卡片
            </button>
            {savedCard ? <div role="status">已创建卡片：{savedCard}</div> : null}

            {dialogOpen ? (
              <div role="dialog" aria-modal="true" aria-label="新建知识卡片" style={{ marginTop: 16, padding: 12, border: '1px solid #ccc' }}>
                <h2>新建知识卡片</h2>
                <form
                  aria-label="新建知识卡片表单"
                  onSubmit={(e) => {
                    e.preventDefault()
                    setSavedCard(`${cardTitle} | ${cardBody}`)
                    setDialogOpen(false)
                  }}
                >
                  <div>
                    <label htmlFor="demo-title">卡片标题</label>
                    <input
                      id="demo-title"
                      type="text"
                      value={cardTitle}
                      onChange={(e) => setCardTitle(e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="demo-body">卡片正文</label>
                    <textarea
                      id="demo-body"
                      value={cardBody}
                      onChange={(e) => setCardBody(e.target.value)}
                    />
                  </div>
                  <button type="submit">创建卡片</button>
                </form>
              </div>
            ) : null}
          </main>

          <aside aria-label="助理侧边栏" style={{ width: 380, borderLeft: '1px solid #ddd' }}>
            <Sidebar
              collapsed={false}
              dock="right"
              collapse={() => {}}
              expand={() => {}}
            />
          </aside>
        </div>
      </Provider>
    </WorkspaceProvider>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <DemoHostPage />
  </StrictMode>,
)
