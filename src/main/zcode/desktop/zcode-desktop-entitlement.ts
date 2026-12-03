/** The Desktop-login recognition: the decrypted login token plus the setting.json family gate. */
import { z } from 'zod'
import type { ZcodePlanSite } from '../../../shared/agent-accounts/usage-credentials/zcode-plan-sites'
import { readNodeFileSyncWithinLimit } from '../../../shared/file-content/node-bounded-file-reader'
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

// LoginToken (credstore.go:195-208): the oauth:<family>:access_token entry with exactly one
// leading "Bearer " ASCII prefix stripped; a value without the prefix passes unchanged. The
// value exists only in this scope — recognition carries presence, never token or entry values
// (this is the Phase 7 exchange seam; the exchange consumes it through its own contract).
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

export async function resolveZcodeDesktopLogin(input: {
  site: ZcodePlanSite
  /** The rule's mode the selected connection kind must equal (familysel.go:79-91). */
  mode: string
  host?: ZcodeDesktopHost
  loadKey?: ZcodeDesktopKeyLoader
}): Promise<ZcodeDesktopLoginRecognition> {
  const host = input.host ?? localZcodeDesktopHost()
  const loadKey = input.loadKey ?? defaultDesktopKeyLoader(host)
  const family = input.site
  const notEntitled = (reason: ZcodeDesktopLoginReason): ZcodeDesktopLoginRecognition => ({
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
  return { status: 'entitled', site: input.site }
}
