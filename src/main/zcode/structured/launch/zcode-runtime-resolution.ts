import { close as closeFd, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { dirname, join, delimiter, resolve as resolvePath } from 'node:path'
import { runProcess } from '@orca/process-host'
import { mountZcodeDesktopAppImage } from '../../desktop/zcode-desktop-appimage-mount'
import { discoverZcodeDesktopInstall } from '../../desktop/zcode-desktop-discovery'

// zcode's own app-server is the only official chat transport, but which binary to run matters:
// desktop-bundle runtimes accept the host's account-config push (their models light up), while
// npm-wrapper runtimes manage "standalone" accounts and refuse it. The bundle is therefore the
// primary launch; the resolved CLI only serves where no bundle is installed.

export type ZcodeBundledLaunch = {
  command: string
  prefixArgs: string[]
  args: string[]
  env: Record<string, string>
  /**
   * Releases a packed-AppImage mount-at-launch (its mount lives as long as the child); absent
   * for installed trees. Idempotent — invoke once in the launch teardown's finally. Resolves
   * true when the mountpoint's absence was verified.
   */
  release?: () => Promise<boolean>
}

/**
 * The five historical fixed runtime paths, kept as the final fallback stages of the resolution:
 * discovery supersedes them, and a machine matched by the old code still resolves identically
 * (the first existing candidate here is exactly what the pre-discovery code found).
 */
function bundledRuntimeCandidates(): string[] {
  const home = homedir()
  // The desktop bundles the runtime under its Resources tree; Linux packages share /opt and /usr.
  if (platform() === 'darwin') {
    return [
      '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
      join(home, 'Applications', 'ZCode.app', 'Contents', 'Resources', 'glm', 'zcode.cjs')
    ]
  }
  if (platform() === 'win32') {
    return [
      join(
        process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'),
        'Programs',
        'ZCode',
        'resources',
        'glm',
        'zcode.cjs'
      )
    ]
  }
  return ['/opt/ZCode/resources/glm/zcode.cjs', '/usr/share/zcode/resources/glm/zcode.cjs']
}

export function findBundledZcodeRuntime(): string | null {
  return bundledRuntimeCandidates().find((candidate) => existsSync(candidate)) ?? null
}

/**
 * The chat's primary launch when a desktop install is found: staged discovery runs first and the
 * winner's bundle is the launched runtime (SC1 — the CLI only serves where no install exists).
 *
 * Per-OS route truth, each route labelled with its evidence (planner decision on research open
 * question Q5):
 * - Linux: bundled launches — packed mounts AND installed trees — use Route A
 *   (`ELECTRON_RUN_AS_NODE=1` on the bundle's own Electron binary); the route is
 *   verified live by phase-2 Probe 0 on the mounted 4.0.0 bundle (both routes
 *   booted, Route A won), adopted for installed trees per A4.
 * - macOS: host Node first — Electron app-server children check in as Foreground LaunchServices
 *   apps ("exec" Dock tiles); Node children stay BackgroundOnly, Route A is the fallback.
 * - Windows: the Electron binary launches with the run-as-node variable per the zcode-acp argv
 *   shape (`[Binary, Entrypoint, "app-server", "--stdio"]`).
 * No version-string branching (evidence rule C2). A packed-AppImage winner mounts read-only at
 * launch and releases through `release` — mount-at-launch only; the mount-loss watcher is
 * deferred (planner decision on research open question Q4).
 */
export async function zcodeBundledLaunch(
  pathEnv: string | null | undefined
): Promise<ZcodeBundledLaunch | null> {
  const discovery = await discoverZcodeDesktopInstall()
  for (const stage of discovery.stages) {
    const candidate = stage.candidate
    if (!candidate) {
      continue
    }
    const launch =
      candidate.kind === 'appimage'
        ? await mountedAppImageLaunch(candidate.appImagePath)
        : platform() === 'darwin'
          ? ((await systemNodeLaunch(candidate.runtimePath, pathEnv)) ??
            routeALaunch(candidate.binaryPath, candidate.runtimePath))
          : routeALaunch(candidate.binaryPath, candidate.runtimePath)
    if (launch) {
      return withVersionEnv(launch)
    }
  }
  const legacyRuntimePath = findBundledZcodeRuntime()
  const legacy = legacyRuntimePath ? await legacyTreeLaunch(legacyRuntimePath, pathEnv) : null
  return legacy ? withVersionEnv(legacy) : null
}

// A packed install mounts read-only at launch; released in the launch teardown's finally.
async function mountedAppImageLaunch(appImagePath: string): Promise<ZcodeBundledLaunch | null> {
  if (platform() !== 'linux') {
    return null
  }
  const mounted = await mountZcodeDesktopAppImage(appImagePath)
  if ('failure' in mounted) {
    return null
  }
  const binaryPath = join(mounted.mountPoint, 'zcode')
  const runtimePath = join(mounted.mountPoint, 'resources', 'glm', 'zcode.cjs')
  // An unvalidated mount unmounts at once — a lookalike tree is not an install (T-06-05).
  if (!(await regularFileExists(binaryPath)) || !(await regularFileExists(runtimePath))) {
    await mounted.unmount()
    return null
  }
  return routeALaunch(binaryPath, runtimePath, mounted.unmount)
}

// The fixed paths never validated the binary; without it the old system-Node shape stands.
async function legacyTreeLaunch(
  runtimePath: string,
  pathEnv: string | null | undefined
): Promise<ZcodeBundledLaunch | null> {
  if (platform() === 'darwin') {
    // Node first so MCP children stay BackgroundOnly; the .app binary is the no-Node fallback.
    const nodeLaunch = await systemNodeLaunch(runtimePath, pathEnv)
    if (nodeLaunch) {
      return nodeLaunch
    }
    const binaryPath = join(dirname(dirname(dirname(runtimePath))), 'MacOS', 'ZCode')
    return (await regularFileExists(binaryPath)) ? routeALaunch(binaryPath, runtimePath) : null
  }
  const binaryPath = join(
    dirname(dirname(runtimePath)),
    platform() === 'win32' ? 'ZCode.exe' : 'zcode'
  )
  if (await regularFileExists(binaryPath)) {
    return routeALaunch(binaryPath, runtimePath)
  }
  return systemNodeLaunch(runtimePath, pathEnv)
}

// Route A: the bundle's own Electron binary runs as Node; the command is SC1's log line.
function routeALaunch(
  binaryPath: string,
  runtimePath: string,
  release?: () => Promise<boolean>
): ZcodeBundledLaunch {
  console.info(`[zcode] resolved bundled runtime binary: ${binaryPath}`)
  return {
    command: binaryPath,
    prefixArgs: [],
    args: [runtimePath],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    ...(release ? { release } : {})
  }
}

// The gateway's User-Agent version rides whichever runtime won — one read from the bundle's
// own metadata (the plist / readAsarPackageVersion header technique, unchanged).
function withVersionEnv(launch: ZcodeBundledLaunch): ZcodeBundledLaunch {
  const version = readBundledZcodeAppVersion(launch.args[0] ?? '')
  return { ...launch, env: { ...launch.env, ...(version ? { ZCODE_APP_VERSION: version } : {}) } }
}

async function systemNodeLaunch(
  runtimePath: string,
  pathEnv: string | null | undefined
): Promise<ZcodeBundledLaunch | null> {
  const node = await resolveSystemNode(pathEnv)
  return node ? { command: node, prefixArgs: [], args: [runtimePath], env: {} } : null
}

async function regularFileExists(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null)
  return info?.isFile() ?? false
}

/**
 * The app version the gateway expects in `User-Agent: ZCode/<version>`; headless launches without
 * it are rejected even with valid auth. Read from the bundle's own metadata, never Orca's version.
 */
export function readBundledZcodeAppVersion(runtimePath: string): string | null {
  const dir = dirname(runtimePath)
  if (platform() === 'darwin') {
    for (const plist of [join(dir, '..', '..', 'Info.plist'), join(dir, '..', 'Info.plist')]) {
      try {
        const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u.exec(
          readFileSync(plist, 'utf8')
        )
        const version = match?.[1]?.trim()
        if (version) {
          return version
        }
      } catch {
        // try the next candidate location
      }
    }
  }
  for (const asar of [join(dir, '..', 'app.asar'), join(dir, '..', '..', 'app.asar')]) {
    const version = readAsarPackageVersion(asar)
    if (version) {
      return version
    }
  }
  return null
}

/** Read `package.json#version` from an Electron `app.asar` header without unpacking it. */
function readAsarPackageVersion(asarPath: string): string | null {
  let fd: number | undefined
  try {
    fd = openSyncReading(asarPath)
    const prefix = Buffer.alloc(16)
    if (readSyncTo(fd, prefix, 16) < 16) {
      return null
    }
    const headerPickleSize = prefix.readUInt32LE(4)
    const headerStringSize = prefix.readUInt32LE(12)
    if (headerStringSize <= 0 || headerStringSize > 16 * 1024 * 1024) {
      return null
    }
    // The header JSON lives at byte 16; file contents start after it, at 8 + headerPickleSize.
    const headerBuffer = Buffer.alloc(headerStringSize)
    const dataStart = 8 + headerPickleSize
    if (readSyncTo(fd, headerBuffer, headerStringSize, 16) < headerStringSize) {
      return null
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
    const meta = JSON.parse(headerBuffer.toString('utf8')) as {
      files?: Record<string, { size?: number; offset?: string } | undefined>
    }
    const entry = meta.files?.['package.json']
    const size = typeof entry?.size === 'number' ? entry.size : 0
    const offset = Number(entry?.offset)
    if (!(size > 0 && size <= 1024 * 1024) || !Number.isFinite(offset)) {
      return null
    }
    const packageBuffer = Buffer.alloc(size)
    if (readSyncTo(fd, packageBuffer, size, dataStart + offset) < size) {
      return null
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
    const version = (JSON.parse(packageBuffer.toString('utf8')) as { version?: unknown }).version
    return typeof version === 'string' && version.trim() ? version.trim() : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      closeFd(fd)
    }
  }
}

function openSyncReading(path: string): number {
  return openSync(path, 'r')
}

function readSyncTo(fd: number, buffer: Buffer, length: number, position = 0): number {
  return readSync(fd, buffer, 0, length, position)
}

/**
 * Provider tables the runtime needs to boot with models: the builtin table shipped beside the
 * bundle and the user's personal provider config. Both env vars must be set together — the CLI
 * uses the builtin path verbatim only when the personal one is present too.
 */
export function zcodeProviderEnv(runtimeCommand: string): Record<string, string> {
  const env: Record<string, string> = {}
  const personal = personalProviderConfigPath()
  // The CLI reads the builtin path verbatim only beside a personal config; without one the pair
  // is incomplete and the table would silently not load.
  const builtin = personal ? builtinProviderTablePath(runtimeCommand) : null
  if (personal && builtin) {
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personal
    env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin
  }
  return env
}

function personalProviderConfigPath(): string | null {
  const override = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim()
  if (override) {
    return override
  }
  const candidate = join(homedir(), '.zcode', 'v2', 'provider_config.json')
  return existsSync(candidate) ? candidate : null
}

function builtinProviderTablePath(runtimeCommand: string): string | null {
  const entry = runtimeEntryPath(runtimeCommand)
  if (!entry || !(entry.endsWith('.js') || entry.endsWith('.cjs'))) {
    return null
  }
  for (const candidate of [
    join(dirname(entry), 'provider', 'zcode-builtin.json'),
    join(dirname(entry), '..', 'config', 'provider', 'zcode-builtin.json')
  ]) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

/** Strip node/electron wrappers from a launch command to find the JS entry, if any. */
function runtimeEntryPath(command: string): string | null {
  const resolved = resolvePath(command)
  try {
    if (!statSync(resolved).isFile()) {
      return null
    }
  } catch {
    return null
  }
  return resolved
}

/** The newest-shaped Node a chat backend can run under, exactly as the wrapper resolves its own. */
async function resolveSystemNode(pathEnv: string | null | undefined): Promise<string | null> {
  const override = process.env.ZCODE_NODE?.trim()
  if (override && (await runnableNodeWithSqlite(override))) {
    return override
  }
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    if (await runnableNodeWithSqlite(candidate)) {
      return candidate
    }
  }
  const executable = platform() === 'win32' ? 'node.exe' : 'node'
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (!dir) {
      continue
    }
    const candidate = join(dir, executable)
    if (await runnableNodeWithSqlite(candidate)) {
      return candidate
    }
  }
  return null
}

/**
 * The bundle needs `node:sqlite`, which only runs unflagged from 22.13 (the launch adds no
 * experimental flag); probe `-v` once per candidate and cache the verdict so repeated launches
 * never re-run the (possibly slow) shim probe.
 */
function runnableNodeWithSqlite(candidate: string): Promise<boolean> {
  const cached = node22Verdicts.get(candidate)
  if (cached) {
    return cached
  }
  // Cache successes only: installs and upgrades must re-probe without a host restart, and a
  // missing path fails fast anyway.
  const verdict = runProcess({ program: candidate, args: ['-v'], timeoutMs: 5000 })
    .then((result) => {
      const match = result.code === 0 ? /^v(\d+)\.(\d+)\./u.exec(result.stdout.trim()) : null
      const major = match ? Number.parseInt(match[1] ?? '', 10) : Number.NaN
      const minor = match ? Number.parseInt(match[2] ?? '', 10) : Number.NaN
      const adequate =
        Number.isSafeInteger(major) &&
        Number.isSafeInteger(minor) &&
        (major > 22 || (major === 22 && minor >= 13))
      if (!adequate) {
        node22Verdicts.delete(candidate)
        return false
      }
      return true
    })
    .catch(() => {
      node22Verdicts.delete(candidate)
      return false
    })
  node22Verdicts.set(candidate, verdict)
  return verdict
}

const node22Verdicts = new Map<string, Promise<boolean>>()
