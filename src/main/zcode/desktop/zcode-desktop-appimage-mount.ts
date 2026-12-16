/** Read-only mount of a packed ZCode Desktop AppImage through the bundle's own `--appimage-mount`. */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProcess, spawnProcess } from '@orca/process-host'
import type { ChildProcess } from 'node:child_process'
import type { ProcessResult, ProcessSpec } from '@orca/process-host/process-spec'

// Port attribution: zcode-acp (Apache-2.0) internal/supervisor/mount.go — the private 0700
// TMPDIR base so the runtime's `.mount_*` dir is ours and the mount line is accepted only as an
// absolute `.mount_*` directory one component under that base (:46-60, :295-310), the helper
// env allowlist PATH/HOME/TMPDIR (:859-881); plus the AppImage documentation: `--appimage-mount`
// mounts read-only and prints the mountpoint on stdout — `--appimage-extract` is never used.
// The spawn protocol is the phase-2 probe transcription (probes/00-launch-route.mjs under
// git-excluded .planning/ — convention source, never imported): spawn `[AppImage, --appimage-mount]`,
// read the first stdout line, kill the helper and `fusermount -u` in the caller's finally.
// Mount-loss supervision (zcode-acp mount.go:807-840) is DEFERRED (planner decision on research
// open question Q4): SC1 requires mount-at-launch plus resolved-path logging, not mount
// lifecycle watching. The helper is a child of this host, so a host exit tears the mount down.
const MOUNT_READY_TIMEOUT_MS = 20_000
const UNMOUNT_TIMEOUT_MS = 15_000
const UNMOUNT_ATTEMPTS = 2
const UNMOUNT_RETRY_DELAY_MS = 1_000
const MAX_OUTPUT_BYTES = 4096
// mount.go's fallback when the parent carries no usable PATH — libfuse's fusermount must resolve.
const HELPER_PATH_FALLBACK = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

export type ZcodeDesktopAppImageMount = {
  mountPoint: string
  /** Kill the helper, `fusermount -u`, verify absence; idempotent, safe in a finally. */
  unmount: () => Promise<boolean>
}

export type ZcodeDesktopAppImageMountResult = ZcodeDesktopAppImageMount | { failure: string }

export async function mountZcodeDesktopAppImage(
  appImagePath: string,
  runner: (spec: ProcessSpec) => Promise<ProcessResult> = runProcess
): Promise<ZcodeDesktopAppImageMountResult> {
  if (process.platform !== 'linux') {
    return { failure: 'unsupported-platform' }
  }
  let base: string | null = null
  let helper: ChildProcess | null = null
  let released = false
  try {
    base = await mkdtemp(join(tmpdir(), 'orca-zcode-appimage-'))
    helper = spawnProcess({
      program: appImagePath,
      args: ['--appimage-mount'],
      stdio: ['ignore', 'pipe', 'pipe'],
      env: helperEnvironment(base)
    })
    const mountPoint = await firstStdoutLine(helper, MOUNT_READY_TIMEOUT_MS)
    if (!isOwnedMountDir(mountPoint, base)) {
      return { failure: 'mount-line-untrusted' }
    }
    return {
      mountPoint,
      unmount: async () => {
        if (released) {
          return true
        }
        released = true
        const unmounted = await unmountAndVerify(mountPoint, helper, runner).catch(() => false)
        if (base !== null) {
          await rm(base, { recursive: true, force: true }).catch(() => undefined)
        }
        return unmounted
      }
    }
  } catch (error) {
    helper?.kill('SIGKILL')
    if (base !== null) {
      await rm(base, { recursive: true, force: true }).catch(() => undefined)
    }
    return { failure: error instanceof Error ? error.message : 'mount-failed' }
  }
}

// Allowlist by construction (mount.go:859-881): PATH from this host, HOME when present,
// TMPDIR the private base — APPIMAGE_EXTRACT_AND_RUN and every other key stay out.
function helperEnvironment(base: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH?.trim() || HELPER_PATH_FALLBACK,
    TMPDIR: base
  }
  if (process.env.HOME) {
    env.HOME = process.env.HOME
  }
  return env
}

function firstStdoutLine(helper: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolveLine, rejectLine) => {
    let out = ''
    let settled = false
    const settle = (action: () => void): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      action()
    }
    const timer = setTimeout(() => {
      helper.kill('SIGKILL')
      settle(() => rejectLine(new Error(`no mountpoint within ${timeoutMs}ms`)))
    }, timeoutMs)
    helper.stdout?.setEncoding('utf8')
    helper.stdout?.on('data', (chunk: string) => {
      out += chunk
      const end = out.indexOf('\n')
      if (end !== -1) {
        settle(() => resolveLine(out.slice(0, end).trim()))
      }
    })
    helper.once('exit', (code) => {
      settle(() => rejectLine(new Error(`mount helper exited early (code ${code})`)))
    })
    helper.once('error', (error) => {
      settle(() => rejectLine(error))
    })
  })
}

// A mount line that is not an absolute `.mount_*` directory directly under our base is
// untrusted input to the launch path — reject it (mount.go's acceptance rule).
function isOwnedMountDir(mountPoint: string, base: string): boolean {
  return (
    mountPoint.startsWith('/') &&
    mountPoint.startsWith(`${base}/`) &&
    /^\.mount_[^/]+$/u.test(mountPoint.slice(base.length + 1))
  )
}

async function unmountAndVerify(
  mountPoint: string,
  helper: ChildProcess | null,
  runner: (spec: ProcessSpec) => Promise<ProcessResult>
): Promise<boolean> {
  helper?.kill('SIGKILL')
  for (let attempt = 0; attempt < UNMOUNT_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await delay(UNMOUNT_RETRY_DELAY_MS)
    }
    await runner({
      program: 'fusermount',
      args: ['-u', mountPoint],
      timeoutMs: UNMOUNT_TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES
    }).catch(() => undefined)
    if (!(await pathPresent(mountPoint))) {
      return true
    }
  }
  return false
}

async function pathPresent(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms)
    timer.unref()
  })
}
