import { getMainHttpClient } from '../../../network/http-client'
import { readZcodePlanApiKey } from '../../zcode-plan-api-key-store'
import {
  readZcodeV2PlanCredential,
  localZcodeCredentialHost
} from '../../zcode-v2-plan-credentials'
import {
  configureZcodeDesktopExchange,
  ensureZcodeDesktopExchangeToken
} from '../../desktop/zcode-desktop-exchange'
import { discoverZcodeDesktopInstall } from '../../desktop/zcode-desktop-discovery'
import {
  resolveZcodeDesktopFamilyGate,
  resolveZcodeDesktopLogin,
  resolveZcodeDesktopLoginToken,
  type ZcodeDesktopLoginRecognition
} from '../../desktop/zcode-desktop-entitlement'
import type {
  ZcodeDesktopHost,
  ZcodeDesktopKeyLoader
} from '../../desktop/zcode-desktop-credential-store'
import {
  findBundledZcodeRuntime,
  readBundledZcodeAppVersion
} from '../launch/zcode-runtime-resolution'
import { noteZcodeCatalogCredentialChange } from '../catalog/zcode-model-catalog-refresh'
import type { ZcodePlanSite } from '../../../../shared/agent-accounts/usage-credentials/zcode-plan-sites'

// Headless zcode app-servers have no account models until their host pushes an entitled account
// snapshot and answers runtime-header asks with real credentials (the desktop host's own job).
// Orca serves both from its own plan key store first — zcode's v2 store is OS-encrypted on
// 3.15+ desktop installs and unreadable headless.

export const ZCODE_PLAN_PROVIDER_IDS: Readonly<Record<ZcodePlanSite, string>> = {
  zai: 'account:zai-individual-coding-plan',
  bigmodel: 'account:bigmodel-individual-coding-plan'
}

/** The plain-provider id whose saved selections the account binding captures (row 42,
 *  PLAN-06), keyed BY the account provider id: the recorded wire shape is `zai-api` (the
 *  reference front.go:1401-1404 binding; the API-key want list is zai-api/GLM-*). A family
 *  with no recorded plain shape has no entry, so its account provider captures nothing.
 *  Exact-string match (A-R8-3). */
export const ZCODE_PLAN_PLAIN_PROVIDER_BY_ACCOUNT_ID: Readonly<Record<string, string>> = {
  [ZCODE_PLAN_PROVIDER_IDS.zai]: 'zai-api'
}

/** The account provider a plain plan shape binds through (the reference front.go binding's
 *  reverse direction); null for a provider id with no recorded pair. */
export function zcodeAccountProviderOfPlain(plainProviderId: string): string | null {
  for (const [accountId, plain] of Object.entries(ZCODE_PLAN_PLAIN_PROVIDER_BY_ACCOUNT_ID)) {
    if (plain === plainProviderId) {
      return accountId
    }
  }
  return null
}

export type ZcodeChatCredentials = {
  /** The coding-plan family the key belongs to; the account push entitles exactly it. */
  site: ZcodePlanSite
  apiKey: string
  providerId: string
}

export type ZcodeChatAccountSource = {
  /** The plan site the user connected to Orca, from settings; defaults to the v2 selection. */
  site?: ZcodePlanSite
  /** The Desktop-login exchange ship-off switch, read per resolve. Entered only when exactly
   *  true: absent or false keeps the arm out entirely, so the exchange module is never wired,
   *  never constructed, and nothing reaches api.z.ai. */
  exchangeEnabled?: boolean
  /** Overrides for the exchange arm's Desktop-login read; production omits this and resolves
   *  the real login through the local host. Script proofs inject a fabricated data dir and a
   *  stub key loader, never the real keyring. */
  exchangeLogin?: {
    host?: ZcodeDesktopHost
    loadKey?: ZcodeDesktopKeyLoader
  }
}

export function zcodePlanProviderId(site: ZcodePlanSite): string {
  return ZCODE_PLAN_PROVIDER_IDS[site]
}

/** The Desktop-login exchange's coded refusal for the session layer's one say-so row (D-02):
 *  reason names only — no credential material or upstream text ever rides it. */
export type ZcodeChatExchangeRefusal = 'exchange-key-missing' | 'exchange-failed'

export type ZcodeChatCredentialOutcome = {
  credentials: ZcodeChatCredentials | null
  exchangeRefusal: ZcodeChatExchangeRefusal | null
}

/** The credential resolve's full outcome: the credentials the stored-first arm order produced,
 *  plus the coded exchange refusal when the Desktop-login exchange failed, so the session layer
 *  can say so without re-running the exchange. */
export async function resolveZcodeChatCredentialOutcome(
  source: ZcodeChatAccountSource = {}
): Promise<ZcodeChatCredentialOutcome> {
  // Desktop-login parity: when the runtime's own sign-in covers the plan, the chat signs with
  // it and Orca serves no credential. The stored key keeps its status-bar role — serving it
  // here was the field trap: a valid usage-meter API key cannot sign coding-plan requests and
  // answered every turn with "[1113] insufficient balance or no resource package". The
  // deliberately enabled exchange (the isolated-posture override) keeps the stored-first order.
  if (source.exchangeEnabled !== true && (await desktopLoginCoversPlan())) {
    return { credentials: null, exchangeRefusal: null }
  }
  const apiKey = await readZcodePlanApiKeyOrNull()
  if (apiKey && source.site) {
    return {
      credentials: { site: source.site, apiKey, providerId: zcodePlanProviderId(source.site) },
      exchangeRefusal: null
    }
  }
  const v2 = readZcodeV2PlanCredential(localZcodeCredentialHost())
  // An explicit settings site is the connected plan; a v2 credential for the other family would
  // entitle a plan the user did not select, so it only serves as the default.
  if (v2.status === 'ok' && (!source.site || siteOfBaseUrl(v2.baseUrl) === source.site)) {
    return {
      credentials: {
        site: siteOfBaseUrl(v2.baseUrl),
        apiKey: v2.apiKey,
        providerId: providerIdOfBaseUrl(v2.baseUrl)
      },
      exchangeRefusal: null
    }
  }
  if (apiKey) {
    // A stored key without a named site keeps the mainland default the settings UI uses.
    const site: ZcodePlanSite = source.site ?? 'bigmodel'
    return {
      credentials: { site, apiKey, providerId: zcodePlanProviderId(site) },
      exchangeRefusal: null
    }
  }
  // The Desktop-login exchange arm — last, behind the ship-off switch. A resolved token returns;
  // every coded failure falls through to null exactly as before the arm existed, with the coded
  // refusal riding the outcome (D-02: Orca says so once, through the session's armed lane).
  if (source.exchangeEnabled === true) {
    const login = await resolveZcodeDesktopLoginToken({
      site: source.site ?? 'bigmodel',
      ...source.exchangeLogin
    })
    if (login.status === 'entitled') {
      await wireZcodeDesktopLoginExchange()
      const exchanged = await ensureZcodeDesktopExchangeToken(login.token)
      if (exchanged.status === 'ok') {
        // The exchange resolving for the first time is a credential change (row 18, RESL-08):
        // invalidate the model catalog so the next refresh re-probes the account.
        noteZcodeCatalogCredentialChange()
        return {
          credentials: {
            site: login.site,
            apiKey: exchanged.token,
            providerId: zcodePlanProviderId(login.site)
          },
          exchangeRefusal: null
        }
      }
      return {
        credentials: null,
        exchangeRefusal:
          exchanged.code === 'project_token_key_missing'
            ? 'exchange-key-missing'
            : 'exchange-failed'
      }
    }
  }
  return { credentials: null, exchangeRefusal: null }
}

/** The credentials a zcode chat can present, Orca's own plan key first. */
export async function resolveZcodeChatCredentials(
  source: ZcodeChatAccountSource = {}
): Promise<ZcodeChatCredentials | null> {
  return (await resolveZcodeChatCredentialOutcome(source)).credentials
}

// The builtin coding-plan rule's mode: the connection kind a Desktop selection must equal for
// the coding-plan path (zcode-acp familysel.go:79-91 semantics, ported in
// zcode-desktop-entitlement.ts — zcode-acp is Apache-2.0; attribution per the port rule).
const ZCODE_DESKTOP_CODING_PLAN_MODE = 'individual-coding-plan'

/** The Desktop login recognized behind the same null-tolerant interface — Phase 7's exchange
 *  seam, never a credential source in this phase (the stored plan key stays first). */
export async function recognizeZcodeDesktopLogin(
  source: ZcodeChatAccountSource = {}
): Promise<ZcodeDesktopLoginRecognition> {
  return resolveZcodeDesktopLogin({
    site: source.site ?? 'bigmodel',
    mode: ZCODE_DESKTOP_CODING_PLAN_MODE
  })
}

// The production injection (D-03/D-04): the exchange minter is configured once per process with
// the main http client — the desktop app's Chromium session fetch, proxy/certificate-aware, the
// sanctioned Electron-free port (headless hosts fall back to Node fetch) — and the real resolved
// runtime version (the discovery winner, or the launch reader over the legacy runtime path when
// discovery has no winner). A process with no resolvable version stays unwired: ensure then
// answers the coded request-failed outcome and the arm falls through — never an invented or
// Orca-own version. Script proofs run outside Electron and inject their own fetch and version
// through the minter's configure surface, so wiring skips them entirely.
let zcodeDesktopLoginExchangeWire: Promise<boolean> | null = null

function wireZcodeDesktopLoginExchange(): Promise<boolean> {
  if (zcodeDesktopLoginExchangeWire === null) {
    zcodeDesktopLoginExchangeWire = (async () => {
      if (process.versions.electron === undefined) {
        return false
      }
      const version = await resolveZcodeDesktopRuntimeVersion()
      if (version === null) {
        console.warn('[zcode] desktop login exchange not wired', { reason: 'no-runtime-version' })
        return false
      }
      configureZcodeDesktopExchange({
        fetchImpl: (input, init) => getMainHttpClient().fetch(input, init),
        clientVersion: version
      })
      return true
    })()
  }
  return zcodeDesktopLoginExchangeWire
}

// The version source mirrors the launch resolution: the discovery winner's own record (an
// AppImage name carries its version only when parseable — the staged rank rejects the rest), or
// the same bundle-metadata reader the launch path runs over the legacy runtime path.
async function resolveZcodeDesktopRuntimeVersion(): Promise<string | null> {
  const { winner } = await discoverZcodeDesktopInstall()
  if (winner === null) {
    const legacy = findBundledZcodeRuntime()
    return legacy === null ? null : readBundledZcodeAppVersion(legacy)
  }
  return winner.kind === 'appimage'
    ? winner.version
    : readBundledZcodeAppVersion(winner.runtimePath)
}

/** The Desktop-login presence rule: a family the gate shows with an oauth login and a selected
 *  non-apiKey connection kind means the runtime's own sign-in owns the plan. Presence shapes
 *  only — no token, no key material. */
async function desktopLoginCoversPlan(): Promise<boolean> {
  const gate = await resolveZcodeDesktopFamilyGate()
  if (gate === null) {
    return false
  }
  return Object.entries(gate.kindByFamily).some(
    ([family, kind]) =>
      kind.length > 0 &&
      gate.modesByFamily[family] !== 'apiKey' &&
      gate.tokenFamilies.includes(family)
  )
}

async function readZcodePlanApiKeyOrNull(): Promise<string | null> {
  try {
    return await readZcodePlanApiKey()
  } catch {
    // Undecryptable or absent; the v2 store decides.
    return null
  }
}

function siteOfBaseUrl(baseUrl: string): ZcodePlanSite {
  return baseUrl.includes('z.ai') ? 'zai' : 'bigmodel'
}

function providerIdOfBaseUrl(baseUrl: string): string {
  return zcodePlanProviderId(siteOfBaseUrl(baseUrl))
}
