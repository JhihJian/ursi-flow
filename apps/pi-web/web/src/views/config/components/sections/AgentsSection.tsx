import { useCallback, useState } from 'react'
import { api } from '../../api/client'
import type { AgentProfile, AgentProfileFields, AgentsSettingsView } from '../../api/types'
import { useAppStore } from '../../../../pi-store'
import { SectionDetailHead, SectionFooterNote, SectionListAction, SectionListHead, SectionListItem, SectionSplit, useSectionData } from '../layout'
import { EmptyState, ErrorBanner, Field, Loading, Switch, confirmDialog } from '../ui'

const BUILTIN_TOOLS = ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'] as const
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

interface ProfileDraft {
  name: string; description: string; fields: AgentProfileFields
  presentKeys: string[]; extraKeys: string[]; unparsedKeys: string[]; body: string
}

const EMPTY_FIELDS: AgentProfileFields = {
  displayName: null, model: null, thinking: null, tools: null,
  loadSkills: false, loadExtensions: false, codemode: 'off', mcp: 'off',
  enabled: true, inheritContext: false, runInBackground: false, promptMode: 'append',
  maxTurns: null, color: null, isolation: null, persistSession: null,
  skillsAlias: null, extensionsAlias: null,
}

const draftOf = (p: AgentProfile): ProfileDraft => ({
  name: p.name, description: p.description, fields: p.fields,
  presentKeys: p.presentKeys, extraKeys: p.extraKeys,
  unparsedKeys: p.unparsedKeys ?? [], body: p.body.replace(/^\n+/, ''),
})

export function AgentsSection({ home }: { home: string }) {
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const runWrite = useAppStore((s) => s.runWrite)

  const fetchAgents = useCallback(async () => {
    const data = await api.getAgents(home)
    setCreating(false)
    setSelected((cur) => (cur && data.profiles.some((p) => p.file === cur) ? cur : (data.profiles[0]?.file ?? null)))
    return data
  }, [home])
  const { data: listing, error, reload } = useSectionData(fetchAgents)

  if (error) return <ErrorBanner message={error} />
  if (!listing) return <Loading />

  const BUILTIN_ITEM = '__builtin__'
  const builtinSelected = selected === BUILTIN_ITEM && !creating
  const selectedProfile = listing.profiles.find((p) => p.file === selected) ?? null

  const save = (file: string, draft: ProfileDraft, revision: string) =>
    runWrite(`保存 profile ${draft.name}`, async () => {
      await api.putAgentProfile(home, {
        file: file || `${draft.name.trim()}.md`,
        name: draft.name, description: draft.description, fields: draft.fields,
        presentKeys: draft.presentKeys, extraKeys: draft.extraKeys, body: draft.body, revision,
      })
      await reload()
    })

  return (
    <SectionSplit
      list={
        <>
          <SectionListHead title="Subagent" actions={<button type="button" className="btn small" onClick={() => setCreating(true)}>新增</button>} />
          {listing.profiles.map((profile) => (
            <SectionListItem
              key={profile.file}
              active={profile.file === selected && !creating}
              mark={profile.fields.enabled ? 'ok' : 'off'}
              title={profile.name}
              sub={profile.description || '（无描述）'}
              onClick={() => { setCreating(false); setSelected(profile.file) }}
            />
          ))}
          <SectionListItem
            active={builtinSelected}
            mark={listing.settings.builtInEnabled ? 'ok' : 'off'}
            title="内置 agent"
            sub="agents/settings.json · 开关与禁用列表"
            onClick={() => { setCreating(false); setSelected(BUILTIN_ITEM) }}
          />
          <SectionListAction onClick={() => setCreating(true)}>新增 profile</SectionListAction>
        </>
      }
      footer={<SectionFooterNote note="profile 与内置开关都是全局 agents/；项目级 .pi/agents/ 本页不编辑。" />}
      detail={
        creating ? (
          <ProfileEditor
            key="__new__"
            file=""
            initial={{ name: '', description: '', fields: EMPTY_FIELDS, presentKeys: [], extraKeys: [], unparsedKeys: [], body: '' }}
            isNew
            onSave={(draft) => save('', draft, '')}
            onCancel={() => setCreating(false)}
          />
        ) : builtinSelected ? (
          <BuiltInCard home={home} settings={listing.settings} onSaved={reload} />
        ) : selectedProfile ? (
          <ProfileEditor
            key={selectedProfile.file}
            file={selectedProfile.file}
            initial={draftOf(selectedProfile)}
            revision={selectedProfile.revision}
            onSave={(draft) => save(selectedProfile.file, draft, selectedProfile.revision)}
            onDelete={() =>
              runWrite(`删除 profile ${selectedProfile.file}`, async () => {
                await api.deleteAgentProfile(home, selectedProfile.file)
                await reload()
              })
            }
          />
        ) : (
          <EmptyState title="没有选中的 profile" hint="在左侧选择一个 profile，或点「新增」。" />
        )
      }
    />
  )
}

function ProfileEditor({
  file, initial, revision, isNew, onSave, onDelete, onCancel,
}: {
  file: string
  initial: ProfileDraft
  revision?: string
  isNew?: boolean
  onSave: (draft: ProfileDraft) => Promise<boolean>
  onDelete?: () => Promise<boolean>
  onCancel?: () => void
}) {
  const [name, setName] = useState(initial.name)
  const [description, setDescription] = useState(initial.description)
  const [fields, setFields] = useState<AgentProfileFields>(initial.fields)
  const [extraText, setExtraText] = useState(initial.extraKeys.join('\n'))
  const [body, setBody] = useState(initial.body)
  const [toolExtra, setToolExtra] = useState(
    (initial.fields.tools ?? []).filter((t) => !(BUILTIN_TOOLS as readonly string[]).includes(t)).join(', '),
  )
  const nameValid = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && name.trim().length > 0
  const selectedBuiltin = (fields.tools ?? []).filter((t) => (BUILTIN_TOOLS as readonly string[]).includes(t))
  const patch = (next: Partial<AgentProfileFields>) => setFields((cur) => ({ ...cur, ...next }))

  const commitTools = (nextBuiltin: string[], nextExtra = toolExtra) =>
    patch({ tools: [...nextBuiltin, ...nextExtra.split(',').map((s) => s.trim()).filter(Boolean)] })

  const draft: ProfileDraft = {
    name, description, fields, presentKeys: initial.presentKeys,
    extraKeys: extraText.split('\n').filter((l) => l.trim().length > 0),
    unparsedKeys: initial.unparsedKeys, body,
  }

  return (
    <div className="detail-sheet is-plain">
      <SectionDetailHead title={isNew ? '新增 profile' : file} meta="受管 key 用表单编辑，其余 frontmatter key 原样保留；保存为 agents/<name>.md" />
      <div className="detail-form">
        {initial.unparsedKeys.length > 0 ? (
          <p className="section-warn">这些受管 key 的值不是标准写法，保存时原样保留：{initial.unparsedKeys.join('、')}。在表单里改动后才会重写。</p>
        ) : null}

        <div className="detail-grid">
          <Field label="name（文件名）" hint={isNew ? undefined : '已有 profile 不能在这里改名：文件名必须与 name 一致。'}>
            <input className="input" value={name} readOnly={!isNew} onChange={(e) => setName(e.target.value)} placeholder="如 code-reviewer" />
          </Field>
          <Field label="description（何时使用该 agent）">
            <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <Field label="display_name（可留空）">
            <input className="input" value={fields.displayName ?? ''} onChange={(e) => patch({ displayName: e.target.value.trim() || null })} />
          </Field>
          <Field label="model" hint="如 provider/modelId；留空继承父会话。">
            <input className="input" value={fields.model ?? ''} onChange={(e) => patch({ model: e.target.value.trim() || null })} />
          </Field>
          <Field label="thinking">
            <select className="select" value={fields.thinking ?? ''} onChange={(e) => patch({ thinking: e.target.value || null })}>
              <option value="">（未设置）</option>
              {THINKING_LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </Field>
          <Field label="max_turns" hint="正数；留空不限制。">
            <input
              className="input"
              inputMode="numeric"
              value={fields.maxTurns === null ? '' : String(fields.maxTurns)}
              onChange={(e) => { const v = Number.parseInt(e.target.value, 10); patch({ maxTurns: Number.isFinite(v) && v > 0 ? v : null }) }}
            />
          </Field>
        </div>

        <Field label="tools" hint="勾选内置工具；扩展工具写成 ext:<name>，可逗号分隔。一个都不勾等于 tools: none。">
          <div className="tool-switches">
            {BUILTIN_TOOLS.map((tool) => (
              <label key={tool} className="tool-switch">
                <input
                  type="checkbox"
                  checked={selectedBuiltin.includes(tool)}
                  onChange={(e) => commitTools(e.target.checked ? [...selectedBuiltin, tool] : selectedBuiltin.filter((i) => i !== tool))}
                />
                <span>{tool}</span>
              </label>
            ))}
          </div>
          <input
            className="input"
            value={toolExtra}
            placeholder="ext:codegraph, some-tool"
            onChange={(e) => { setToolExtra(e.target.value); commitTools(selectedBuiltin, e.target.value) }}
          />
          {fields.tools === null ? (
            <span className="field-hint">文件未写 tools，跟随 pi 默认；勾选任意工具后会写入 tools。</span>
          ) : (
            <label className="tool-switch">
              <input type="checkbox" checked={fields.tools.length > 0} onChange={(e) => patch({ tools: e.target.checked ? ['read', 'bash', 'edit', 'write'] : [] })} />
              <span>限制工具集（取消勾选写成 tools: none）</span>
            </label>
          )}
        </Field>

        <div className="detail-grid">
          <Field label="load_skills" hint="是否加载 pi 的 skills。">
            <Switch pressed={fields.loadSkills} label={fields.loadSkills ? '加载' : '不加载'} onChange={(next) => patch({ loadSkills: next })} />
            {fields.skillsAlias ? <span className="field-hint">文件里的 skills 白名单（只读）：{fields.skillsAlias.join('、')}</span> : null}
          </Field>
          <Field label="load_extensions" hint="是否加载 extensions。">
            <Switch pressed={fields.loadExtensions} label={fields.loadExtensions ? '加载' : '不加载'} onChange={(next) => patch({ loadExtensions: next })} />
            {fields.extensionsAlias ? <span className="field-hint">文件里的 extensions 白名单（只读）：{fields.extensionsAlias.join('、')}</span> : null}
          </Field>
          <Field label="codemode">
            <select className="select" value={fields.codemode} onChange={(e) => patch({ codemode: e.target.value as AgentProfileFields['codemode'] })}>
              <option value="off">off</option><option value="inherit">inherit（跟随父会话）</option><option value="on">on</option>
            </select>
          </Field>
          <Field label="mcp">
            <select className="select" value={fields.mcp} onChange={(e) => patch({ mcp: e.target.value as AgentProfileFields['mcp'] })}>
              <option value="off">off</option><option value="on">on</option>
            </select>
          </Field>
          <Field label="prompt_mode">
            <select className="select" value={fields.promptMode} onChange={(e) => patch({ promptMode: e.target.value as AgentProfileFields['promptMode'] })}>
              <option value="append">append</option><option value="replace">replace</option>
            </select>
          </Field>
          <Field label="enabled"><Switch pressed={fields.enabled} label={fields.enabled ? '启用' : '停用'} onChange={(next) => patch({ enabled: next })} /></Field>
          <Field label="inherit_context"><Switch pressed={fields.inheritContext} label={fields.inheritContext ? '继承父上下文' : '不继承'} onChange={(next) => patch({ inheritContext: next })} /></Field>
          <Field label="run_in_background"><Switch pressed={fields.runInBackground} label={fields.runInBackground ? '默认后台运行' : '默认前台'} onChange={(next) => patch({ runInBackground: next })} /></Field>
          <Field label="isolation">
            <select className="select" value={fields.isolation ?? ''} onChange={(e) => patch({ isolation: (e.target.value || null) as AgentProfileFields['isolation'] })}>
              <option value="">（未设置）</option><option value="off">off</option><option value="worktree">worktree</option>
            </select>
          </Field>
          <Field label="persist_session">
            <select
              className="select"
              value={fields.persistSession === null ? '' : String(fields.persistSession)}
              onChange={(e) => patch({ persistSession: e.target.value === '' ? null : e.target.value === 'true' })}
            >
              <option value="">（未设置）</option><option value="true">true</option><option value="false">false</option>
            </select>
          </Field>
          <Field label="color">
            <input className="input" value={fields.color ?? ''} onChange={(e) => patch({ color: e.target.value.trim() || null })} />
          </Field>
        </div>

        <Field label="其它 frontmatter key" hint="每行一条原样保留，如 allowed_subagents: explore。受管 key 不要写在这里。">
          <textarea className="textarea code" value={extraText} onChange={(e) => setExtraText(e.target.value)} style={{ minHeight: 64 }} />
        </Field>
        <Field label="系统提示词正文">
          <textarea className="textarea code" value={body} spellCheck={false} onChange={(e) => setBody(e.target.value)} />
        </Field>
        <div className="field-row">
          <button type="button" className="btn btn-primary" disabled={!nameValid} onClick={() => void onSave(draft)}>保存</button>
          {onDelete && file ? (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void confirmDialog({ title: `删除 profile ${file}？`, confirmLabel: '删除', danger: true }).then((ok) => ok && onDelete())}
            >
              删除
            </button>
          ) : null}
          {onCancel ? <button type="button" className="btn" onClick={onCancel}>取消</button> : null}
          {revision ? <span className="detail-hint">写入前用 revision 做乐观锁</span> : null}
        </div>
      </div>
    </div>
  )
}

function BuiltInCard({ home, settings, onSaved }: { home: string; settings: AgentsSettingsView; onSaved: () => Promise<unknown> }) {
  const [maxConcurrent, setMaxConcurrent] = useState(settings.maxConcurrent ? String(settings.maxConcurrent) : '')
  const [disabledText, setDisabledText] = useState(settings.disabledBuiltIns.join(', '))
  const runWrite = useAppStore((s) => s.runWrite)

  const save = () =>
    runWrite('保存内置 agent 设置', async () => {
      const parsedMax = Number.parseInt(maxConcurrent, 10)
      await api.putAgentsSettings(home, {
        builtInEnabled: settings.builtInEnabled,
        disabledBuiltIns: disabledText.split(',').map((s) => s.trim()).filter(Boolean),
        maxConcurrent: Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : null,
        revision: settings.revision,
      })
      await onSaved()
    })

  return (
    <div className="detail-sheet is-plain">
      <SectionDetailHead title="内置 agent" meta="agents/settings.json · 禁用列表里的内置 agent 不再加载" />
      <div className="detail-form">
        <div className="row-between">
          <Switch
            pressed={settings.builtInEnabled}
            label={settings.builtInEnabled ? '启用内置 agent' : '停用内置 agent'}
            onChange={(next) =>
              void runWrite('切换内置 agent', async () => {
                await api.putAgentsSettings(home, {
                  builtInEnabled: next, disabledBuiltIns: settings.disabledBuiltIns,
                  maxConcurrent: settings.maxConcurrent, revision: settings.revision,
                })
                await onSaved()
              })
            }
          />
          {!settings.exists ? <span className="detail-hint">文件尚不存在，保存后创建</span> : null}
        </div>
        <div className="detail-grid">
          <Field label="禁用的内置 agent" hint="逗号分隔，如 Explore, compaction；留空全部启用。">
            <input className="input" value={disabledText} onChange={(e) => setDisabledText(e.target.value)} placeholder="Explore, compaction" />
          </Field>
          <Field label="maxConcurrent" hint="并发上限；留空由 pi 决定。">
            <input className="input" value={maxConcurrent} inputMode="numeric" onChange={(e) => setMaxConcurrent(e.target.value)} placeholder="如 4" />
          </Field>
        </div>
        <div className="field-row">
          <button type="button" className="btn btn-primary" onClick={() => void save()}>保存设置</button>
        </div>
      </div>
    </div>
  )
}
