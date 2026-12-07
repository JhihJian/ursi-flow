const SECRET_WORDS = new Set([
  'key', 'apikey', 'token', 'secret', 'password', 'passwd', 'passphrase', 'pwd',
  'pass', 'credential', 'credentials', 'authorization', 'bearer', 'jwt', 'cookie', 'signature', 'pat',
])
const SECRET_SUFFIXES = ['token', 'secret', 'password', 'passwd', 'apikey']
const QUALIFIER_WORDS = new Set([
  'file', 'path', 'dir', 'url', 'uri', 'endpoint', 'id', 'name', 'type',
  'header', 'env', 'var', 'cmd', 'command', 'script', 'prompt', 'range',
])
const VAR_REF_G = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Z_][A-Z0-9_]*(?![A-Za-z0-9_])/g
const VAR_REF_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Z_][A-Z0-9_]*(?![A-Za-z0-9_])/
const CREDENTIAL_PHRASE_RE = /^(?:bearer|basic|token)\s+\S/i
const MASK = '•••'

export const maskSecret = (v: string): string => `${MASK}${v.length > 8 ? `（末4位 ${v.slice(-4)}）` : ''}`

const nameWords = (name: string) =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)

export function isSecretName(name: string): boolean {
  const parts = nameWords(name)
  if (parts.length > 1 && QUALIFIER_WORDS.has(parts[parts.length - 1])) return false
  return parts.some((w) => SECRET_WORDS.has(w) || SECRET_SUFFIXES.some((s) => w.length > s.length && w.endsWith(s)))
}

const isRefOnly = (v: string) => VAR_REF_RE.test(v) && v.replace(VAR_REF_G, '').trim() === ''

export function looksLikeSecretValue(v: string): boolean {
  if (v.length < 8 || /\s/.test(v)) return false
  if (/^(?:sk-|sk_|pk-|pk_|ghp_|gho_|ghu_|ghs_|xox[abp]-|AKIA|AIza|eyJ)/.test(v) || CREDENTIAL_PHRASE_RE.test(v)) return true
  return v.length >= 24 && /[A-Za-z]/.test(v) && /\d/.test(v) && /^[A-Za-z0-9._~+/=-]+$/.test(v)
}

function maskUrl(value: string): string {
  try {
    const url = new URL(value)
    let changed = false
    if (url.username) { url.username = MASK; changed = true }
    if (url.password) { url.password = MASK; changed = true }
    const maskParams = (params: URLSearchParams) => {
      for (const [k, v] of [...params.entries()]) {
        if (v && !isRefOnly(v) && (isSecretName(k) || looksLikeSecretValue(v))) { params.set(k, MASK); changed = true }
      }
    }
    maskParams(url.searchParams)
    if (!changed) return value
    if (url.hash) {
      const hp = new URLSearchParams(url.hash.slice(1))
      maskParams(hp)
      url.hash = `#${hp.toString()}`
    }
    return url.toString().replace(/%E2%80%A2/g, MASK)
  } catch {
    return looksLikeSecretValue(value) && !isRefOnly(value) ? MASK : value
  }
}

function flagTakesSecret(flag: string): boolean {
  if (!/^--?[A-Za-z]/.test(flag)) return false
  const name = flag.replace(/^-+/, '')
  return isSecretName(name) || nameWords(name).at(-1) === 'auth' || name === 'k'
}

function maskWord(word: string): string {
  if (!word || isRefOnly(word)) return word
  const pair = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(word)
  if (pair?.[2] && isSecretName(pair[1]) && !isRefOnly(pair[2])) return `${pair[1]}=${MASK}`
  const hdr = /^([A-Za-z0-9_-]+):(\s*)([\s\S]*)$/.exec(word)
  if (hdr?.[3] && isSecretName(hdr[1]) && !isRefOnly(hdr[3])) return `${hdr[1]}:${hdr[2]}${MASK}`
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(word)) return maskUrl(word)
  return looksLikeSecretValue(word) ? MASK : word
}

function maskTokens(tokens: readonly string[]): string[] {
  let secretNext = false
  return tokens.map((tok) => {
    if (secretNext && !/^-/.test(tok)) { secretNext = false; return isRefOnly(tok) ? tok : MASK }
    const fv = /^(--?[A-Za-z][A-Za-z0-9_.-]*)=([\s\S]*)$/.exec(tok)
    if (fv) return fv[2] && flagTakesSecret(fv[1]) && !isRefOnly(fv[2]) ? `${fv[1]}=${MASK}` : `${fv[1]}=${maskWord(fv[2])}`
    if (/^--?[A-Za-z][A-Za-z0-9_.-]*$/.test(tok)) { secretNext = flagTakesSecret(tok); return tok }
    if (/^(?:bearer|basic|token)$/i.test(tok)) { secretNext = true; return tok }
    const hdr = /^([A-Za-z0-9_-]+):$/.exec(tok)
    if (hdr && isSecretName(hdr[1])) { secretNext = true; return tok }
    return maskWord(tok)
  })
}

export function maskCommand(value: string): string {
  const parts = value.split(/(\s+)/)
  const masked = maskTokens(parts.filter((_, i) => i % 2 === 0))
  return parts.map((p, i) => (i % 2 === 0 ? masked[i / 2] : p)).join('')
}

export const maskArgs = (args: readonly string[]): string[] => maskTokens(args)
export const maskArg = (value: string): string => maskTokens([value])[0]

export function maskStringField(key: string, value: string): string {
  if (!value || value.startsWith('!') || isRefOnly(value)) return value
  if (VAR_REF_RE.test(value) && /^(?:bearer|basic|token)?[\s:]*$/.test(value.replace(VAR_REF_G, '').trim().toLowerCase())) return value
  if (key === 'url') return maskUrl(value)
  if (key === 'command') return maskCommand(value)
  if (isSecretName(key) || CREDENTIAL_PHRASE_RE.test(value)) return maskSecret(value)
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) return maskUrl(value)
  return looksLikeSecretValue(value) ? maskSecret(value) : value
}
