import type { ZcodeAppServerConnection } from '../app-server/zcode-app-server-connection-types'
import { readRecord, readString } from './catalog/zcode-model-catalog-rows'
import type { ZcodeChatCredentials } from './credentials/zcode-chat-credentials'
import type { ZcodeFamilyAskAnswers } from './credentials/zcode-family-credentials'
import { pickZcodeRuntimeHeadersApiKey } from './credentials/zcode-family-credentials'

// The ask table every disposable backend answers from its boot until its work ends: runtime
// preferences, per-family runtime headers, the coded MCP-auth decline, and the coded refusal
// for anything else. An error envelope on the answer arms stalls materialization — they reply.

/**
 * One boot ask's answer. `familyAnswers` scopes the header arm: an ask naming an entitled
 * account provider takes that provider's own family key (a family without one refuses rather
 * than riding another family's credential); every other ask keeps the session plan key.
 */
export function answerZcodeBootAsk(
  connection: Pick<ZcodeAppServerConnection, 'respond' | 'respondWithError'>,
  ask: { method: string; id: number | string; params?: unknown },
  credentials: ZcodeChatCredentials | null,
  familyAnswers?: ZcodeFamilyAskAnswers
): void {
  if (ask.method === 'session/requestRuntimePreferences') {
    connection.respond(ask.id, {
      nativeSearchEnhancementsEnabled: false,
      memoryEnabled: false,
      askUserQuestionAutoResolutionEnabled: false
    })
    return
  }
  if (ask.method === 'interaction/requestProviderRuntimeHeaders') {
    const apiKey = pickZcodeRuntimeHeadersApiKey({
      askProviderId: readString(readRecord(ask.params)?.providerId),
      credentials,
      providerCredentials: familyAnswers?.providerCredentials ?? [],
      entitledProviderIds: familyAnswers?.entitledProviderIds ?? []
    })
    if (apiKey) {
      connection.respond(ask.id, {
        headersApplied: true,
        requestAuth: { apiKey }
      })
    } else {
      connection.respondWithError(ask.id, -32000, 'no coding plan key is available to Orca')
    }
    return
  }
  if (ask.method === 'interaction/requestOfficialMcpAuthHeaders') {
    // A coded result, never an error envelope — an error stalls materialization.
    connection.respond(ask.id, { ok: false, reason: 'official_auth_unavailable' })
    return
  }
  connection.respondWithError(ask.id, -32601, `Orca does not answer ${ask.method}`)
}
