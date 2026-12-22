// 本地许可证与状态存储：<userData>/license/LICENSE 与 state.json，原子写（tmp + rename）。
import fs from 'node:fs'
import path from 'node:path'

export type LicenseState = Record<string, unknown>

export interface LicenseStore {
  directory: string
  licenseFile: string
  stateFile: string
  readLicense(): string
  writeLicense(licenseText: string): void
  readState(): LicenseState
  writeState(state: LicenseState): void
  updateState(patch: LicenseState): LicenseState
  clear(): void
}

function atomicWrite(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp`
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, filePath)
}

export function createLicenseStore(directory: string): LicenseStore {
  const licenseFile = path.join(directory, 'LICENSE')
  const stateFile = path.join(directory, 'state.json')

  const ensureDir = () => {
    fs.mkdirSync(directory, { recursive: true })
  }

  const store: LicenseStore = {
    directory,
    licenseFile,
    stateFile,

    readLicense(): string {
      try {
        return fs.readFileSync(licenseFile, 'utf8').trim()
      } catch {
        return ''
      }
    },

    writeLicense(licenseText: string): void {
      ensureDir()
      atomicWrite(licenseFile, String(licenseText || '').trim())
    },

    readState(): LicenseState {
      try {
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as LicenseState)
          : {}
      } catch {
        return {}
      }
    },

    writeState(state: LicenseState): void {
      ensureDir()
      const next: LicenseState = {
        ...(state || {}),
        updated_at: new Date().toISOString(),
      }
      atomicWrite(stateFile, JSON.stringify(next, null, 2))
    },

    updateState(patch: LicenseState): LicenseState {
      const next: LicenseState = { ...store.readState(), ...patch }
      store.writeState(next)
      return next
    },

    clear(): void {
      for (const file of [licenseFile, stateFile]) {
        try {
          fs.rmSync(file, { force: true })
        } catch {
          /* 忽略清理失败 */
        }
      }
    },
  }

  return store
}
