// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { FormulaDialog } from './formula-dialog.tsx'

function readLocalSource(filename: string): string {
  if (import.meta.url.startsWith('file:')) {
    const candidate = fileURLToPath(new URL(`./${filename}`, import.meta.url))
    if (existsSync(candidate)) {
      return readFileSync(candidate, 'utf8')
    }
  }
  const fromWorkspace = resolve(process.cwd(), 'src', filename)
  if (existsSync(fromWorkspace)) {
    return readFileSync(fromWorkspace, 'utf8')
  }
  return readFileSync(resolve(process.cwd(), 'apps/draw-web/web/src', filename), 'utf8')
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('FormulaDialog', () => {
  it('create 与 edit 模式展示正确标题、宽度、初始内容并聚焦输入框', () => {
    const onSubmit = vi.fn()
    const onClose = vi.fn()

    const { rerender } = render(
      <FormulaDialog
        open
        mode="create"
        initialLatex=""
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    const dialog = screen.getByRole('dialog', { name: '插入 LaTeX 公式' })
    expect(dialog.style.width).toBe('460px')
    const textarea = screen.getByLabelText('LaTeX 公式') as HTMLTextAreaElement
    expect(textarea.value).toBe('')
    expect(document.activeElement).toBe(textarea)

    rerender(
      <FormulaDialog
        open
        mode="edit"
        initialLatex="E = mc^2"
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    expect(screen.getByRole('dialog', { name: '编辑 LaTeX 公式' })).toBeTruthy()
    expect((screen.getByLabelText('LaTeX 公式') as HTMLTextAreaElement).value).toBe('E = mc^2')
    expect(document.activeElement).toBe(screen.getByLabelText('LaTeX 公式'))
  })

  it('空串或空白输入时显示错误提示且不调用 onSubmit', () => {
    const onSubmit = vi.fn()
    const onClose = vi.fn()

    render(
      <FormulaDialog
        open
        mode="create"
        initialLatex=""
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    const textarea = screen.getByLabelText('LaTeX 公式')
    fireEvent.change(textarea, { target: { value: '   \n\t  ' } })
    fireEvent.click(screen.getByRole('button', { name: '确定' }))

    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe('请输入 LaTeX 公式')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('Enter 不提交，Cmd/Ctrl + Enter 提交，Esc 与取消按钮关闭弹窗', async () => {
    const onSubmit = vi.fn()
    const onClose = vi.fn()

    render(
      <FormulaDialog
        open
        mode="create"
        initialLatex=""
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    const textarea = screen.getByLabelText('LaTeX 公式')
    fireEvent.change(textarea, { target: { value: 'a^2 + b^2 = c^2' } })

    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
    })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenLastCalledWith('a^2 + b^2 = c^2')

    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    })
    expect(onSubmit).toHaveBeenCalledTimes(2)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('提交中禁用输入与重复提交并显示「编译中…」，失败时保留输入并恢复可编辑', async () => {
    const pending = deferred<void>()
    const onSubmit = vi.fn(() => pending.promise)
    const onClose = vi.fn()

    render(
      <FormulaDialog
        open
        mode="create"
        initialLatex=""
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    const textarea = screen.getByLabelText('LaTeX 公式') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '\\invalidcmd' } })
    fireEvent.click(screen.getByRole('button', { name: '确定' }))

    expect(textarea.disabled).toBe(true)
    const busyBtn = screen.getByRole('button', { name: '编译中…' }) as HTMLButtonElement
    expect(busyBtn.disabled).toBe(true)

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    fireEvent.click(busyBtn)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.reject(new Error('Undefined control sequence \\invalidcmd'))
      try {
        await pending.promise
      } catch {
        // expected
      }
    })

    expect(screen.getByRole('alert').textContent).toBe('Undefined control sequence \\invalidcmd')
    expect(textarea.disabled).toBe(false)
    expect(textarea.value).toBe('\\invalidcmd')
    expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('关闭后快速重开弹窗时，旧会话的异步 reject/resolve 不污染新会话状态', async () => {
    const firstSubmit = deferred<void>()
    const secondSubmit = deferred<void>()
    const onSubmit = vi
      .fn()
      .mockImplementationOnce(() => firstSubmit.promise)
      .mockImplementationOnce(() => secondSubmit.promise)
    const onClose = vi.fn()

    const { rerender } = render(
      <FormulaDialog
        open
        mode="create"
        initialLatex=""
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    fireEvent.change(screen.getByLabelText('LaTeX 公式'), { target: { value: '\\bad' } })
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    expect(screen.getByRole('button', { name: '编译中…' })).toBeTruthy()

    // 关闭后立即重开新会话
    rerender(
      <FormulaDialog
        open={false}
        mode="create"
        initialLatex=""
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )
    rerender(
      <FormulaDialog
        open
        mode="edit"
        initialLatex="x + y"
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    // 在新会话提交第二个异步请求
    fireEvent.change(screen.getByLabelText('LaTeX 公式'), { target: { value: 'x + z' } })
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    expect((screen.getByRole('button', { name: '编译中…' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // 旧会话此刻 reject，不得显示错误也不得解除新会话的提交阻塞态
    await act(async () => {
      firstSubmit.reject(new Error('stale syntax error'))
      try {
        await firstSubmit.promise
      } catch {
        // expected
      }
    })

    expect(screen.queryByRole('alert')).toBeNull()
    expect((screen.getByRole('button', { name: '编译中…' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // 新会话正常完成
    await act(async () => {
      secondSubmit.resolve()
      await secondSubmit.promise
    })
    expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('静态解耦边界：不依赖 @excalidraw/*、mathjax-full 或 ./latex-svg.ts', () => {
    const src = readLocalSource('formula-dialog.tsx')
    expect(src).not.toMatch(/['"]@excalidraw\//)
    expect(src).not.toMatch(/['"]mathjax-full(?:\/|['"])/)
    expect(src).not.toMatch(/['"]\.\/latex-svg(?:\.ts)?['"]/)
  })
})
