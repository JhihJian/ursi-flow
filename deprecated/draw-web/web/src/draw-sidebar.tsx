import { useCallback, useMemo, useRef, useState } from 'react'
import { ContextMenu, Dialog, SidebarGroup, SidebarRow, type MenuState } from '@ursi/sidebar'
import { SidebarFrame, useWorkspace, type ModuleSidebarProps } from '@ursi/workspace-shell'
import { defaultBoardTitle, type DrawBoardSummary, type DrawCollection } from './api.ts'
import { DRAW_BOARD_KIND } from './draw-board-kind.ts'
import { useDraw } from './store.tsx'

type DialogState =
  | { kind: 'create-board'; collectionId: string; title: string }
  | { kind: 'create-collection'; name: string; description: string }
  | { kind: 'edit-collection'; collection: DrawCollection; name: string; description: string }
  | { kind: 'edit-board'; board: DrawBoardSummary; title: string; collectionId: string }

/**
 * 侧边栏：集合为分组，画布为行。
 *
 * 集合与画布的增删改全部走右键菜单加模态对话框，侧栏顶部只留「新建集合」一个按钮。
 * 点画布会同时打开编辑器与发布全局选中，别处据此定位这张画布。
 */
export function DrawSidebar({ collapsed, collapse, expand }: ModuleSidebarProps) {
  const { collections, boards, selectedBoardId, loading, error, controller } = useDraw()
  const { select } = useWorkspace()
  const containerRef = useRef<HTMLDivElement>(null)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  /** 折叠态自己持有：集合多了以后，默认全展开会把画布列表挤没。 */
  const [collapsedCollections, setCollapsedCollections] = useState<Record<string, boolean>>({})

  const grouped = useMemo(() => {
    const byCollection = new Map<string, DrawBoardSummary[]>()
    for (const item of boards) {
      const list = byCollection.get(item.collectionId) ?? []
      list.push(item)
      byCollection.set(item.collectionId, list)
    }
    return collections.map((collection) => ({
      collection,
      boards: byCollection.get(collection.id) ?? [],
    }))
  }, [collections, boards])

  const openBoard = useCallback(
    (item: DrawBoardSummary) => {
      void controller.selectBoard(item.id)
      select({ kind: DRAW_BOARD_KIND, id: item.id, label: item.title })
    },
    [controller, select],
  )

  const openMenu = (event: React.MouseEvent, items: MenuState['items'], heading?: string) => {
    event.preventDefault()
    event.stopPropagation()
    const rect = containerRef.current?.getBoundingClientRect()
    setMenu({ heading, items, x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) })
  }

  const guard = (task: Promise<unknown>) => {
    void task.catch((caught: unknown) => {
      controller.setNotice(caught instanceof Error ? caught.message : String(caught))
    })
  }

  const submitDialog = async () => {
    if (!dialog) return
    setBusy(true)
    setDialogError(null)
    try {
      if (dialog.kind === 'create-board') {
        const inCollection = boards.filter((board) => board.collectionId === dialog.collectionId)
        const title = dialog.title.trim() || defaultBoardTitle(inCollection)
        const created = await controller.createBoard({ collectionId: dialog.collectionId, title })
        select({ kind: DRAW_BOARD_KIND, id: created.id, label: created.title })
      } else if (dialog.kind === 'create-collection') {
        await controller.createCollection({ name: dialog.name, description: dialog.description })
      } else if (dialog.kind === 'edit-collection') {
        await controller.updateCollection(dialog.collection.id, {
          name: dialog.name,
          description: dialog.description,
        })
      } else {
        await controller.renameBoard(dialog.board.id, dialog.title)
        if (dialog.collectionId !== dialog.board.collectionId) {
          await controller.moveBoard(dialog.board.id, dialog.collectionId)
        }
        if (selectedBoardId === dialog.board.id) {
          select({
            kind: DRAW_BOARD_KIND,
            id: dialog.board.id,
            label: dialog.title.trim() || dialog.board.title,
          })
        }
      }
      setDialog(null)
    } catch (caught) {
      setDialogError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  const dialogTitle = !dialog
    ? ''
    : dialog.kind === 'create-board'
      ? '新建画布'
      : dialog.kind === 'create-collection'
        ? '新建集合'
        : dialog.kind === 'edit-collection'
          ? '编辑集合'
          : '画布设置'

  return (
    <div ref={containerRef} className="draw-app draw-sidebar">
      <SidebarFrame
        title="Draw"
        collapsed={collapsed}
        collapse={collapse}
        expand={expand}
        items={[
          { label: '集合', value: String(collections.length) },
          { label: '画布', value: String(boards.length) },
        ]}
        actions={
          <button
            type="button"
            className="draw-icon-btn"
            title="新建集合"
            aria-label="新建集合"
            onClick={() => {
              setDialogError(null)
              setDialog({ kind: 'create-collection', name: '', description: '' })
            }}
          >
            ＋
          </button>
        }
      >
        <div className="draw-sidebar-body">
          {error ? <p className="draw-error">{error}</p> : null}
          {loading && boards.length === 0 ? <p className="draw-hint">加载中…</p> : null}

          {grouped.map(({ collection, boards: items }) => (
            <SidebarGroup
              key={collection.id}
              open={!collapsedCollections[collection.id]}
              onToggle={() =>
                setCollapsedCollections((prev) => ({
                  ...prev,
                  [collection.id]: !prev[collection.id],
                }))
              }
              toggleLabel={`${collection.name} · ${items.length} 个画布`}
              title={collection.description || collection.name}
              label={<span className="draw-group-label">{collection.name}</span>}
              meta={`${items.length} 个画布`}
              onContextMenu={(event) =>
                openMenu(
                  event,
                  [
                    {
                      label: '新建画布',
                      onSelect: () => {
                        setDialogError(null)
                        setDialog({ kind: 'create-board', collectionId: collection.id, title: '' })
                      },
                    },
                    {
                      label: '编辑集合',
                      onSelect: () => {
                        setDialogError(null)
                        setDialog({
                          kind: 'edit-collection',
                          collection,
                          name: collection.name,
                          description: collection.description,
                        })
                      },
                    },
                    { type: 'separator' },
                    {
                      label: items.length > 0 ? `删除集合（含 ${items.length} 个画布）` : '删除集合',
                      danger: true,
                      onSelect: () => guard(controller.deleteCollection(collection.id, true)),
                    },
                  ],
                  collection.name,
                )
              }
            >
              {items.length === 0 ? (
                <button
                  type="button"
                  className="draw-empty-group"
                  onClick={() => {
                    setDialogError(null)
                    setDialog({ kind: 'create-board', collectionId: collection.id, title: '' })
                  }}
                >
                  还没有画布，点这里新建
                </button>
              ) : (
                items.map((item) => (
                  <SidebarRow
                    key={item.id}
                    active={selectedBoardId === item.id}
                    onClick={() => openBoard(item)}
                    onContextMenu={(event) =>
                      openMenu(
                        event,
                        [
                          { label: '打开画布', onSelect: () => openBoard(item) },
                          {
                            label: '重命名 / 换集合',
                            onSelect: () => {
                              setDialogError(null)
                              setDialog({
                                kind: 'edit-board',
                                board: item,
                                title: item.title,
                                collectionId: item.collectionId,
                              })
                            },
                          },
                          { type: 'separator' },
                          {
                            label: '删除画布',
                            danger: true,
                            onSelect: () => guard(controller.deleteBoard(item.id)),
                          },
                        ],
                        item.title,
                      )
                    }
                    label={item.title}
                    meta={`${item.elementCount} 个元素 · ${formatDate(item.updatedAt)}`}
                  />
                ))
              )}
            </SidebarGroup>
          ))}
        </div>
      </SidebarFrame>

      {menu ? (
        <ContextMenu state={menu} container={containerRef.current} onClose={() => setMenu(null)} />
      ) : null}

      <Dialog open={dialog !== null} title={dialogTitle} onClose={() => setDialog(null)}>
        {dialog?.kind === 'create-board' ? (
          <div className="draw-dialog-form">
            <label className="draw-field">
              <span>画布名称</span>
              <input
                className="draw-input"
                value={dialog.title}
                placeholder="留空则按序号自动命名"
                autoFocus
                onChange={(event) => setDialog({ ...dialog, title: event.currentTarget.value })}
              />
            </label>
          </div>
        ) : dialog?.kind === 'edit-board' ? (
          <div className="draw-dialog-form">
            <label className="draw-field">
              <span>画布名称</span>
              <input
                className="draw-input"
                value={dialog.title}
                autoFocus
                onChange={(event) => setDialog({ ...dialog, title: event.currentTarget.value })}
              />
            </label>
            <label className="draw-field">
              <span>所属集合</span>
              <select
                className="draw-input"
                value={dialog.collectionId}
                onChange={(event) =>
                  setDialog({ ...dialog, collectionId: event.currentTarget.value })
                }
              >
                {collections.map((collection) => (
                  <option key={collection.id} value={collection.id}>
                    {collection.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : dialog ? (
          <div className="draw-dialog-form">
            <label className="draw-field">
              <span>集合名称</span>
              <input
                className="draw-input"
                value={dialog.name}
                autoFocus
                onChange={(event) => setDialog({ ...dialog, name: event.currentTarget.value })}
              />
            </label>
            <label className="draw-field">
              <span>说明（可选）</span>
              <textarea
                className="draw-textarea"
                rows={3}
                value={dialog.description}
                onChange={(event) =>
                  setDialog({ ...dialog, description: event.currentTarget.value })
                }
              />
            </label>
          </div>
        ) : null}

        {dialogError ? <p className="draw-error">{dialogError}</p> : null}

        <div className="draw-dialog-actions">
          <button type="button" className="draw-btn" onClick={() => setDialog(null)}>
            取消
          </button>
          <button
            type="button"
            className="draw-btn is-primary"
            disabled={busy}
            onClick={() => void submitDialog()}
          >
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </Dialog>
    </div>
  )
}

function formatDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
