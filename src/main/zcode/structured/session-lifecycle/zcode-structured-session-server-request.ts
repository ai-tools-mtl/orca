// What one chat's session answers to the zcode app-server's own requests, from its launch until it closes.
import type { ZcodeRuntimeHeadersAsks } from './zcode-runtime-headers-ask'
import type { ZcodeStructuredSession } from './zcode-structured-session'
import {
  ZCODE_CREDENTIAL_CIPHER_ASK_DEGRADED,
  answerZcodeCredentialCipherAsk
} from '../../desktop/zcode-credential-cipher-ask'
import { zcodeReadOnlyAnswer } from '../prompts/zcode-structured-read-only'

/**
 * The one answer `interaction/requestOfficialMcpAuthHeaders` ever receives (zcode-acp
 * inventory row 72): a coded result, never an error envelope — an error stalls
 * materialization. Credential-free by construction: the reason is the only field.
 */
export const ZCODE_OFFICIAL_MCP_AUTH_DECLINE = {
  ok: false,
  reason: 'official_auth_unavailable'
} as const

/** Routes one server→client request and answers bookkeeping asks directly. */
export function answerZcodeServerRequest(
  session: ZcodeStructuredSession,
  headersAsks: ZcodeRuntimeHeadersAsks,
  method: string,
  params: unknown,
  id: number | string
): void {
  const { connection, deps, options, prompts } = session
  if (method === 'session/requestRuntimePreferences') {
    connection.respond(id, {
      nativeSearchEnhancementsEnabled: false,
      memoryEnabled: false,
      askUserQuestionAutoResolutionEnabled: false
    })
    return
  }
  if (method === 'interaction/requestProviderRuntimeHeaders') {
    headersAsks.answer({
      connection,
      params,
      id,
      credentials: deps.credentials,
      providerCredentials: deps.providerCredentials,
      entitledProviderIds: deps.entitledProviderIds,
      options,
      lane: session.lane,
      providerSessionId: session.providerSessionId,
      now: deps.now
    })
    return
  }
  if (method === 'interaction/requestOfficialMcpAuthHeaders') {
    connection.respond(id, ZCODE_OFFICIAL_MCP_AUTH_DECLINE)
    return
  }
  if (method === 'interaction/requestCredentialCipher') {
    // A bookkeeping ask like requestRuntimePreferences — on a 3.18+ runtime it fires mid-turn,
    // and an unanswered ask stalls the turn. The key load is async, so the answer lands in a
    // deferred promise; a coded decline rides the reply union (never respondWithError here) and
    // the ask is answered even on an unexpected fault.
    void answerZcodeCredentialCipherAsk(params)
      .then((answer) => connection.respond(id, answer))
      .catch(() => connection.respond(id, ZCODE_CREDENTIAL_CIPHER_ASK_DEGRADED))
    return
  }
  // A read-only session asks nobody: nobody watches it to answer, and it may do nothing that needs asking.
  const refusal = deps.launch.readOnly ? zcodeReadOnlyAnswer(method, deps.launch.readOnly) : null
  if (refusal) {
    connection.respond(id, refusal)
    return
  }
  if (method === 'interaction/requestPermission' || method === 'interaction/requestUserInput') {
    // handle can throw synchronously (unsupported shape); deferring keeps that throw inside
    // the promise so the provider still receives the error reply.
    void Promise.resolve()
      .then(() => prompts.handle(method, params, id))
      .catch((error: unknown) => {
        deps.logger?.warn('zcode interaction could not be answered', {
          scope: 'zcode-interaction',
          method,
          error
        })
        connection.respondWithError(id, -32603, String(error))
      })
    return
  }
  deps.logger?.warn('zcode app-server sent an unknown request', {
    scope: 'zcode-request-unknown',
    method
  })
  connection.respondWithError(id, -32601, `Orca does not answer ${method}`)
}
