import os from 'node:os'
import path from 'node:path'

const CLOUD_PATTERN = /(oneDrive|dropbox|google drive|icloud|mobile documents|creative cloud|box sync|box\.com|sync\.com)/i

/**
 * The product rule is strict: a workspace must live on a local directory.
 * We reject common cloud-sync locations and UNC/network paths instead of warning.
 */
export function validateLocalWorkspacePath(inputPath: string): string | null {
  const resolved = path.resolve(inputPath)
  if (!resolved) return '工作空间路径不能为空'
  if (/^\\\\/.test(resolved)) return '不允许使用网络共享路径作为工作空间'
  if (CLOUD_PATTERN.test(resolved)) {
    return '工作空间必须放在本地目录，不允许 OneDrive、iCloud、Dropbox、Google Drive 等同步目录'
  }
  const home = os.homedir()
  const mobileDocuments = path.join(home, 'Library', 'Mobile Documents')
  if (resolved.startsWith(mobileDocuments)) {
    return 'iCloud Drive 不允许作为工作空间'
  }
  return null
}
