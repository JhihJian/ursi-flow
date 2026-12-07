import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { describeError, useAppStore } from '../../../pi-store'

/** 各配置分区共用的数据加载与选中态同步 Hook。 */
export function useSectionData<T>(fetcher: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)

  const reload = useCallback(async (): Promise<T | undefined> => {
    try {
      const next = await fetcher()
      setData(next)
      setError(null)
      return next
    } catch (err) {
      setError(describeError(err))
      return undefined
    }
  }, [fetcher])

  useEffect(() => {
    void reload()
  }, [reload])

  return { data, setData, error, reload }
}

export function SectionSplit({ list, detail, footer }: { list: ReactNode; detail: ReactNode; footer?: ReactNode }) {
  return (
    <div className="panel-split">
      <div className="panel-body">
        <div className="panel-list">
          {list}
          <div className="panel-list-fill" aria-hidden />
        </div>
        <div className="panel-detail">{detail}</div>
      </div>
      {footer ? <div className="panel-footer">{footer}</div> : null}
    </div>
  )
}

export function SectionListHead({ title, actions }: { title: string; actions?: ReactNode }) {
  return (
    <div className="panel-list-head">
      <span className="panel-list-title">{title}</span>
      {actions ? <span className="field-row">{actions}</span> : null}
    </div>
  )
}

export function SectionListItem({
  active,
  title,
  sub,
  badges,
  disabled,
  mark,
  onClick,
}: {
  active: boolean
  title: ReactNode
  sub?: ReactNode
  badges?: ReactNode
  disabled?: boolean
  mark?: 'ok' | 'off' | 'warn'
  onClick: () => void
}) {
  return (
    <button type="button" className="list-item" aria-current={active || undefined} data-mark={mark} disabled={disabled} onClick={onClick}>
      <span className="list-item-mark" aria-hidden />
      <span className="list-item-main">
        <span className="list-item-title">{title}</span>
        {sub ? <span className="list-item-sub">{sub}</span> : null}
      </span>
      {badges ? <span className="list-item-badges">{badges}</span> : null}
    </button>
  )
}

export function SectionListAction({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button type="button" className="list-item list-item-action" onClick={onClick}>
      <span className="list-item-mark" aria-hidden />
      <span className="list-item-title">{children}</span>
    </button>
  )
}

export function SectionDetailHead({ title, meta, actions }: { title: ReactNode; meta?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="panel-detail-head">
      <div className="panel-detail-head-main">
        <h2 className="detail-title">{title}</h2>
        {meta ? <span className="detail-meta">{meta}</span> : null}
      </div>
      {actions ? <div className="field-row">{actions}</div> : null}
    </div>
  )
}

export function SectionFooterNote({ note, aside }: { note?: ReactNode; aside?: ReactNode }) {
  const footer = useAppStore((s) => s.footer)
  return (
    <>
      {footer.message ? (
        <span className={`footer-msg ${footer.kind === 'ok' ? 'ok' : footer.kind === 'error' ? 'error' : ''}`}>{footer.message}</span>
      ) : note ? (
        <span className="footer-msg">{note}</span>
      ) : null}
      <span className="spacer" />
      {aside}
    </>
  )
}
