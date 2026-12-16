import type { ZcodeBuiltinAccountRule } from './zcode-account-config-push'
import type { ZcodeChatCredentials } from './zcode-chat-credentials'
import {
  localZcodeCredentialHost,
  readZcodeV2ProviderApiKey,
  type ZcodeCredentialHost
} from '../../zcode-v2-plan-credentials'

// Per-family credential serving: the runtime-headers ask names its provider, so an entitled
// account provider is answered with its own family's key — never with another family's. The
// session's plan key serves the family Orca connected to; the runtime's own provisioned keys
// (the v2 store) serve the rest; a family with neither refuses its ask.

/** One account provider's servable key, keyed by the ask's providerId. */
export type ZcodeProviderCredential = { providerId: string; apiKey: string }

/** The per-family facts a boot-ask answerer needs beside the session credentials. */
export type ZcodeFamilyAskAnswers = {
  providerCredentials: readonly ZcodeProviderCredential[]
  entitledProviderIds: readonly string[]
}

/**
 * The keys the entitled rules' providers can be answered with: a plan-typed credential serves
 * exactly its own account provider (a plain zai-api stored key never satisfies an account rule),
 * and the v2 store's provisioned key serves every other family. Providers with no servable key
 * are omitted — their asks refuse.
 */
export async function resolveZcodeProviderCredentials(input: {
  credentials: ZcodeChatCredentials | null
  rules: readonly ZcodeBuiltinAccountRule[]
  /** The v2 credential host; production defaults to the local machine, tests inject a fixture. */
  host?: ZcodeCredentialHost
}): Promise<readonly ZcodeProviderCredential[]> {
  const host = input.host ?? localZcodeCredentialHost()
  const rows = await Promise.all(
    input.rules.map(async (rule) => {
      if (input.credentials && rule.providerId === input.credentials.providerId) {
        return { providerId: rule.providerId, apiKey: input.credentials.apiKey }
      }
      const v2Key = rule.fromTable ? await readZcodeV2ProviderApiKey(rule.providerId, host) : null
      return v2Key ? { providerId: rule.providerId, apiKey: v2Key } : null
    })
  )
  return rows.filter((row) => row !== null)
}

/**
 * The api key one runtime-headers ask is answered with. An ask naming an entitled account
 * provider takes that provider's own family key — a family without one refuses rather than
 * riding another family's credential. Every other ask (plain bindings, third-party providers)
 * keeps the session plan key answer.
 */
export function pickZcodeRuntimeHeadersApiKey(input: {
  askProviderId: string | null
  credentials: ZcodeChatCredentials | null
  providerCredentials: readonly ZcodeProviderCredential[]
  entitledProviderIds: readonly string[]
}): string | null {
  if (input.askProviderId !== null && input.entitledProviderIds.includes(input.askProviderId)) {
    return (
      input.providerCredentials.find((row) => row.providerId === input.askProviderId)?.apiKey ??
      null
    )
  }
  return input.credentials?.apiKey ?? null
}
