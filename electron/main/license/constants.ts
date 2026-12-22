// 授权模块常量。与服务端 license-manager 线上部署保持一致。
// 公钥以常量内联，避免被 .gitignore 中的 *.pem 规则排除而导致打包缺文件。
import fs from 'node:fs'
import path from 'node:path'

export const PRODUCT_CODE = 'OBA_LIVE_TOOL'
export const PRODUCT_NAME = 'OBA 直播工具'

// 生产环境：https://oauth.blacktigerai.com（license-manager 线上部署）
// 打包后可在 exe 同目录放 license-server.json（{"server_url":"https://..."}）覆盖，无需重新打包
// 开发调试可用环境变量 OBA_LIVE_TOOL_LICENSE_SERVER 覆盖
export const SERVER_URL = 'https://oauth.blacktigerai.com'

// 与服务端 configs/rsa_public_key.pem 保持一致（各产品共用）
export const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAzBwUKl9EVkDylDZQGzpS
G88vVQkbTmMEu8czRuIgcmZ3gO78MIJdJlQdVlZmoiAd7fE4XhdZqfwEd+HP4TXI
dfLozHoghhFPFwY1taM2vG4nVbCWTCnWYta8jFolC8nvR4eheiK+bv4wZ44Kr10L
JcAWouvtem+CLCgEjX+xdQQ/6drgpsFvMp5lREopgbEHHeTRpWPSVOWeeOVL6ZjF
CxFCafBgxue6inTEl2ahCZCtCJLlb0JtMGVCFAIIL1rYoAqYnyWZsDxtG09ezBuR
d0AKmCXA2SkHWrI064093g7BomxL1V73ZWkDJ00Z8rqgXBqPdvvKYQfIaKYin4d9
rQIDAQAB
-----END PUBLIC KEY-----`

// 授权模式：gate = 启动门禁（未授权只显示激活窗口）
export const LICENSE_MODE = 'gate'
export const LICENSE_ALGORITHM = 'RSA-PSS-SHA256'

// 免费试用：开放 1 天
export const TRIAL_ENABLED = true
export const TRIAL_DAYS = 1

// 离线宽限天数
export const OFFLINE_GRACE_DAYS_TRIAL = 1
export const OFFLINE_GRACE_DAYS_PAID = 7

// 网络请求超时（毫秒）
export const REQUEST_TIMEOUT_MS = 10000

// 心跳兜底间隔（服务端未下发时使用）
export const DEFAULT_HEARTBEAT_SECONDS = 300
export const MIN_HEARTBEAT_SECONDS = 10
export const MAX_HEARTBEAT_SECONDS = 86400

// 时钟回拨容忍（毫秒）
export const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000

export const SUCCESS_CODE = '000000'
export const ALREADY_LICENSED_CODE = '300029'

// 心跳直接判定授权失效的终止错误码
export const TERMINAL_ERROR_CODES = [
  '300006',
  '300007',
  '300013',
  '300014',
  '300015',
  '300016',
  '300019',
]

// 服务端 i18n 对齐的错误码文案
export const ERROR_CODE_MESSAGES: Record<string, string> = {
  '300001': '授权码不存在',
  '300002': '授权码已存在',
  '300003': '授权码已被锁定',
  '300004': '激活数量已达上限',
  '300005': '硬件指纹格式错误',
  '300006': '许可证不存在',
  '300007': '许可证已被撤销',
  '300008': '硬件指纹不匹配',
  '300009': '许可证文件生成失败',
  '300010': '配置参数错误',
  '300013': '激活码已冻结',
  '300014': '激活码已作废',
  '300015': '激活码已过期',
  '300016': '设备绑定已失效，请重新激活',
  '300017': '授权已失效，请重新激活',
  '300018': '激活码已绑定其他设备，请先解绑',
  '300019': '产品不存在或已停用',
  '300020': '激活码与当前产品不匹配',
  '300021': '卡种不存在或已停用',
  '300024': '永久卡无需增加时长',
  '300025': '自助解绑过于频繁，请联系客服',
  '300026': '卡密或设备码不正确',
  '300027': '该设备已领取过试用',
  '300028': '该产品未开放试用',
  '300029': '当前设备已有有效授权，可直接使用',
  '300037': '请求过于频繁，请稍后再试',
  TIMEOUT: '连接授权服务器超时，请检查网络后重试。',
  NETWORK: '无法连接授权服务器，请检查网络后重试。',
  BAD_URL: '授权服务器地址无效，请检查配置。',
  EMPTY_CODE: '请输入激活码。',
}

export function friendlyError(code: string | undefined, fallback?: string): string {
  if (code && ERROR_CODE_MESSAGES[code]) return ERROR_CODE_MESSAGES[code]
  if (fallback?.trim()) return fallback
  return '操作失败，请稍后重试。'
}

/** 读取 JSON 配置中的 server_url；文件不存在或格式错误时返回空串 */
function readServerUrl(jsonPath: string): string {
  try {
    if (!fs.existsSync(jsonPath)) return ''
    const cfg = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
    if (cfg && typeof cfg.server_url === 'string' && cfg.server_url.trim()) {
      return cfg.server_url.trim().replace(/\/+$/, '')
    }
  } catch {
    /* 忽略配置读取失败 */
  }
  return ''
}

/**
 * 解析实际使用的服务器地址，优先级：
 * 环境变量 > exe 同目录 license-server.json > license/config.json > 内置常量
 * exe 同目录配置用于打包后替换域名，无需重新打包。
 */
export function resolveServerUrl(licenseDir: string, exeDir?: string): string {
  const fromEnv = process.env.OBA_LIVE_TOOL_LICENSE_SERVER
  if (fromEnv?.trim()) return fromEnv.trim().replace(/\/+$/, '')

  if (exeDir) {
    const fromExeDir = readServerUrl(path.join(exeDir, 'license-server.json'))
    if (fromExeDir) return fromExeDir
  }

  const fromLicenseDir = readServerUrl(path.join(licenseDir, 'config.json'))
  if (fromLicenseDir) return fromLicenseDir

  return SERVER_URL.replace(/\/+$/, '')
}

export function normalizeHeartbeatSeconds(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_HEARTBEAT_SECONDS
  return Math.min(MAX_HEARTBEAT_SECONDS, Math.max(MIN_HEARTBEAT_SECONDS, Math.floor(n)))
}
