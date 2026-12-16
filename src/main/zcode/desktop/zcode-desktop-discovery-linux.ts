/** The five Linux discovery stages, in zcode-acp's documented order (discover_linux.go). */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import {
  ENTRYPOINT_REL,
  OPT_DIR,
  compareVersions,
  execStage,
  mountDecoy,
  stageReport,
  treeCandidateAt
} from './zcode-desktop-discovery'
import type {
  DiscoveryHost,
  Stage,
  ZcodeDesktopInstallCandidate,
  ZcodeDiscoveryStageReport
} from './zcode-desktop-discovery'

const APPIMAGE_SUFFIX = '.AppImage'
const UNPACKED_DIR_NAME = 'squashfs-root'
const EXEC_MASK = 0o111

export function linuxDiscoveryStages(host: DiscoveryHost): Stage[] {
  // The seeds carry AppImage-family Exec targets from the entry probe to the ranked stage.
  const seeds: string[] = []
  return [
    { name: 'xdg-entry', run: () => probeXdgEntry(host, seeds) },
    { name: 'appimage-stage', run: () => probeAppImageStage(host, seeds) },
    { name: 'dpkg', run: () => probeDpkg(host) },
    { name: 'opt-path', run: () => probeOptPath() },
    { name: 'rpm', run: () => probeRpm(host) }
  ]
}

// Stage 1: the desktop entry. An AppImage-family Exec target becomes a seed for the ranked
// stage, never a pinned winner (a stale entry must not pin an older backend — discover_linux.go:56-127).
async function probeXdgEntry(
  host: DiscoveryHost,
  seeds: string[]
): Promise<ZcodeDiscoveryStageReport> {
  const report = stageReport('xdg-entry')
  const query = await execStage(host.runner, 'xdg-mime', [
    'query',
    'default',
    'x-scheme-handler/zcode'
  ])
  if (!query.ok) {
    return report.miss(`xdg-mime query failed: ${query.reason}`)
  }
  const entryName = query.stdout.trim()
  if (!entryName) {
    return report.miss('no default handler for x-scheme-handler/zcode')
  }
  const entryPath = await findDesktopEntry(xdgEntryDirs(host.home), entryName)
  if (!entryPath) {
    return report.miss(`default handler ${entryName} not found in the xdg entry search order`)
  }
  const execBinary = await desktopEntryExec(entryPath)
  if (!execBinary) {
    return report.miss(`entry ${entryPath} has no Exec line`)
  }
  const resolved = await realpath(execBinary).catch(() => null)
  if (!resolved) {
    return report.miss(`Exec target ${execBinary} unresolvable`)
  }
  if (mountDecoy(resolved)) {
    return report.miss(`rejected volatile mount Exec target ${resolved}`)
  }
  if (resolved.endsWith(APPIMAGE_SUFFIX)) {
    seeds.push(resolved)
    return report.miss(
      `default handler points at a packed AppImage (${resolved}; fed to the AppImage ranking)`
    )
  }
  if (basename(dirname(resolved)) === UNPACKED_DIR_NAME) {
    seeds.push(dirname(resolved))
    return report.miss(
      `default handler points at an unpacked ${UNPACKED_DIR_NAME} tree (fed to the AppImage ranking)`
    )
  }
  const candidate = await treeCandidateAt(dirname(resolved), 'zcode', 'xdg-entry')
  return candidate
    ? report.hit(candidate)
    : report.miss(
        `Exec target ${resolved} does not carry the invariant pair (zcode + ${ENTRYPOINT_REL})`
      )
}

// Stage 2: version-ranked AppImage layout over the home Applications dir plus entry seeds
// (discover_linux.go:185-253; the ranking: newest version, then unpacked tree < symlink <
// packed file, then display path).
async function probeAppImageStage(
  host: DiscoveryHost,
  seeds: string[]
): Promise<ZcodeDiscoveryStageReport> {
  const report = stageReport('appimage-stage')
  // One candidate per path: a seed and its scan hit are one backend (discover_linux.go's dedupe).
  const paths = [...new Set([...(await scannedAppImageCandidates(host.home)), ...seeds])]
  const evaluated = await Promise.all(paths.map(evaluateAppImageCandidate))
  const ranked = evaluated
    .filter((one): one is RankedAppImage => one !== null)
    .sort(compareAppImageCandidates)
  const winner = ranked.find((one) => one.candidate !== null)?.candidate
  if (!winner) {
    return report.miss(
      paths.length === 0
        ? 'no AppImage-layout candidate on this host'
        : 'every AppImage-layout candidate missed'
    )
  }
  return report.hit(winner)
}

type RankedAppImage = {
  version: string
  rank: number
  display: string
  candidate: ZcodeDesktopInstallCandidate | null
}

function compareAppImageCandidates(a: RankedAppImage, b: RankedAppImage): number {
  const order = compareVersions(b.version, a.version) // newest first; an empty version sorts last
  if (order !== 0) {
    return order
  }
  if (a.rank !== b.rank) {
    return a.rank - b.rank
  }
  return a.display < b.display ? -1 : a.display > b.display ? 1 : 0
}

// discover_linux.go's defaultAppDirs: packed ZCode*.AppImage files and unpacked
// zcode-*/squashfs-root trees under ~/Applications.
async function scannedAppImageCandidates(home: string): Promise<string[]> {
  const apps = join(home, 'Applications')
  const entries = await readdir(apps).catch(() => [])
  const paths: string[] = []
  for (const name of entries) {
    const full = join(apps, name)
    if (name.endsWith(APPIMAGE_SUFFIX)) {
      paths.push(full)
      continue
    }
    const unpacked = join(full, UNPACKED_DIR_NAME)
    if (name.startsWith('zcode-') && (await isDirectory(unpacked))) {
      paths.push(unpacked)
    }
  }
  return paths
}

async function evaluateAppImageCandidate(display: string): Promise<RankedAppImage | null> {
  if (mountDecoy(display)) {
    return null
  }
  if (display.endsWith(APPIMAGE_SUFFIX)) {
    return evaluatePackedAppImage(display)
  }
  if (basename(dirname(display)) === UNPACKED_DIR_NAME) {
    return evaluateUnpackedAppImage(display)
  }
  return null
}

// discover_linux.go's D-12 file-level bar: resolvable, regular, executable, non-volatile, and a
// parseable `ZCode-<ver>-linux-<arch>` name (an arbitrary name is a version-unknown miss).
async function evaluatePackedAppImage(display: string): Promise<RankedAppImage | null> {
  const link = await lstat(display).catch(() => null)
  if (!link) {
    return null
  }
  const rank = link.isSymbolicLink() ? 1 : 2
  const resolved = await realpath(display).catch(() => null)
  if (!resolved || mountDecoy(resolved)) {
    return null
  }
  const info = await stat(resolved).catch(() => null)
  if (!info?.isFile() || (info.mode & EXEC_MASK) === 0) {
    return null
  }
  const version = packedAppImageVersion(resolved)
  if (!version) {
    return null
  }
  return {
    version,
    rank,
    display,
    candidate: { kind: 'appimage', appImagePath: resolved, version }
  }
}

async function evaluateUnpackedAppImage(display: string): Promise<RankedAppImage | null> {
  const resolved = await realpath(display).catch(() => null)
  if (!resolved || mountDecoy(resolved)) {
    return null
  }
  const version = dirVersion(resolved)
  if (!version) {
    return null
  }
  const candidate = await treeCandidateAt(resolved, 'zcode', 'appimage-unpacked')
  return candidate ? { version, rank: 0, display, candidate } : null
}

// Stage 3: the dpkg database. An rc-state remnant answers with an empty file list and falls
// through to opt-path (discover_linux.go:474-508).
async function probeDpkg(host: DiscoveryHost): Promise<ZcodeDiscoveryStageReport> {
  const report = stageReport('dpkg')
  const status = await execStage(host.runner, 'dpkg-query', ['-W', '-f=${Status}', 'zcode'])
  if (!status.ok) {
    return report.miss(`dpkg query failed: ${status.reason}`)
  }
  const fields = status.stdout.trim().split(/\s+/u)
  if (fields[0] !== 'install' || fields[2] !== 'installed') {
    return report.miss('rc remnant or absent (not install ok installed)')
  }
  const files = await execStage(host.runner, 'dpkg', ['-L', 'zcode'])
  if (!files.ok) {
    return report.miss(`dpkg -L zcode failed: ${files.reason}`)
  }
  const listed = files.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (listed.length === 0) {
    return report.miss('empty package file list — falling through to opt-path')
  }
  const entry = join(OPT_DIR, ENTRYPOINT_REL)
  if (!listed.includes(entry)) {
    return report.miss(`package file list has ${listed.length} entries, none naming ${entry}`)
  }
  const candidate = await treeCandidateAt(OPT_DIR, 'zcode', 'deb')
  return candidate
    ? report.hit(candidate)
    : report.miss(`package files present but no invariant pair at ${OPT_DIR}`)
}

// Stage 4: the package-family root checked directly (the documented fallback for an rc remnant).
async function probeOptPath(): Promise<ZcodeDiscoveryStageReport> {
  const report = stageReport('opt-path')
  const candidate = await treeCandidateAt(OPT_DIR, 'zcode', 'opt')
  return candidate
    ? report.hit(candidate)
    : report.miss(`no invariant tree at ${OPT_DIR} (zcode or ${ENTRYPOINT_REL} missing)`)
}

// Stage 5: the rpm database where applicable; absent rpm is an honest miss on Ubuntu.
async function probeRpm(host: DiscoveryHost): Promise<ZcodeDiscoveryStageReport> {
  const report = stageReport('rpm')
  const query = await execStage(host.runner, 'rpm', ['-q', 'zcode'])
  if (!query.ok) {
    return report.miss(`rpm unavailable on this host: ${query.reason}`)
  }
  const identity = query.stdout.trim()
  if (!identity) {
    return report.miss('rpm package absent')
  }
  const candidate = await treeCandidateAt(OPT_DIR, 'zcode', 'rpm')
  return candidate
    ? report.hit(candidate)
    : report.miss(`rpm ${identity} but no invariant tree at ${OPT_DIR}`)
}

// discover_linux.go:41-48 — the user dir first, then the system dirs.
function xdgEntryDirs(home: string): string[] {
  return [
    join(home, '.local', 'share', 'applications'),
    '/usr/local/share/applications',
    '/usr/share/applications'
  ]
}

async function findDesktopEntry(dirs: string[], entryName: string): Promise<string | null> {
  for (const dir of dirs) {
    const path = join(dir, entryName)
    const info = await stat(path).catch(() => null)
    if (info?.isFile()) {
      return path
    }
  }
  return null
}

// The Exec line's binary field: the quoted path when present, else the first field.
async function desktopEntryExec(path: string): Promise<string | null> {
  const data = await readFile(path, 'utf8').catch(() => null)
  if (data === null) {
    return null
  }
  for (const line of data.split('\n')) {
    if (!line.startsWith('Exec=')) {
      continue
    }
    const value = line.slice(5)
    if (value.startsWith('"')) {
      return /"([^"]+)"/u.exec(value)?.[1] ?? null
    }
    return value.trim().split(/\s+/u)[0] || null
  }
  return null
}

// `ZCode-<ver>-linux-<arch>.AppImage`; empty when the resolved name does not match.
function packedAppImageVersion(path: string): string | null {
  const base = basename(path)
  if (!base.endsWith(APPIMAGE_SUFFIX)) {
    return null
  }
  const rest = base.slice(0, -APPIMAGE_SUFFIX.length)
  if (!rest.startsWith('ZCode-')) {
    return null
  }
  const [ver, arch] = rest.slice(6).split('-linux-')
  return ver && arch ? ver : null
}

// The unpacked copy's parent must be `zcode-<ver>`; an arbitrary parent name is a miss.
function dirVersion(path: string): string | null {
  const name = basename(dirname(path))
  const ver = name.startsWith('zcode-') ? name.slice(6) : ''
  return ver || null
}

async function isDirectory(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null)
  return info?.isDirectory() ?? false
}
