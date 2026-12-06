// The plane-aware zcode subagent roster read: the legacy `session/subagents` method name lives
// only in this file, so a V4-plane swap stays a one-file change (D-06). Event-driven refresh
// only — 'open' and 'input-accepted' are the sole triggers; no timer exists here on purpose.

import type { CapabilityProbeCache } from '../../../../shared/concurrency/capability-probe-cache'
import type { AgentChildWorkEvidence } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import type { ZcodeAppServerConnection } from '../../app-server/zcode-app-server-connection-types'
import {
  isZcodeAppServerRequestError,
  ZcodeAppServerUnsupportedError
} from '../../app-server/zcode-app-server-errors'
import type { StructuredAgentSessionLogger } from '../../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import type { ZcodeSpawnChainOwnerOf } from './zcode-subagent-linkage'
import { foldZcodeSubagentRoster } from './zcode-subagent-roster-fold'

/** The roster request; `endedLimit` bounds one ended page (rows arrive paged, never complete). */
export type ZcodeSubagentRosterParams = {
  sessionId: string
  endedCursor?: string
  endedLimit: number
}

/** One live roster row, typed tolerantly — 03-02's live run of record is the field-level truth.
 *  The legacy row carries no parent field (D-11); a V4 row's `parentToolCallId` would flow into
 *  the fold's nesting walk without a code change (D-05's reversible swap). */
export type ZcodeSubagentRunningRow = {
  childSessionId?: string
  agentId?: string
  toolCallId?: string
  parentToolCallId?: string
  subagentType?: string
  title?: string
  summary?: string
  status?: 'running' | 'waiting' | 'blocked'
  startedAt?: number
  endedAt?: number
}

/** One ended roster row; `lost` folds to the unknown outcome. Parent reference: see the live row. */
export type ZcodeSubagentEndedRow = {
  childSessionId?: string
  agentId?: string
  toolCallId?: string
  parentToolCallId?: string
  subagentType?: string
  title?: string
  summary?: string
  status?: 'success' | 'failed' | 'cancelled' | 'lost'
  startedAt?: number
  endedAt?: number
}

/** The roster reply, tolerant: every field optional until 03-02 pins the live shape. */
export type ZcodeSubagentRosterReply = {
  revision?: number
  childSessionIds?: readonly string[]
  running?: readonly ZcodeSubagentRunningRow[]
  ended?: {
    total?: number
    items?: readonly ZcodeSubagentEndedRow[]
    nextCursor?: string
  }
}

/** Why the roster is re-read; the only two triggers (D-03). */
export type ZcodeSubagentRosterTrigger = 'open' | 'input-accepted'

export type ZcodeSubagentRosterDeps = {
  /** The live app-server connection the roster request rides. */
  connection: () => ZcodeAppServerConnection
  /** The provider session whose subagents the roster lists; null reads nothing. */
  providerSessionId: () => string | null
  /** The per-connection probe cache: an unsupported roster is remembered for its retry window (D-01). */
  capabilities: () => CapabilityProbeCache<string>
  now: () => number
  requestTimeoutMs: number | null
  /** Warn-only reporting for refused or unsupported reads. */
  log?: StructuredAgentSessionLogger
  /** The shared linkage's spawn-chain walk (04-03): the same registry instance the lane's
   *  translator feeds; absent keeps every row flat. */
  ownerOf?: ZcodeSpawnChainOwnerOf
  /** The evidence outlet the session wires to deps.onChildWorkEvidence. */
  publish: (evidence: AgentChildWorkEvidence[]) => void
}

/** The roster read surface: one trigger-named refresh plus the session-end settlement edge. */
export type ZcodeSubagentRoster = {
  refresh: (trigger: ZcodeSubagentRosterTrigger) => Promise<void>
  publishSessionEnded: () => void
}

export const ZCODE_SUBAGENT_ROSTER_METHOD = 'session/subagents'

const ENDED_LIMIT = 20
/** 50 pages × 20 ended rows: the DoS stop against a hostile eternal cursor (T-03-08); the next
 *  trigger re-reads from the front, so nothing accumulates across reads. */
const ENDED_PAGE_BOUND = 50

async function readRosterPage(
  connection: ZcodeAppServerConnection,
  sessionId: string,
  endedCursor: string | undefined,
  timeoutMs: number | null
): Promise<ZcodeSubagentRosterReply> {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
  return (await connection.request(
    ZCODE_SUBAGENT_ROSTER_METHOD,
    { sessionId, endedLimit: ENDED_LIMIT, ...(endedCursor ? { endedCursor } : {}) },
    { timeoutMs }
  )) as ZcodeSubagentRosterReply
}

/** The full roster read: live rows once, ended rows paged to exhaustion or the DoS bound. */
async function readRoster(
  connection: ZcodeAppServerConnection,
  sessionId: string,
  timeoutMs: number | null
): Promise<ZcodeSubagentRosterReply> {
  let reply = await readRosterPage(connection, sessionId, undefined, timeoutMs)
  let cursor = reply.ended?.nextCursor
  for (
    let page = 1;
    typeof cursor === 'string' && cursor.length > 0 && page < ENDED_PAGE_BOUND;
    page++
  ) {
    const next = await readRosterPage(connection, sessionId, cursor, timeoutMs)
    reply = {
      ...reply,
      ended: {
        total: next.ended?.total ?? reply.ended?.total,
        items: [...(reply.ended?.items ?? []), ...(next.ended?.items ?? [])],
        nextCursor: next.ended?.nextCursor
      }
    }
    cursor = next.ended?.nextCursor
  }
  return reply
}

export function createZcodeSubagentRoster(deps: ZcodeSubagentRosterDeps): ZcodeSubagentRoster {
  let lastPublished: string | null = null
  return {
    async refresh(trigger) {
      void trigger
      const sessionId = deps.providerSessionId()
      if (!sessionId) {
        return
      }
      const reply = await deps
        .capabilities()
        .runWithFallback(
          ZCODE_SUBAGENT_ROSTER_METHOD,
          () => readRoster(deps.connection(), sessionId, deps.requestTimeoutMs),
          async () => null,
          (error) => error instanceof ZcodeAppServerUnsupportedError
        )
        .catch((error: unknown) => {
          // A coded refusal (-32004 not-found, -32602 params) is not unsupported: one quiet
          // warn with the code, publish nothing, cache nothing — the next trigger retries.
          if (isZcodeAppServerRequestError(error)) {
            deps.log?.warn('zcode refused the subagent roster read', {
              scope: 'zcode-subagent-roster',
              sessionId,
              code: error.code
            })
            return null
          }
          // Any other failure must not fail the trigger's caller, but it may not vanish
          // unobserved either: one quiet warn, then swallow at the call site.
          deps.log?.warn('zcode subagent roster read failed', {
            scope: 'zcode-subagent-roster',
            sessionId,
            error
          })
          return null
        })
      if (reply === null) {
        // Unsupported (remembered for the capability cache's 30-minute retry window) or refused:
        // no rows, no failed turn, no error — SUBA-07's whole arm.
        return
      }
      const evidence = foldZcodeSubagentRoster(reply, deps.now(), deps.ownerOf)
      // The fingerprint compares content only — every edge stamps a fresh observedAt, so the
      // stable form is what decides; an unchanged read publishes nothing (D-02's then-changes).
      const fingerprint = JSON.stringify(evidence.map((edge) => ({ ...edge, observedAt: 0 })))
      if (fingerprint === lastPublished) {
        return
      }
      lastPublished = fingerprint
      deps.publish(evidence)
    },
    publishSessionEnded() {
      deps.publish([{ type: 'session-ended', observedAt: deps.now() }])
    }
  }
}
