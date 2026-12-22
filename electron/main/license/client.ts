// 授权服务 HTTP 客户端。统一返回 { ok, code, message, data, httpStatus }。
// 使用 node http/https 直连，不走系统代理、不跟随重定向。
import http from 'node:http'
import https from 'node:https'
import { URL } from 'node:url'
import { friendlyError, REQUEST_TIMEOUT_MS, SUCCESS_CODE } from './constants'

export interface ApiResponse {
  ok: boolean
  code: string
  message: string
  data: Record<string, unknown> | null
  httpStatus: number
}

export interface ActivateOptions {
  serverUrl: string
  authorizationCode: string
  fingerprint: string
  productCode: string
  deviceInfo?: Record<string, string>
  softwareVersion?: string
}

export interface ClaimTrialOptions {
  serverUrl: string
  productCode: string
  fingerprint: string
  clientVersion?: string
}

export interface HeartbeatOptions {
  serverUrl: string
  licenseKey: string
  fingerprint: string
  softwareVersion?: string
  configUpdatedAt?: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function postJson(
  serverUrl: string,
  pathname: string,
  payload: unknown,
): Promise<ApiResponse> {
  return new Promise(resolve => {
    let target: URL
    try {
      target = new URL(pathname, serverUrl.endsWith('/') ? serverUrl : `${serverUrl}/`)
    } catch {
      resolve({
        ok: false,
        code: 'BAD_URL',
        message: friendlyError('BAD_URL'),
        data: null,
        httpStatus: 0,
      })
      return
    }

    const body = Buffer.from(JSON.stringify(payload || {}), 'utf8')
    const isHttps = target.protocol === 'https:'
    const lib = isHttps ? https : http

    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Accept: 'application/json',
          'Accept-Language': 'zh-CN',
          'Content-Length': body.length,
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let parsed: Record<string, unknown> | null = null
          try {
            parsed = raw ? asRecord(JSON.parse(raw)) : null
          } catch {
            parsed = null
          }
          const httpStatus = res.statusCode || 0
          const code =
            parsed && parsed.code !== undefined && parsed.code !== null ? String(parsed.code) : ''
          const message = parsed ? String(parsed.message || parsed.msg || '') : ''
          const data = parsed ? asRecord(parsed.data) : null

          if (code) {
            const ok = code === SUCCESS_CODE && httpStatus === 200
            resolve({
              ok,
              code,
              message: ok ? message : friendlyError(code, message),
              data,
              httpStatus,
            })
            return
          }
          if (httpStatus >= 200 && httpStatus < 300) {
            resolve({ ok: true, code: SUCCESS_CODE, message: '', data: parsed, httpStatus })
            return
          }
          resolve({
            ok: false,
            code: `HTTP_${httpStatus}`,
            message: `授权服务器返回异常状态（${httpStatus}）`,
            data: null,
            httpStatus,
          })
        })
      },
    )

    req.on('timeout', () => {
      req.destroy(new Error('timeout'))
    })

    req.on('error', err => {
      const isTimeout = String(err?.message).includes('timeout')
      const code = isTimeout ? 'TIMEOUT' : 'NETWORK'
      resolve({
        ok: false,
        code,
        message: friendlyError(code),
        data: null,
        httpStatus: 0,
      })
    })

    req.write(body)
    req.end()
  })
}

export function activate(opts: ActivateOptions): Promise<ApiResponse> {
  return postJson(opts.serverUrl, '/api/v1/activate', {
    authorization_code: opts.authorizationCode,
    hardware_fingerprint: opts.fingerprint,
    product_code: opts.productCode,
    device_info: opts.deviceInfo || {},
    software_version: opts.softwareVersion || '',
  })
}

export function claimTrial(opts: ClaimTrialOptions): Promise<ApiResponse> {
  return postJson(opts.serverUrl, '/api/v1/public/trial/claim', {
    product_code: opts.productCode,
    hardware_fingerprint: opts.fingerprint,
    client_version: opts.clientVersion || '',
  })
}

export function heartbeat(opts: HeartbeatOptions): Promise<ApiResponse> {
  const payload: Record<string, unknown> = {
    license_key: opts.licenseKey,
    hardware_fingerprint: opts.fingerprint,
    software_version: opts.softwareVersion || '',
  }
  if (opts.configUpdatedAt) payload.config_updated_at = opts.configUpdatedAt
  return postJson(opts.serverUrl, '/api/v1/heartbeat', payload)
}
