import { readZcodePlanApiKey } from '../../zcode-plan-api-key-store'
import {
  readZcodeV2PlanCredential,
  localZcodeCredentialHost
} from '../../zcode-v2-plan-credentials'
import {
  resolveZcodeDesktopLogin,
  type ZcodeDesktopLoginRecognition
} from '../../desktop/zcode-desktop-entitlement'
import type { ZcodePlanSite } from '../../../../shared/agent-accounts/usage-credentials/zcode-plan-sites'

// Headless zcode app-servers have no account models until their host pushes an entitled account
// snapshot and answers runtime-header asks with real credentials (the desktop host's own job).
// Orca serves both from its own plan key store first — zcode's v2 store is OS-encrypted on
// 3.15+ desktop installs and unreadable headless.

export const ZCODE_PLAN_PROVIDER_IDS: Readonly<Record<ZcodePlanSite, string>> = {
  zai: 'account:zai-individual-coding-plan',
  bigmodel: 'account:bigmodel-individual-coding-plan'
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
}

export function zcodePlanProviderId(site: ZcodePlanSite): string {
  return ZCODE_PLAN_PROVIDER_IDS[site]
}

/** The credentials a zcode chat can present, Orca's own plan key first. */
export async function resolveZcodeChatCredentials(
  source: ZcodeChatAccountSource = {}
): Promise<ZcodeChatCredentials | null> {
  const apiKey = await readZcodePlanApiKeyOrNull()
  if (apiKey && source.site) {
    return { site: source.site, apiKey, providerId: zcodePlanProviderId(source.site) }
  }
  const v2 = readZcodeV2PlanCredential(localZcodeCredentialHost())
  // An explicit settings site is the connected plan; a v2 credential for the other family would
  // entitle a plan the user did not select, so it only serves as the default.
  if (v2.status === 'ok' && (!source.site || siteOfBaseUrl(v2.baseUrl) === source.site)) {
    return {
      site: siteOfBaseUrl(v2.baseUrl),
      apiKey: v2.apiKey,
      providerId: providerIdOfBaseUrl(v2.baseUrl)
    }
  }
  if (apiKey) {
    // A stored key without a named site keeps the mainland default the settings UI uses.
    const site: ZcodePlanSite = source.site ?? 'bigmodel'
    return { site, apiKey, providerId: zcodePlanProviderId(site) }
  }
  return null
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
