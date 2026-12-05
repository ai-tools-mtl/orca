// The plane-aware zcode subagent roster read: the legacy `session/subagents` method name lives
// only in this file, so a V4-plane swap stays a one-file change (D-06). Event-driven refresh
// only — 'open' and 'input-accepted' are the sole triggers; no timer exists here on purpose.

import type { ZcodeAppServerConnection } from '../../app-server/zcode-app-server-connection-types'
import type { AgentChildWorkEvidence } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import type { StructuredAgentSessionLogger } from '../../../native-chat/agent-session-wire/host/structured-agent-session-logger'

/** The roster read request; `endedLimit` bounds one ended page (rows arrive paged, never complete). */
export type ZcodeSubagentRosterParams = {
  sessionId: string
  endedCursor?: string
  endedLimit: number
}

/** One live roster row, typed tolerantly — 03-02's live run of record is the field-level truth. */
export type ZcodeSubagentRunningRow = {
  childSessionId?: string
  agentId?: string
  toolCallId?: string
  subagentType?: string
  title?: string
  summary?: string
  status?: 'running' | 'waiting' | 'blocked'
  startedAt?: number
  endedAt?: number
}

/** One ended roster row; `lost` folds to the unknown outcome. */
export type ZcodeSubagentEndedRow = {
  childSessionId?: string
  agentId?: string
  toolCallId?: string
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
  now: () => number
  requestTimeoutMs: number | null
  /** Warn-only reporting for refused or unsupported reads. */
  log?: StructuredAgentSessionLogger
  /** The evidence outlet the session wires to deps.onChildWorkEvidence. */
  publish: (evidence: AgentChildWorkEvidence[]) => void
}

/** The roster read surface: one trigger-named refresh plus the session-end settlement edge. */
export type ZcodeSubagentRoster = {
  refresh: (trigger: ZcodeSubagentRosterTrigger) => Promise<void>
  publishSessionEnded: () => void
}

/** Skeleton (D-05): contracts first, the read implementation arrives with 03-03. */
export function createZcodeSubagentRoster(deps: ZcodeSubagentRosterDeps): ZcodeSubagentRoster {
  void deps
  return {
    refresh: () => Promise.resolve(),
    publishSessionEnded: () => undefined
  }
}
