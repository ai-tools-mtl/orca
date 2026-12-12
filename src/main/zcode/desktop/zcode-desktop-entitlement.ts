/** The Desktop-login recognition plus the Phase 7 token accessor: the decrypted login token
 *  behind the setting.json family gate — presence for recognition, the value for the exchange. */
import { stat } from 'node:fs/promises'
import { z } from 'zod'
import type { ZcodePlanSite } from '../../../shared/agent-accounts/usage-credentials/zcode-plan-sites'
import {
  readNodeFileWithinLimit,
  readNodeFileSyncWithinLimit
} from '../../../shared/file-content/node-bounded-file-reader'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  localZcodeDesktopHost,
  readZcodeDesktopCredentialEntries,
  zcodeDesktopCredentialsPath,
  zcodeDesktopSettingPath,
  type ZcodeDesktopHost,
  type ZcodeDesktopKeyLoader
} from './zcode-desktop-credential-store'
import { resolveZcodeDesktopKeyringKeyReader } from './zcode-desktop-keyring-key'

// Ported from zcode-acp (Apache-2.0) internal/interact: credstore.go:195-208 (LoginToken — the
// oauth:<family>:access_token entry with exactly one leading "Bearer " stripped) and
// familysel.go:79-115 (the entitlement gate: kind equality, the apiKey mode veto with absent-
// passes semantics, token presence; every degradation arm answers false with a coded class —
// never a throw, never a fabricated true, and no kind or mode VALUE ever leaves this module).
const OAUTH_KEY_PREFIX = 'oauth:'
const OAUTH_KEY_SUFFIX = ':access_token'
const BEARER_PREFIX = 'Bearer '
// The capture-verbatim literal the rule compares against (familysel.go:41).
const API_KEY_FAMILY_MODE = 'apiKey'
const MAX_SETTING_FILE_BYTES = 4 * 1024 * 1024

// setting.json is a large desktop document — parse only the two gate families, permissively.
const settingSchema = lazyZodSchema(() =>
  z.object({
    providerFamilyConnectionSelections: z
      .record(z.string(), z.looseObject({ kind: z.string().optional() }))
      .optional(),
    modelProviderFamilyModes: z.record(z.string(), z.string()).optional()
  })
)

const credentialNamesSchema = lazyZodSchema(() => z.record(z.string(), z.unknown()))

export type ZcodeDesktopLoginReason =
  | 'setting-missing'
  | 'setting-unreadable'
  | 'setting-undecodable'
  | 'kind-mismatch'
  | 'mode-veto'
  | 'store-unavailable'
  | 'store-error'
  | 'token-absent'

export type ZcodeDesktopLoginRecognition =
  | { status: 'entitled'; site: ZcodePlanSite }
  | { status: 'not-entitled'; site: ZcodePlanSite; reason: ZcodeDesktopLoginReason }

// The builtin coding-plan rule's mode: the connection kind a Desktop selection must equal for
// the coding-plan path (familysel.go:79-91). The mode belongs with the ported rule; the token
// accessor below pins it so the exchange's own contract needs no mode parameter.
export const ZCODE_DESKTOP_CODING_PLAN_MODE = 'individual-coding-plan'

// The widened Phase 7 seam: the same gate as the recognition, carrying the stripped login token
// on entitled under the exchange's own contract (zcode-desktop-exchange.ts).
export type ZcodeDesktopLoginToken =
  | { status: 'entitled'; site: ZcodePlanSite; token: string }
  | { status: 'not-entitled'; reason: ZcodeDesktopLoginReason }

// LoginToken (credstore.go:195-208): the oauth:<family>:access_token entry with exactly one
// leading "Bearer " ASCII prefix stripped; a value without the prefix passes unchanged. The
// value is carried only by resolveZcodeDesktopLoginToken on entitled (the exchange's own
// contract) — recognition still carries presence, never token or entry values, and the value
// never logs.
function loginToken(entries: Record<string, string>, family: string): string | null {
  const value = entries[`${OAUTH_KEY_PREFIX}${family}${OAUTH_KEY_SUFFIX}`]
  if (value === undefined) {
    return null
  }
  return value.startsWith(BEARER_PREFIX) ? value.slice(BEARER_PREFIX.length) : value
}

function defaultDesktopKeyLoader(host: ZcodeDesktopHost): ZcodeDesktopKeyLoader {
  const reader = resolveZcodeDesktopKeyringKeyReader()
  if (reader === null) {
    return async () => ({ failure: 'unavailable' })
  }
  return () => reader(zcodeDesktopCredentialsPath(host))
}

// The shared gate+store chain behind both exports (familysel.go:79-125): setting.json gate,
// then the store read, then token presence. The token value exists only in this chain's scope.
type ZcodeDesktopLoginChain =
  | { status: 'entitled'; site: ZcodePlanSite; token: string }
  | { status: 'not-entitled'; site: ZcodePlanSite; reason: ZcodeDesktopLoginReason }

async function resolveDesktopLoginChain(input: {
  site: ZcodePlanSite
  mode: string
  host?: ZcodeDesktopHost
  loadKey?: ZcodeDesktopKeyLoader
}): Promise<ZcodeDesktopLoginChain> {
  const host = input.host ?? localZcodeDesktopHost()
  const loadKey = input.loadKey ?? defaultDesktopKeyLoader(host)
  const family = input.site
  const notEntitled = (reason: ZcodeDesktopLoginReason): ZcodeDesktopLoginChain => ({
    status: 'not-entitled',
    site: input.site,
    reason
  })

  // setting.json read read-only through the bounded reader: a missing file is a fresh machine
  // simply not logged in — false, never an error (familysel.go:106-125).
  let rawSetting: string
  try {
    rawSetting = readNodeFileSyncWithinLimit(
      zcodeDesktopSettingPath(host),
      MAX_SETTING_FILE_BYTES,
      {
        regularFileOnly: true
      }
    ).buffer.toString('utf8')
  } catch (error) {
    return notEntitled(
      error instanceof Error && 'code' in error && error.code === 'ENOENT'
        ? 'setting-missing'
        : 'setting-unreadable'
    )
  }
  let doc: z.infer<typeof settingSchema>
  try {
    doc = settingSchema.parse(JSON.parse(rawSetting))
  } catch {
    return notEntitled('setting-undecodable')
  }

  // kind_ok: the selected connection kind equals the rule's mode exactly (familysel.go:84-85).
  const selection = doc.providerFamilyConnectionSelections?.[family]
  if (selection?.kind !== input.mode) {
    return notEntitled('kind-mismatch')
  }
  // mode_ok: strict inequality against the explicit apiKey value — an ABSENT modes entry
  // passes (familysel.go:88-89, JS `!== "apiKey"` semantics).
  const modes = doc.modelProviderFamilyModes
  if (modes !== undefined && modes[family] === API_KEY_FAMILY_MODE) {
    return notEntitled('mode-veto')
  }

  const store = await readZcodeDesktopCredentialEntries({
    credentialsPath: zcodeDesktopCredentialsPath(host),
    loadKey,
    host
  })
  if (store.status === 'unavailable') {
    return notEntitled('store-unavailable')
  }
  if (store.status === 'error') {
    return notEntitled('store-error')
  }
  // entitled = kind AND mode AND token-present (familysel.go:93); the store's absent arm is the
  // fresh machine's not-logged-in posture — token absent, not an error.
  const token = store.status === 'ok' ? loginToken(store.entries, family) : null
  if (token === null) {
    return notEntitled('token-absent')
  }
  return { status: 'entitled', site: input.site, token }
}

export async function resolveZcodeDesktopLogin(input: {
  site: ZcodePlanSite
  /** The rule's mode the selected connection kind must equal (familysel.go:79-91). */
  mode: string
  host?: ZcodeDesktopHost
  loadKey?: ZcodeDesktopKeyLoader
}): Promise<ZcodeDesktopLoginRecognition> {
  const chain = await resolveDesktopLoginChain(input)
  // Recognition carries presence, never token or entry values.
  return chain.status === 'entitled'
    ? { status: 'entitled', site: chain.site }
    : { status: 'not-entitled', site: chain.site, reason: chain.reason }
}

/** The exchange's login-token accessor: the same gate, carrying the stripped token on entitled.
 *  The token never logs and never leaves main-process memory (the minter's fingerprint is the
 *  only derivative that survives a process scope). */
export async function resolveZcodeDesktopLoginToken(input: {
  site: ZcodePlanSite
  host?: ZcodeDesktopHost
  loadKey?: ZcodeDesktopKeyLoader
}): Promise<ZcodeDesktopLoginToken> {
  const chain = await resolveDesktopLoginChain({
    ...input,
    mode: ZCODE_DESKTOP_CODING_PLAN_MODE
  })
  return chain.status === 'entitled'
    ? { status: 'entitled', site: chain.site, token: chain.token }
    : { status: 'not-entitled', reason: chain.reason }
}

/** The per-family entitlement facts one rule gate decides on (familysel.go's gate inputs,
 *  read once for every builtin-table rule instead of once per family): the selected connection
 *  kind per family, the per-family mode (the apiKey veto), and the families whose oauth login
 *  entry exists. Presence shapes only — no selection or token value ever rides it. */
export type ZcodeDesktopFamilyGate = {
  kindByFamily: Readonly<Record<string, string>>
  modesByFamily: Readonly<Record<string, string>>
  tokenFamilies: readonly string[]
}

let gateCache: { key: string; gate: Promise<ZcodeDesktopFamilyGate | null> } | null = null

/**
 * Read the Desktop-login gate state once: setting.json's family selections and modes plus the
 * credential store's oauth entry families. Null answers every degradation arm — an unreadable
 * setting or store simply entitles no rule. Memoized by stat key, the builtin table's pattern,
 * so the per-session resolves between desktop writes share one read.
 */
export async function resolveZcodeDesktopFamilyGate(input?: {
  host?: ZcodeDesktopHost
}): Promise<ZcodeDesktopFamilyGate | null> {
  const host = input?.host ?? localZcodeDesktopHost()
  const settingPath = zcodeDesktopSettingPath(host)
  const credentialsPath = zcodeDesktopCredentialsPath(host)
  let key: string
  try {
    key = await gateStatKey(settingPath, credentialsPath)
  } catch {
    // A missing setting.json or store is a fresh machine — simply not logged in.
    return null
  }
  if (gateCache?.key !== key) {
    gateCache = { key, gate: readZcodeDesktopFamilyGate(host) }
  }
  return gateCache.gate
}

async function gateStatKey(settingPath: string, credentialsPath: string): Promise<string> {
  const [setting, credentials] = await Promise.all([stat(settingPath), stat(credentialsPath)])
  return [setting, credentials]
    .map(({ ino, size, mtimeMs }) => `${ino}:${size}:${mtimeMs}`)
    .join('\u0000')
}

async function readZcodeDesktopFamilyGate(
  host: ZcodeDesktopHost
): Promise<ZcodeDesktopFamilyGate | null> {
  const credentialsPath = zcodeDesktopCredentialsPath(host)
  let rawSetting: string
  let storeNames: string[]
  try {
    rawSetting = (
      await readNodeFileWithinLimit(zcodeDesktopSettingPath(host), MAX_SETTING_FILE_BYTES, {
        regularFileOnly: true
      })
    ).buffer.toString('utf8')
    // Token presence reads the store's entry NAMES only — the envelope keeps names in the clear,
    // so the gate never decrypts credential material (familysel.go checks presence, not values).
    storeNames = Object.keys(
      credentialNamesSchema.parse(
        JSON.parse(
          (
            await readNodeFileWithinLimit(credentialsPath, MAX_SETTING_FILE_BYTES, {
              regularFileOnly: true
            })
          ).buffer.toString('utf8')
        )
      )
    )
  } catch {
    return null
  }
  let doc: z.infer<typeof settingSchema>
  try {
    doc = settingSchema.parse(JSON.parse(rawSetting))
  } catch {
    return null
  }
  const tokenFamilies = storeNames.flatMap((entry) => {
    const match = /^oauth:(.+):access_token$/u.exec(entry)
    return match ? [match[1]] : []
  })
  const kindByFamily: Record<string, string> = {}
  for (const [family, selection] of Object.entries(doc.providerFamilyConnectionSelections ?? {})) {
    const kind = selection?.kind
    if (kind) {
      kindByFamily[family] = kind
    }
  }
  return {
    kindByFamily,
    modesByFamily: doc.modelProviderFamilyModes ?? {},
    tokenFamilies
  }
}
