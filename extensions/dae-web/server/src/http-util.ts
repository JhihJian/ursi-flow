
/** 回环地址判定：IPv4 映射地址先剥掉前缀。 */
export function isLoopback(address: string | undefined): boolean {
  if (!address) return false
  const normalized = address.startsWith('::ffff:') ? address.slice(7) : address
  return normalized === '127.0.0.1' || normalized === '::1' || normalized.startsWith('127.')
}
