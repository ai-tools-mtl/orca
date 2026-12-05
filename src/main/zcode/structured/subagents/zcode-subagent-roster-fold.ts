// Folds a zcode subagent roster reply into host child-work evidence: running rows become live
// observations, ended rows terminal edges, childSessionId the thread_id handle. The one test
// this phase commits is this fold as a codec (D-04); the mapping semantics reuse HighCWu's.

import type { AgentChildWorkEvidence } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import type {
  ZcodeSubagentEndedRow,
  ZcodeSubagentRosterReply,
  ZcodeSubagentRunningRow
} from './zcode-subagent-roster'

/** The roster's ended statuses mapped onto AGENT_CHILD_WORK_OUTCOMES:
 *  success→succeeded, failed→failed, cancelled→cancelled, lost→unknown. */
export type ZcodeSubagentTerminalOutcome = 'succeeded' | 'failed' | 'cancelled' | 'unknown'

// runId carries toolCallId — the O5 verdict `stable-toolCallId` (PROBES 30-resume-replay,
// 2026-12-05: the ended row's toolCallId identical across two children across a resume) —
// falling back to agentId, else absent.
function rowRunId(row: { toolCallId?: string; agentId?: string }): string | undefined {
  return row.toolCallId ?? row.agentId
}

function liveState(status: ZcodeSubagentRunningRow['status']): 'working' | 'waiting' | 'blocked' {
  return status === 'waiting' || status === 'blocked' ? status : 'working'
}

function endedOutcome(status: ZcodeSubagentEndedRow['status']): ZcodeSubagentTerminalOutcome {
  switch (status) {
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'lost':
      return 'unknown'
    case 'success':
    case undefined:
      return 'succeeded'
  }
}

/** Maps the roster's enumerated field allowlist only; a row without its child session id is skipped. */
export function foldZcodeSubagentRoster(
  reply: ZcodeSubagentRosterReply,
  observedAt: number
): AgentChildWorkEvidence[] {
  const evidence: AgentChildWorkEvidence[] = []
  for (const row of reply.running ?? []) {
    if (!row.childSessionId) {
      continue
    }
    evidence.push({
      type: 'live',
      observedAt,
      child: {
        handle: {
          idKind: 'thread_id',
          id: row.childSessionId,
          ...(rowRunId(row) ? { runId: rowRunId(row) } : {})
        },
        kind: 'agent',
        residency: 'background',
        state: liveState(row.status),
        ...(row.title ? { name: row.title } : {}),
        ...(row.summary ? { description: row.summary } : {}),
        ...(row.subagentType ? { agentType: row.subagentType } : {}),
        stoppable: false
      }
    })
  }
  for (const row of reply.ended?.items ?? []) {
    if (!row.childSessionId) {
      continue
    }
    evidence.push({
      type: 'ended',
      observedAt,
      handle: {
        idKind: 'thread_id',
        id: row.childSessionId,
        ...(rowRunId(row) ? { runId: rowRunId(row) } : {})
      },
      outcome: endedOutcome(row.status),
      ...(row.summary ? { lastMessage: row.summary } : {})
    })
  }
  return evidence
}
