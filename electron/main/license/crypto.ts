// 许可证验签与业务校验。
// 许可证文件格式：base64(JSON { data, signature })，signature 为 data 原文 UTF-8 字节的 RSA-PSS-SHA256 签名。
import { constants as cryptoConstants, verify } from 'node:crypto'
import { OFFLINE_GRACE_DAYS_PAID, OFFLINE_GRACE_DAYS_TRIAL, PUBLIC_KEY_PEM } from './constants'

export interface LicenseValidation {
  valid: boolean
  reason: string
  message?: string
  data: Record<string, unknown> | null
  licenseKey: string
  isTrial: boolean
  isPermanent: boolean
  expiresAt: number | null
  expiresAtRaw: string
  configUpdatedAt: string
  graceDays: number
}

function asString(value: unknown): string {
  return typeof value === 'string'
    ? value
    : value === null || value === undefined
      ? ''
      : String(value)
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1'
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function normalizeEpoch(n: number): number | null {
  if (!Number.isFinite(n) || n <= 0) return null
  return n < 1e12 ? n * 1000 : n
}

/** 支持 unix 秒/毫秒、纯数字字符串、9999-12-31（永久卡）、ISO/日期字符串 */
export function parseDate(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return normalizeEpoch(value)

  const text = String(value).trim()
  if (!text) return null
  if (/^\d+$/.test(text)) return normalizeEpoch(Number(text))
  if (/^9999-12-31/.test(text)) return 253402300799000

  const ts = Date.parse(text)
  return Number.isNaN(ts) ? null : ts
}

export function decodeLicenseFile(licenseText: string): { data: string; signature: string } | null {
  const text = String(licenseText || '').trim()
  if (!text) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(text, 'base64').toString('utf8'))
  } catch {
    return null
  }
  const record = asRecord(parsed)
  if (!record) return null
  const data = typeof record.data === 'string' ? record.data : ''
  const signature = typeof record.signature === 'string' ? record.signature : ''
  if (!data || !signature) return null
  return { data, signature }
}

/** 验签成功返回 data 原文（JSON 字符串），否则返回 null */
export function verifyLicenseFileRaw(
  licenseText: string,
  publicKeyPem = PUBLIC_KEY_PEM,
): string | null {
  const decoded = decodeLicenseFile(licenseText)
  if (!decoded) return null
  try {
    return verify(
      'sha256',
      Buffer.from(decoded.data, 'utf8'),
      {
        key: publicKeyPem,
        padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
        saltLength: 32,
      },
      Buffer.from(decoded.signature, 'base64'),
    )
      ? decoded.data
      : null
  } catch {
    return null
  }
}

/** 验签并解析许可证 data；失败返回 null */
export function verifyLicenseFile(
  licenseText: string,
  publicKeyPem = PUBLIC_KEY_PEM,
): Record<string, unknown> | null {
  const raw = verifyLicenseFileRaw(licenseText, publicKeyPem)
  if (!raw) return null
  try {
    return asRecord(JSON.parse(raw))
  } catch {
    return null
  }
}

/** 校验许可证业务字段（产品、设备、状态、有效期） */
export function validateLicenseData(
  data: Record<string, unknown> | null,
  fingerprint: string,
  productCode: string,
  now = Date.now(),
): LicenseValidation {
  const empty: LicenseValidation = {
    valid: false,
    reason: 'empty_data',
    data: null,
    licenseKey: '',
    isTrial: false,
    isPermanent: false,
    expiresAt: null,
    expiresAtRaw: '',
    configUpdatedAt: '',
    graceDays: OFFLINE_GRACE_DAYS_PAID,
  }
  if (!data) return empty

  const licenseKey = asString(data.license_key || data.license_id)
  const cardType = asString(data.card_type).toLowerCase()
  const cardTypeName = asString(data.card_type_name)
  const isTrial = cardType === 'trial' || cardTypeName.includes('试用')
  const isPermanent = asBoolean(data.is_permanent)
  const status = asString(data.status).toLowerCase()
  const expiresAtRaw = asString(data.end_date || data.expires_at)
  const expiresAt = parseDate(expiresAtRaw)
  const configUpdatedAt = asString(data.config_updated_at)
  const graceDays = isTrial ? OFFLINE_GRACE_DAYS_TRIAL : OFFLINE_GRACE_DAYS_PAID

  const base = {
    data,
    licenseKey,
    isTrial,
    isPermanent,
    expiresAt,
    expiresAtRaw,
    configUpdatedAt,
    graceDays,
  }

  const product = asString(data.product_code)
  if (product && product.toLowerCase() !== productCode.toLowerCase()) {
    return { ...base, valid: false, reason: 'product_mismatch', message: '许可证与当前产品不匹配' }
  }

  const fp = asString(data.hardware_fingerprint)
  if (fp && fp.toLowerCase() !== fingerprint.toLowerCase()) {
    return { ...base, valid: false, reason: 'fingerprint_mismatch', message: '设备指纹不匹配' }
  }

  if (status === 'revoked') {
    return { ...base, valid: false, reason: 'revoked', message: '许可证已被撤销' }
  }
  if (status === 'expired') {
    return { ...base, valid: false, reason: 'status_expired', message: '许可证已过期' }
  }

  if (!isPermanent) {
    if (!expiresAt) {
      return { ...base, valid: false, reason: 'missing_expiry', message: '许可证缺少有效期' }
    }
    if (now > expiresAt) {
      return { ...base, valid: false, reason: 'expired', message: '许可证已过期' }
    }
  }

  return { ...base, valid: true, reason: '' }
}
