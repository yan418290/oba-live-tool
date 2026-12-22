// 授权编排：本地校验、激活、免费试用、心跳、激活窗口与 IPC。
// 设计原则：fail-closed —— 任何异常都判为未授权，绝不「出错就放行」。

import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import {
  activate as activateRequest,
  claimTrial as claimTrialRequest,
  heartbeat as heartbeatRequest,
} from './client'
import {
  ALREADY_LICENSED_CODE,
  CLOCK_ROLLBACK_TOLERANCE_MS,
  DEFAULT_HEARTBEAT_SECONDS,
  friendlyError,
  normalizeHeartbeatSeconds,
  OFFLINE_GRACE_DAYS_PAID,
  OFFLINE_GRACE_DAYS_TRIAL,
  PRODUCT_CODE,
  PRODUCT_NAME,
  resolveServerUrl,
  TERMINAL_ERROR_CODES,
  TRIAL_DAYS,
  TRIAL_ENABLED,
} from './constants'
import { parseDate, validateLicenseData, verifyLicenseFile } from './crypto'
import { getFingerprint, getShortFingerprint } from './fingerprint'
import { createLicenseStore, type LicenseState, type LicenseStore } from './store'

type Logger = (line: string) => void
type LocalReason =
  'missing' | 'invalid' | 'needs_online' | 'valid' | 'no_local_license' | 'invalid_signature'

interface LocalEvaluation {
  status: 'missing' | 'invalid' | 'needs_online' | 'valid'
  reason: string
  data?: Record<string, unknown> | null
  result?: ReturnType<typeof validateLicenseData>
}

export interface LicenseStatus {
  licensed: boolean
  localStatus: LocalReason
  productCode: string
  productName: string
  fingerprint: string
  shortFingerprint: string
  appVersion: string
  serverUrl: string
  trialEnabled: boolean
  trialDays: number
  isTrial: boolean
  isPermanent: boolean
  expiresAt: string
  remainingSeconds: number | null
}

let store: LicenseStore | null = null
let serverUrl = ''
let appVersion = ''
let logger: Logger = () => {}
let activationWindow: BrowserWindow | null = null
let activationParent: BrowserWindow | null = null
let heartbeatTimer: ReturnType<typeof setTimeout> | null = null
let heartbeatOnInvalid: (() => void) | null = null
let heartbeatStopped = true
let licensed = false
let lastRefreshInvalid = false
let finishingGuard = false
let onActivatedCallback: (() => void) | null = null
let ipcRegistered = false

function log(line: string): void {
  try {
    logger(line)
  } catch {
    /* ignore */
  }
}

function ensureStore(): LicenseStore {
  if (!store) throw new Error('license module not initialized')
  return store
}

function resolveExeDir(): string {
  try {
    return path.dirname(app.getPath('exe'))
  } catch {
    return path.dirname(process.execPath)
  }
}

function getLicenseAssetDir(): string {
  const publicDir = process.env.VITE_PUBLIC || path.join(process.env.APP_ROOT || '', 'dist')
  return path.join(publicDir, 'license')
}

export function init(opts: { userDataDir: string; appVersion?: string; log?: Logger }): void {
  const licenseDir = path.join(opts.userDataDir, 'license')
  store = createLicenseStore(licenseDir)
  serverUrl = resolveServerUrl(licenseDir, resolveExeDir())
  appVersion = opts.appVersion || app.getVersion()
  logger = typeof opts.log === 'function' ? opts.log : () => {}
  log(`license 初始化：product=${PRODUCT_CODE} server=${serverUrl}`)
}

function deviceInfo(): Record<string, string> {
  return {
    os: `${os.type()} ${os.release()}`,
    app_version: appVersion,
    device_name: os.hostname(),
  }
}

/** 校验本地许可证文件（产品、设备、状态、有效期），不检查离线状态记录 */
function evaluateLocalLicenseOnly(): LocalEvaluation {
  const state = ensureStore().readState()
  if (state.invalidated_at) {
    return {
      status: 'invalid',
      reason: String(state.invalidated_reason || 'server_invalidated'),
    }
  }

  const licenseText = ensureStore().readLicense()
  if (!licenseText) return { status: 'missing', reason: 'no_local_license' }

  const data = verifyLicenseFile(licenseText)
  if (!data) return { status: 'invalid', reason: 'invalid_signature' }

  const result = validateLicenseData(data, getFingerprint(), PRODUCT_CODE)
  if (!result.valid) return { status: 'invalid', reason: result.reason, data, result }
  return { status: 'valid', reason: '', data, result }
}

/** 读取本地许可证并与本机、离线宽限比对 */
function evaluateLocal(now = Date.now()): LocalEvaluation {
  const check = evaluateLocalLicenseOnly()
  if (check.status !== 'valid' || !check.result) return check

  const state = ensureStore().readState()
  const last = Number(state.last_success_at || 0)
  const graceDays = check.result.isTrial ? OFFLINE_GRACE_DAYS_TRIAL : OFFLINE_GRACE_DAYS_PAID
  const graceMs = graceDays * 24 * 60 * 60 * 1000

  if (!last) {
    return { ...check, status: 'needs_online', reason: 'no_success_record' }
  }
  if (now < last - CLOCK_ROLLBACK_TOLERANCE_MS) {
    return { ...check, status: 'needs_online', reason: 'clock_rollback' }
  }
  if (now - last > graceMs) {
    return { ...check, status: 'needs_online', reason: 'grace_exceeded' }
  }
  return check
}

function markUnlicensed(reason: string): void {
  licensed = false
  log(`授权失效：${reason}`)
}

/** 服务端判定授权终止（撤销/过期/解绑等）：持久化标记，避免旧 LICENSE 文件被再次放行 */
function invalidateLocal(reason: string): void {
  licensed = false
  try {
    ensureStore().updateState({ invalidated_at: Date.now(), invalidated_reason: reason })
  } catch {
    /* ignore */
  }
  log(`授权失效并已标记：${reason}`)
}

function applyLicenseResponse(data: Record<string, unknown> | null): {
  ok: boolean
  code?: string
  message?: string
} {
  if (!data?.license_file) {
    return { ok: false, code: 'EMPTY_LICENSE', message: '授权服务器未返回许可证文件' }
  }

  const licenseText = String(data.license_file)
  const record = verifyLicenseFile(licenseText)
  if (!record) {
    return { ok: false, code: 'INVALID_LICENSE', message: '下发的许可证文件验签失败' }
  }
  const validation = validateLicenseData(record, getFingerprint(), PRODUCT_CODE)
  if (!validation.valid) {
    return {
      ok: false,
      code: 'INVALID_LICENSE',
      message: validation.message || '下发的许可证与本机不匹配或已失效',
    }
  }

  const current = ensureStore().readState()
  const expiresAtRaw = validation.expiresAtRaw || String(data.expires_at || '')
  const heartbeatInterval = normalizeHeartbeatSeconds(
    data.heartbeat_interval ?? record.heartbeat_interval ?? DEFAULT_HEARTBEAT_SECONDS,
  )
  ensureStore().writeLicense(licenseText)
  ensureStore().updateState({
    license_key: validation.licenseKey || String(data.license_key || ''),
    license_id: String(record.license_id || data.license_id || ''),
    product_code: String(record.product_code || data.product_code || PRODUCT_CODE),
    is_trial: validation.isTrial,
    is_permanent: validation.isPermanent,
    expires_at: expiresAtRaw,
    expires_at_ms: validation.expiresAt,
    remaining_seconds: Number(data.remaining_seconds || 0),
    heartbeat_interval: heartbeatInterval,
    last_success_at: Date.now(),
    fingerprint: getFingerprint(),
    server_url: serverUrl,
    config_updated_at: validation.configUpdatedAt || String(data.config_updated_at || ''),
    activated_at: current.activated_at || new Date().toISOString(),
    invalidated_at: null,
    invalidated_reason: null,
  })
  licensed = true
  return { ok: true }
}

async function refreshFromServer(): Promise<boolean> {
  lastRefreshInvalid = false
  const state = ensureStore().readState()
  const licenseKey = String(state.license_key || '')
  if (!licenseKey) {
    lastRefreshInvalid = true
    markUnlicensed('missing_license_key')
    return false
  }

  const res = await heartbeatRequest({
    serverUrl,
    licenseKey,
    fingerprint: getFingerprint(),
    softwareVersion: appVersion,
    configUpdatedAt: state.config_updated_at ? String(state.config_updated_at) : undefined,
  })

  if (!res.ok) {
    if (res.code === ALREADY_LICENSED_CODE) {
      // 服务端认为当前设备已有有效授权：本地许可证完整有效时刷新最近成功时间
      const check = evaluateLocalLicenseOnly()
      if (check.status === 'valid') {
        ensureStore().updateState({ last_success_at: Date.now() })
        const after = evaluateLocal()
        if (after.status === 'valid') {
          licensed = true
          return true
        }
      }
      log(`心跳返回 300029，但本地许可证不可用：${check.reason}`)
      return false
    }
    if (TERMINAL_ERROR_CODES.includes(res.code)) {
      lastRefreshInvalid = true
      invalidateLocal(res.code)
      return false
    }
    log(`心跳失败（${res.code}）：${res.message}`)
    return false
  }

  const data = res.data || {}

  if (data.config_updated && data.license_file) {
    const licenseText = String(data.license_file)
    const record = verifyLicenseFile(licenseText)
    const validation = record ? validateLicenseData(record, getFingerprint(), PRODUCT_CODE) : null
    if (!record || !validation?.valid) {
      log(`心跳下发的新许可证校验失败：${validation ? validation.reason : 'invalid_signature'}`)
      return false
    }
    const expiresAtRaw =
      validation.expiresAtRaw || String(data.expires_at || record.expires_at || '')
    ensureStore().writeLicense(licenseText)
    ensureStore().updateState({
      license_key: validation.licenseKey || licenseKey,
      license_id: String(record.license_id || state.license_id || ''),
      product_code: String(record.product_code || PRODUCT_CODE),
      is_trial: validation.isTrial,
      is_permanent: validation.isPermanent,
      expires_at: expiresAtRaw,
      expires_at_ms: validation.expiresAt,
      config_updated_at:
        validation.configUpdatedAt ||
        String(data.config_updated_at || state.config_updated_at || ''),
    })
    log('心跳下发新许可证，已验签并覆盖本地文件')
  }

  if (data.status && String(data.status).toLowerCase() !== 'active') {
    lastRefreshInvalid = true
    invalidateLocal(`status_${data.status}`)
    return false
  }

  const patch: LicenseState = { last_success_at: Date.now() }
  if (data.heartbeat_interval !== undefined) {
    patch.heartbeat_interval = normalizeHeartbeatSeconds(data.heartbeat_interval)
  }
  if (data.expires_at) {
    patch.expires_at = String(data.expires_at)
    patch.expires_at_ms = parseDate(data.expires_at)
  }
  if (typeof data.is_permanent === 'boolean') patch.is_permanent = data.is_permanent
  if (typeof data.remaining_seconds === 'number') patch.remaining_seconds = data.remaining_seconds
  ensureStore().updateState(patch)

  const after = evaluateLocal()
  if (after.status !== 'valid') {
    lastRefreshInvalid = true
    invalidateLocal(after.reason)
    return false
  }
  licensed = true
  return true
}

/** 启动门禁：返回 true 表示可以进入主界面 */
export async function ensureActivated(): Promise<boolean> {
  try {
    const local = evaluateLocal()
    if (local.status === 'valid') {
      licensed = true
      log('本地许可证校验通过')
      return true
    }
    log(`本地许可证不可用：${local.reason}`)

    if (local.status === 'needs_online') {
      const ok = await refreshFromServer()
      if (ok) {
        log('联网复核通过')
        return true
      }
    }
  } catch (err) {
    log(`授权检查异常：${err instanceof Error ? err.message : String(err)}`)
  }
  licensed = false
  return false
}

function scheduleHeartbeat(): void {
  if (heartbeatStopped) return
  const state = ensureStore().readState()
  const seconds = normalizeHeartbeatSeconds(state.heartbeat_interval)

  heartbeatTimer = setTimeout(async () => {
    if (heartbeatStopped) return
    try {
      await refreshFromServer()
    } catch (err) {
      log(`心跳异常：${err instanceof Error ? err.message : String(err)}`)
    }
    if (lastRefreshInvalid) {
      heartbeatStopped = true
      if (typeof heartbeatOnInvalid === 'function') heartbeatOnInvalid()
      return
    }
    scheduleHeartbeat()
  }, seconds * 1000)
  if (heartbeatTimer && typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref()
}

export function startHeartbeat(onInvalid?: () => void): void {
  stopHeartbeat()
  heartbeatOnInvalid = typeof onInvalid === 'function' ? onInvalid : null
  heartbeatStopped = false
  // 启动后延迟 5 秒做一次，再按服务端下发间隔循环
  heartbeatTimer = setTimeout(async () => {
    if (heartbeatStopped) return
    try {
      await refreshFromServer()
    } catch (err) {
      log(`心跳异常：${err instanceof Error ? err.message : String(err)}`)
    }
    if (lastRefreshInvalid) {
      heartbeatStopped = true
      if (heartbeatOnInvalid) heartbeatOnInvalid()
      return
    }
    scheduleHeartbeat()
  }, 5000)
  if (heartbeatTimer && typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref()
}

export function stopHeartbeat(): void {
  heartbeatStopped = true
  if (heartbeatTimer) {
    clearTimeout(heartbeatTimer)
    heartbeatTimer = null
  }
}

export function getStatus(): LicenseStatus {
  if (!store) {
    return {
      licensed: false,
      localStatus: 'missing',
      productCode: PRODUCT_CODE,
      productName: PRODUCT_NAME,
      fingerprint: getFingerprint(),
      shortFingerprint: getShortFingerprint(),
      appVersion,
      serverUrl,
      trialEnabled: TRIAL_ENABLED,
      trialDays: TRIAL_DAYS,
      isTrial: false,
      isPermanent: false,
      expiresAt: '',
      remainingSeconds: null,
    }
  }
  const state = ensureStore().readState()
  const local = evaluateLocal()
  const isPermanent = Boolean(state.is_permanent)
  const expiresAtMs = Number(state.expires_at_ms || 0) || null
  const now = Date.now()
  return {
    licensed: licensed || local.status === 'valid',
    localStatus: local.status,
    productCode: PRODUCT_CODE,
    productName: PRODUCT_NAME,
    fingerprint: getFingerprint(),
    shortFingerprint: getShortFingerprint(),
    appVersion,
    serverUrl,
    trialEnabled: TRIAL_ENABLED,
    trialDays: TRIAL_DAYS,
    isTrial: Boolean(state.is_trial),
    isPermanent,
    expiresAt: String(state.expires_at || ''),
    remainingSeconds:
      !isPermanent && expiresAtMs ? Math.max(0, Math.floor((expiresAtMs - now) / 1000)) : null,
  }
}

function registerIpc(): void {
  if (ipcRegistered) return
  ipcRegistered = true

  for (const channel of [
    'license:get-status',
    'license:activate',
    'license:claim-trial',
    'license:finish',
    'license:quit',
  ]) {
    ipcMain.removeHandler(channel)
  }

  ipcMain.handle('license:get-status', () => getStatus())

  ipcMain.handle('license:activate', async (_event, code: unknown) => {
    const authorizationCode = String(code || '').trim()
    if (!authorizationCode) {
      return { ok: false, code: 'EMPTY_CODE', message: friendlyError('EMPTY_CODE') }
    }
    const res = await activateRequest({
      serverUrl,
      productCode: PRODUCT_CODE,
      authorizationCode,
      fingerprint: getFingerprint(),
      deviceInfo: deviceInfo(),
      softwareVersion: appVersion,
    })
    if (!res.ok) {
      return { ok: false, code: res.code, message: friendlyError(res.code, res.message) }
    }
    const applied = applyLicenseResponse(res.data)
    if (!applied.ok) return applied
    log('激活成功')
    return { ok: true, status: getStatus() }
  })

  ipcMain.handle('license:claim-trial', async () => {
    if (!TRIAL_ENABLED) {
      return { ok: false, code: '300028', message: friendlyError('300028') }
    }
    const res = await claimTrialRequest({
      serverUrl,
      productCode: PRODUCT_CODE,
      fingerprint: getFingerprint(),
      clientVersion: appVersion,
    })
    if (!res.ok) {
      if (res.code === ALREADY_LICENSED_CODE) {
        const local = evaluateLocal()
        if (local.status === 'valid' || local.status === 'needs_online') {
          ensureStore().updateState({ last_success_at: Date.now() })
          licensed = true
          return { ok: true, alreadyLicensed: true, status: getStatus() }
        }
        return {
          ok: false,
          code: res.code,
          message: '当前设备已有有效授权，但本地许可证缺失或不匹配，请使用激活码重新激活或联系客服',
        }
      }
      return { ok: false, code: res.code, message: friendlyError(res.code, res.message) }
    }
    const applied = applyLicenseResponse(res.data)
    if (!applied.ok) return applied
    log('试用领取成功')
    return { ok: true, status: getStatus() }
  })

  ipcMain.handle('license:finish', () => {
    // 渲染进程确认已授权后调用：先隐藏激活窗，等主窗口创建完成后再销毁，
    // 避免「最后一个窗口关闭」触发应用退出。
    if (!licensed) {
      const local = evaluateLocal()
      if (local.status === 'valid') licensed = true
    }
    if (!licensed) {
      return { ok: false, code: 'NOT_LICENSED', message: '尚未完成授权' }
    }

    const cb = onActivatedCallback
    onActivatedCallback = null
    if (activationWindow && !activationWindow.isDestroyed()) {
      activationWindow.hide()
    }
    if (typeof cb === 'function' && !finishingGuard) {
      finishingGuard = true
      setTimeout(() => {
        finishingGuard = false
        cb()
      }, 80)
    }
    return { ok: true }
  })

  ipcMain.handle('license:quit', () => {
    app.quit()
    return { ok: true }
  })
}

export function openActivationWindow(options?: {
  parent?: BrowserWindow | null
  onActivated?: () => void
}): BrowserWindow {
  registerIpc()
  onActivatedCallback =
    options && typeof options.onActivated === 'function' ? options.onActivated : null
  activationParent = options?.parent || null

  if (activationWindow && !activationWindow.isDestroyed()) {
    activationWindow.focus()
    return activationWindow
  }

  const assetDir = getLicenseAssetDir()
  activationWindow = new BrowserWindow({
    width: 560,
    height: 700,
    resizable: false,
    maximizable: false,
    minimizable: true,
    title: `${PRODUCT_NAME} - 授权`,
    backgroundColor: '#0a0a0a',
    parent: activationParent || undefined,
    modal: false,
    show: false,
    autoHideMenuBar: true,
    icon: process.env.VITE_PUBLIC ? path.join(process.env.VITE_PUBLIC, 'favicon.ico') : undefined,
    webPreferences: {
      preload: path.join(assetDir, 'preload-activate.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  activationWindow.once('ready-to-show', () => {
    if (activationWindow && !activationWindow.isDestroyed()) activationWindow.show()
  })

  activationWindow.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (isMainFrame === false) return
      log(`激活窗口加载失败（${errorCode}）：${errorDescription}`)
      dialog.showErrorBox(
        '授权窗口加载失败',
        `无法加载授权页面（${errorDescription}），请重新安装软件。`,
      )
      app.quit()
    },
  )

  activationWindow.on('closed', () => {
    activationWindow = null
    onActivatedCallback = null
    if (!licensed) {
      app.quit()
    }
  })

  activationWindow.loadFile(path.join(assetDir, 'activate.html'), { query: { v: appVersion } })
  return activationWindow
}

export function closeActivationWindow(): void {
  const current = activationWindow
  activationWindow = null
  if (current && !current.isDestroyed()) {
    current.close()
  }
}

/** gate 模式下能进入主界面即代表已授权 */
export function guard(_action?: string): boolean {
  return licensed || evaluateLocal().status === 'valid'
}
