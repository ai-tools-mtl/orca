import {
  buildConfiguredProxyEnv,
  PROXY_ENVIRONMENT_KEYS
} from '../../../../shared/network/network-proxy'
import { readNetworkProxySettings } from '../../../browser/network/execution-routes/browser-network-proxy-settings-source'

// The closed child-environment allowlist every zcode runtime child Orca spawns builds from
// (D-15, parity row 30 / RESL-10): ambient proxy variables and stray parent secrets never
// cross by construction — the inherited-delete list covers every name the spawn merge could
// reintroduce; the platform key set passes; the launch's own additions pass; and the one
// exception is the proxy the user configured inside Orca settings, derived from the settings
// key, never from the ambient parent. This is the zcode-acp wrapper's guarantee ported: the
// env_unix.go/env_windows.go allowlists plus the by-construction proxy scrub
// (ZCODE-ACP-INVENTORY.md section 3.1).

/**
 * Unix keys a zcode child keeps. PATH program lookup; HOME pins the child's own home
 * (throwaway homes for disposable backends ride it); TMPDIR the mount helper env
 * (inventory 3.1, mount.go:865-882); LANG the runtime's locale reads.
 */
export const ZCODE_CHILD_UNIX_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG'] as const

/**
 * Windows keys a zcode child keeps: the twelve documented names of the reference allowlist
 * (inventory 3.1, env_windows.go:10-25). Names match exactly; Windows env is canonically
 * cased by the parent.
 */
export const ZCODE_CHILD_WINDOWS_ENV_KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SystemRoot',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'ComSpec',
  'PATHEXT'
] as const

export function zcodeChildPlatformEnvKeys(platform: NodeJS.Platform = process.platform) {
  return platform === 'win32' ? ZCODE_CHILD_WINDOWS_ENV_KEYS : ZCODE_CHILD_UNIX_ENV_KEYS
}

/**
 * Names the launch itself provides (values ride the launch; the names are closed):
 * ZCODE_HOME the child's own home pin; ZCODE_CREDENTIAL_SECRET the credential seal — the one
 * secret handed down by the established keep-list contract (the desktop credential store's
 * enc:v1 decrypt chain reads it); the provider tables passed as a pair; ZCODE_APP_VERSION
 * the gateway User-Agent version; ELECTRON_RUN_AS_NODE route-A launches of the bundle's own
 * Electron binary (the Windows launch arm carries it too).
 */
export const ZCODE_CHILD_LAUNCH_PROVIDED_ENV_KEYS: readonly string[] = [
  'ZCODE_HOME',
  'ZCODE_CREDENTIAL_SECRET',
  'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE',
  'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE',
  'ZCODE_APP_VERSION',
  'ELECTRON_RUN_AS_NODE'
]

/**
 * Every proxy variable name the environment proxy readers consult — the probe's
 * "no proxy-shaped name" assertion reads this list.
 */
export const ZCODE_CHILD_PROXY_ENV_KEYS = PROXY_ENVIRONMENT_KEYS

/**
 * The D-15 exception's names: only the proxy forms the Orca settings key produces
 * (`buildConfiguredProxyEnv`), empty when no proxy is configured — never an ambient
 * passthrough (T-08-05: the exception cannot widen into one because it derives from
 * settings alone).
 */
export function zcodeConfiguredProxyEnvNames(
  settings: Parameters<typeof buildConfiguredProxyEnv>[0] = readNetworkProxySettings()
): string[] {
  return Object.keys(buildConfiguredProxyEnv(settings))
}

/** The closed keep set a zcode child env is built from, per platform. */
export function zcodeChildEnvKeepSet(platform: NodeJS.Platform = process.platform): Set<string> {
  return new Set([
    ...zcodeChildPlatformEnvKeys(platform),
    ...ZCODE_CHILD_LAUNCH_PROVIDED_ENV_KEYS,
    ...zcodeConfiguredProxyEnvNames()
  ])
}

/**
 * The closed-allowlist env for a zcode child launch: the keep-set keys present in the
 * resolved agent environment, nothing else. Values ride from that environment — the
 * per-agent settings overlay (the configured proxy included) laid over the base — so the
 * one sanctioned crossing carries settings-derived values only.
 */
export function zcodeChildAllowlistedEnv(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const keep = zcodeChildEnvKeepSet(platform)
  const allowed: Record<string, string> = {}
  for (const [key, value] of Object.entries(environment)) {
    if (value !== undefined && keep.has(key)) {
      allowed[key] = value
    }
  }
  return allowed
}

/**
 * The inherited-delete list a zcode spawn applies after its env overlay: every parent/ambient
 * name NOT in the keep set and NOT provided by the launch. The managed spawn merges the
 * process environment beneath `launch.env` and applies this list after that merge, so the scan
 * covers the same base the spawn merges (process env included) and keys the launch itself sets
 * stay off the list — the session tools' additions (relay token, loopback NO_PROXY) pass
 * because the caller computes the list over the launch's final env.
 *
 * Replaces the previous desktop-key scan: it deleted ZCODE_* names only, so every other
 * parent secret and every ambient proxy variable reached the child; this list is the port.
 */
export function zcodeDesktopEnvKeys(
  environment: NodeJS.ProcessEnv,
  launchEnv?: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform
): string[] {
  const keep = zcodeChildEnvKeepSet(platform)
  return Object.keys({ ...process.env, ...environment }).filter(
    (key) => !keep.has(key) && (launchEnv === undefined || launchEnv[key] === undefined)
  )
}
