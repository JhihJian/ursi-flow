import { useMemo, useState } from 'react'
import { Image as ImageIcon, History, X } from 'lucide-react'
import { useAssistant } from '../context.tsx'
import type { SvgArtifactVersion } from '../tools/index.ts'

/** data URI 沙箱展示：<img> 中的 SVG 不执行脚本、不发起外部请求，天然隔离不可信内容。 */
function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

function SvgCard({ versions }: { versions: SvgArtifactVersion[] }) {
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
  const latest = versions[versions.length - 1]
  const current = useMemo(
    () => versions.find((v) => v.version === selectedVersion) ?? latest,
    [versions, selectedVersion, latest],
  )
  const isHistorical = current !== latest

  if (!current) return null

  return (
    <div className="ast-svg-card" aria-label={`SVG 图形 ${current.artifactId}`}>
      <div className="ast-svg-head">
        <ImageIcon size={13} />
        <span className="ast-svg-title">
          {current.title || current.artifactId}
        </span>
        <span className="ast-svg-version">
          v{current.version}
          {isHistorical ? '（历史版本）' : ''}
        </span>
        {versions.length > 1 ? (
          <span className="ast-svg-history" aria-label="历史版本">
            <History size={12} />
            <select
              aria-label="选择历史版本"
              value={current.version}
              onChange={(e) => setSelectedVersion(Number(e.target.value))}
            >
              {versions.map((v) => (
                <option key={v.version} value={v.version}>
                  v{v.version}
                  {v.note ? ` · ${v.note.slice(0, 24)}` : ''}
                </option>
              ))}
            </select>
          </span>
        ) : null}
      </div>
      {current.note ? <div className="ast-svg-note">{current.note}</div> : null}
      <div className="ast-svg-body">
        <img
          src={svgToDataUri(current.svg)}
          alt={current.title || current.artifactId}
          draggable={false}
          style={{
            maxWidth: '100%',
            width: current.width ? `${Math.min(current.width, 560)}px` : undefined,
            height: 'auto',
          }}
        />
      </div>
    </div>
  )
}

export function AssistantSvgGallery() {
  const { svgArtifacts } = useAssistant()
  const ids = Object.keys(svgArtifacts)
  if (ids.length === 0) return null

  return (
    <aside className="ast-svg-panel" aria-label="SVG 图形库">
      <div className="ast-svg-panel-head">
        <span>图形库</span>
        <button
          type="button"
          className="ast-icon-btn"
          aria-label="收起图形库"
          onClick={(e) => {
            const panel = e.currentTarget.closest('.ast-svg-panel')
            if (panel) panel.remove()
          }}
        >
          <X size={12} />
        </button>
      </div>
      {ids.map((id) => (
        <SvgCard key={id} versions={svgArtifacts[id]} />
      ))}
    </aside>
  )
}
