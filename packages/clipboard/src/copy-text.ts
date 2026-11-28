/**
 * 复制文本到剪贴板。
 *
 * 浏览器的异步剪贴板只在安全上下文存在，而本仓的 Web 应用常经局域网 HTTP
 * 打开（`http://192.168.*`），`navigator.clipboard` 是 undefined。此时退回
 * 一次性隐藏文本域加 `execCommand('copy')`：虽是弃用 API，各浏览器仍支持，
 * 它的选区复制不依赖安全上下文。
 *
 * 成功 resolve，失败 reject，语义与 `navigator.clipboard.writeText` 一致，
 * 调用方拿异常提示用户，不静默。
 */
export async function copyText(text: string): Promise<void> {
  if (window.isSecureContext && navigator.clipboard) {
    await navigator.clipboard.writeText(text)
    return
  }

  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-1000px'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  area.setSelectionRange(0, text.length)
  let copied = false
  try {
    copied = document.execCommand('copy')
  } finally {
    document.body.removeChild(area)
  }
  if (!copied) throw new Error('浏览器未允许写入剪贴板')
}
