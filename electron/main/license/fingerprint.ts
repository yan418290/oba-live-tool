// 设备指纹：Windows 上取 MachineGuid + 物理网卡 MAC，拼接后 SHA-256。
// 取不到时退化为「主机名 + 平台 + 架构」，保证始终有稳定值。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { hostname, networkInterfaces } from 'node:os'
import process from 'node:process'

const VIRTUAL_MAC_PREFIXES = [
  '00:50:56', // VMware
  '00:0c:29', // VMware
  '00:05:69', // VMware
  '00:1c:14', // VMware
  '08:00:27', // VirtualBox
  '0a:00:27', // VirtualBox host-only
  '00:15:5d', // Hyper-V
  '00:1c:42', // Parallels
  '00:03:ff', // Virtual PC
  '02:42', // Docker
  '00:16:3e', // Xen
]

const VIRTUAL_IFACE_PATTERN =
  /(virtual|vmware|vbox|virtualbox|hyper-?v|loopback|bluetooth|wsl|docker|vethernet|tap|tun|teredo|isatap)/i

function readMachineGuid(): string {
  if (process.platform !== 'win32') return ''
  try {
    const out = String(
      execFileSync(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 5000,
        },
      ),
    )
    const match = out.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i)
    return match ? match[1].trim() : ''
  } catch {
    return ''
  }
}

function listPhysicalMacs(): string[] {
  const result: string[] = []
  try {
    const ifaces = networkInterfaces()
    for (const [name, addrs] of Object.entries(ifaces)) {
      if (VIRTUAL_IFACE_PATTERN.test(name)) continue
      for (const addr of addrs || []) {
        if (!addr || addr.internal) continue
        const mac = String(addr.mac || '')
          .toLowerCase()
          .replace(/-/g, ':')
        if (!mac || mac === '00:00:00:00:00:00') continue
        if (VIRTUAL_MAC_PREFIXES.some(p => mac.startsWith(p))) continue
        result.push(mac)
      }
    }
  } catch {
    /* 忽略枚举失败 */
  }
  return Array.from(new Set(result)).sort()
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

let cached = ''

/** 返回稳定的设备指纹（小写 hex） */
export function getFingerprint(): string {
  if (cached) return cached

  const guid = readMachineGuid().toLowerCase()
  const macs = listPhysicalMacs()

  const raw =
    guid || macs.length
      ? `guid=${guid}|mac=${macs.join(',')}`
      : `host=${hostname()}|platform=${process.platform}|arch=${process.arch}`
  cached = sha256Hex(raw)
  return cached
}

/** 用于界面展示的短指纹 */
export function getShortFingerprint(): string {
  const fp = getFingerprint()
  return `${fp.slice(0, 8)}-${fp.slice(8, 12)}-${fp.slice(12, 16)}`
}
