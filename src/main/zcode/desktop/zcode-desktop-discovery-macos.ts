/** The macOS discovery stage: ZCode*.app bundles, newest valid bundle wins (bundle.go invariant). */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { EXEC_MASK, stageReport } from './zcode-desktop-discovery'
import type {
  DiscoveryHost,
  Stage,
  ZcodeDesktopInstallCandidate,
  ZcodeDiscoveryStageReport
} from './zcode-desktop-discovery'

export function macDiscoveryStages(host: DiscoveryHost): Stage[] {
  return [{ name: 'mac-app', run: () => probeMacApps(host) }]
}

async function probeMacApps(host: DiscoveryHost): Promise<ZcodeDiscoveryStageReport> {
  const report = stageReport('mac-app')
  const bundles: { path: string; mtimeMs: number }[] = []
  for (const dir of ['/Applications', join(host.home, 'Applications')]) {
    for (const name of await readdir(dir).catch(() => [])) {
      if (!name.endsWith('.app') || !name.startsWith('ZCode')) {
        continue
      }
      const full = join(dir, name)
      const info = await stat(full).catch(() => null)
      if (info?.isDirectory()) {
        bundles.push({ path: full, mtimeMs: info.mtimeMs })
      }
    }
  }
  bundles.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const bundle of bundles) {
    const candidate = await macAppCandidate(bundle.path)
    if (candidate) {
      return report.hit(candidate)
    }
  }
  return report.miss(
    bundles.length === 0
      ? 'no ZCode*.app bundle under /Applications or ~/Applications'
      : 'every .app bundle missed the invariant pair'
  )
}

// The bundle invariant (bundle.go:6-13): Contents/MacOS/<executable> plus
// Contents/Resources/glm/zcode.cjs. CFBundleExecutable comes from the plist when it is
// XML-readable; the Electron convention covers binary plists (ledger stays inferred until a
// run on macOS exists).
async function macAppCandidate(appPath: string): Promise<ZcodeDesktopInstallCandidate | null> {
  const contents = join(appPath, 'Contents')
  const plist = await readFile(join(contents, 'Info.plist'), 'utf8').catch(() => '')
  const executable =
    /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)?.[1]?.trim() ??
    'ZCode'
  const binaryPath = join(contents, 'MacOS', executable)
  const runtimePath = join(contents, 'Resources', 'glm', 'zcode.cjs')
  const binaryStat = await stat(binaryPath).catch(() => null)
  const entryStat = await stat(runtimePath).catch(() => null)
  if (!binaryStat?.isFile() || (binaryStat.mode & EXEC_MASK) === 0 || !entryStat?.isFile()) {
    return null
  }
  return { kind: 'tree', layout: 'mac-app', root: appPath, binaryPath, runtimePath }
}
