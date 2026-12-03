/** The Windows discovery stages: three install dirs, then the uninstall records (A1: reg query). */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'

import { EXEC_MASK, ENTRYPOINT_REL, execStage, stageReport } from './zcode-desktop-discovery'
import type {
  DiscoveryHost,
  Stage,
  ZcodeDesktopInstallCandidate,
  ZcodeDiscoveryStageReport,
  ZcodeTreeLayout
} from './zcode-desktop-discovery'

export function windowsDiscoveryStages(host: DiscoveryHost): Stage[] {
  return [
    { name: 'windows-dirs', run: () => probeWindowsDirs(host) },
    { name: 'windows-registry', run: () => probeWindowsRegistry(host) }
  ]
}

// discovery_windows.go:60-105 — the per-user tree first, then the per-machine Program Files
// trees; an unset variable leaves the source out so the miss reason names the host honestly.
async function probeWindowsDirs(host: DiscoveryHost): Promise<ZcodeDiscoveryStageReport> {
  const report = stageReport('windows-dirs')
  const roots = [
    host.env.LOCALAPPDATA ? join(host.env.LOCALAPPDATA, 'Programs', 'ZCode') : null,
    host.env.ProgramFiles ? join(host.env.ProgramFiles, 'ZCode') : null,
    host.env['ProgramFiles(x86)'] ? join(host.env['ProgramFiles(x86)'], 'ZCode') : null
  ].filter((root): root is string => root !== null)
  for (const root of roots) {
    const candidate = await windowsTreeCandidateAt(root, 'windows-dir')
    if (candidate) {
      return report.hit(candidate)
    }
  }
  return report.miss(
    roots.length === 0
      ? 'no Windows install dir defined on this host'
      : 'no install dir carries the invariant pair'
  )
}

// The uninstall-registry records (HKCU then HKLM). Output shape per the documented reg.exe
// format: search rows name the full subkey path, value rows are `Name    REG_SZ    Data`. A
// miss here degrades to the three fixed dirs above — recorded, never retried (06-RESEARCH A1;
// the shape is verified on a Windows run, ledger inferred until then).
async function probeWindowsRegistry(host: DiscoveryHost): Promise<ZcodeDiscoveryStageReport> {
  const report = stageReport('windows-registry')
  const uninstallRel = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  const subkeys: string[] = []
  for (const hive of ['HKCU', 'HKLM']) {
    const search = await execStage(host.runner, 'reg', [
      'query',
      `${hive}\\${uninstallRel}`,
      '/s',
      '/f',
      'ZCode',
      '/k'
    ])
    if (!search.ok) {
      continue
    }
    for (const line of search.stdout.split('\n').map((one) => one.trim())) {
      if (line.startsWith(`${hive}\\${uninstallRel}\\`)) {
        subkeys.push(line)
      }
    }
  }
  for (const subkey of subkeys) {
    const location = await execStage(host.runner, 'reg', ['query', subkey, '/v', 'InstallLocation'])
    if (!location.ok) {
      continue
    }
    const path = location.stdout
      .split('\n')
      .map((line) => /^\s*InstallLocation\s+REG_SZ\s+(.+)$/u.exec(line)?.[1]?.trim())
      .find((one): one is string => Boolean(one))
    if (!path) {
      continue
    }
    const candidate = await windowsTreeCandidateAt(path, 'windows-registry')
    if (candidate) {
      return report.hit(candidate)
    }
  }
  return report.miss(
    subkeys.length === 0
      ? 'no ZCode uninstall record (degrades to the three install dirs)'
      : 'no uninstall record carries the invariant pair'
  )
}

async function windowsTreeCandidateAt(
  root: string,
  layout: ZcodeTreeLayout
): Promise<ZcodeDesktopInstallCandidate | null> {
  const binaryPath = join(root, 'ZCode.exe')
  const runtimePath = join(root, ENTRYPOINT_REL)
  const binaryStat = await stat(binaryPath).catch(() => null)
  const entryStat = await stat(runtimePath).catch(() => null)
  if (!binaryStat?.isFile() || (binaryStat.mode & EXEC_MASK) === 0 || !entryStat?.isFile()) {
    return null
  }
  return { kind: 'tree', layout, root, binaryPath, runtimePath }
}
