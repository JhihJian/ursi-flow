/** 错误形状与资源引擎一致：`{ code, status, message }`，code 与 status 是契约。 */
export class GitError extends Error {
  code: string
  status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.name = 'GitError'
    this.code = code
    this.status = status
  }
}
