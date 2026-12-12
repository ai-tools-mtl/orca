/** Staged per-OS discovery of the ZCode Desktop install (zcode-acp parity rows 32/33). */
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runProcess } from '@orca/process-host'
import type { ProcessResult, ProcessSpec } from '@orca/process-host/process-spec'

import { linuxDiscoveryStages } from './zcode-desktop-discovery-linux'
import { macDiscoveryStages } from './zcode-desktop-discovery-macos'
import { windowsDiscoveryStages } from './zcode-desktop-discovery-windows'

// Port attribution: zcode-acp (Apache-2.0) internal/supervisor — the Linux stage order and
// validation rules (discover_linux.go:41-48 the user-first XDG entry dirs, :56-127 the entry
// probe whose AppImage-family Exec target becomes a seed never a pinned winner, :185-253 the
// version-ranked AppImage stage where only parseable `zcode-<ver>` / `ZCode-<ver>-linux-<arch>`
// names count and an arbitrary name is a version-unknown miss, :474-556 dpkg/opt/rpm), the
// macOS bundle invariant (bundle.go:6-13, :67-113) and the Windows install dirs + uninstall
// records (discovery_windows*.go). Divergence: Orca consumes one typed winner plus per-stage
// miss reports, not zcode-acp's diagnostics rows. Safety (T-06-05/06): a candidate wins only
// with the invariant file pair (the Electron binary plus resources/glm/zcode.cjs), and a
// volatile `/tmp/.mount_*` running-mount path is never adopted — the live Desktop's own mount
// stays untouched. No stage mounts, extracts or writes.

export type ZcodeTreeLayout =
  | 'xdg-entry'
  | 'appimage-unpacked'
  | 'deb'
  | 'opt'
  | 'rpm'
  | 'mac-app'
  | 'windows-dir'
  | 'windows-registry'

export type ZcodeDesktopInstallCandidate =
  | { kind: 'appimage'; appImagePath: string; version: string | null }
  | {
      kind: 'tree'
      layout: ZcodeTreeLayout
      root: string
      binaryPath: string
      runtimePath: string
    }

export type ZcodeDiscoveryStageReport = {
  stage: string
  status: 'hit' | 'miss' | 'not-consulted'
  missReason: string | null
  candidate: ZcodeDesktopInstallCandidate | null
}

export type ZcodeDesktopDiscovery = {
  winner: ZcodeDesktopInstallCandidate | null
  stages: ZcodeDiscoveryStageReport[]
}

export type DiscoveryHost = {
  platform: NodeJS.Platform
  home: string
  env: NodeJS.ProcessEnv
  runner: (spec: ProcessSpec) => Promise<ProcessResult>
}

export type Stage = { name: string; run: () => Promise<ZcodeDiscoveryStageReport> }

export const ENTRYPOINT_REL = join('resources', 'glm', 'zcode.cjs')
export const OPT_DIR = '/opt/ZCode'
export const EXEC_MASK = 0o111
export const STAGE_TIMEOUT_MS = 5_000
export const MAX_OUTPUT_BYTES = 256 * 1024

/** The first valid staged winner plus a coded report for every stage probed (or all-stages-missed). */
export async function discoverZcodeDesktopInstall(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  runner: (spec: ProcessSpec) => Promise<ProcessResult> = runProcess
): Promise<ZcodeDesktopDiscovery> {
  const host: DiscoveryHost = { platform, home, env, runner }
  if (platform === 'linux') {
    return runStageList(linuxDiscoveryStages(host))
  }
  if (platform === 'darwin') {
    return runStageList(macDiscoveryStages(host))
  }
  if (platform === 'win32') {
    return runStageList(windowsDiscoveryStages(host))
  }
  return { winner: null, stages: [] }
}

// Lazy ordered stages: each runs only while no earlier one won (the zcode-acp first-match
// order — probes never merge; a skipped stage records `not-consulted`).
async function runStageList(stageList: readonly Stage[]): Promise<ZcodeDesktopDiscovery> {
  const stages: ZcodeDiscoveryStageReport[] = []
  let winner: ZcodeDesktopInstallCandidate | null = null
  for (const stage of stageList) {
    const report = winner
      ? { stage: stage.name, status: 'not-consulted' as const, missReason: null, candidate: null }
      : await stage.run()
    stages.push(report)
    if (!winner && report.candidate) {
      winner = report.candidate
    }
  }
  return { winner, stages }
}

// --- Shared validation and helpers (consumed by the per-OS stage modules) ---

// The invariant spawn surface (install-discovery.md :38): the Electron binary plus the
// entrypoint at its invariant relative path. A directory that merely looks like an install is
// not an install (T-06-05).
export async function treeCandidateAt(
  root: string,
  binaryName: string,
  layout: ZcodeTreeLayout
): Promise<ZcodeDesktopInstallCandidate | null> {
  if (!root || mountDecoy(root)) {
    return null
  }
  const binaryPath = join(root, binaryName)
  const runtimePath = join(root, ENTRYPOINT_REL)
  const binaryStat = await stat(binaryPath).catch(() => null)
  const entryStat = await stat(runtimePath).catch(() => null)
  if (!binaryStat?.isFile() || (binaryStat.mode & EXEC_MASK) === 0 || !entryStat?.isFile()) {
    return null
  }
  return { kind: 'tree', layout, root, binaryPath, runtimePath }
}

// The volatile running-mount decoy (install-discovery.md row 5): recorded-and-rejected, never
// resolved — the live Desktop pid-mounts here (T-06-06).
export function mountDecoy(path: string): boolean {
  return path.startsWith('/tmp/.mount_')
}

export function stageReport(stage: string) {
  const report: ZcodeDiscoveryStageReport = {
    stage,
    status: 'miss',
    missReason: null,
    candidate: null
  }
  return {
    hit(candidate: ZcodeDesktopInstallCandidate): ZcodeDiscoveryStageReport {
      return { ...report, status: 'hit', candidate }
    },
    miss(missReason: string): ZcodeDiscoveryStageReport {
      return { ...report, missReason }
    }
  }
}

export type StageExecOutcome = { ok: true; stdout: string } | { ok: false; reason: string }

// Fail-closed stage exec (D-09): tight timeout, bounded output, coded failure, never a throw.
export async function execStage(
  runner: (spec: ProcessSpec) => Promise<ProcessResult>,
  program: string,
  args: string[]
): Promise<StageExecOutcome> {
  try {
    const result = await runner({
      program,
      args,
      timeoutMs: STAGE_TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES
    })
    if (result.timedOut) {
      return { ok: false, reason: 'timed out' }
    }
    if (result.code !== 0) {
      return { ok: false, reason: `exited ${result.code ?? 'no-exit'}` }
    }
    return { ok: true, stdout: result.stdout }
  } catch {
    // Child-process output is host-controlled but untrusted; failures stay coded, never echoed.
    return { ok: false, reason: `${program} unavailable` }
  }
}

// Numeric dotted compare (install-discovery.md :32): 3.18.2 > 3.17.1; dev suffixes parse to 0.
export function compareVersions(a: string, b: string): number {
  const as = a.split('.')
  const bs = b.split('.')
  const length = Math.max(as.length, bs.length)
  for (let index = 0; index < length; index += 1) {
    const av = versionComponent(as, index)
    const bv = versionComponent(bs, index)
    if (av !== bv) {
      return av - bv
    }
  }
  return a < b ? -1 : a > b ? 1 : 0
}

function versionComponent(parts: string[], index: number): number {
  const digits = (parts[index] ?? '').match(/^\d+/u)?.[0] ?? '0'
  const parsed = Number.parseInt(digits, 10)
  return Number.isSafeInteger(parsed) ? parsed : 0
}
