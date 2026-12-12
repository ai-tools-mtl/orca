// Folds a zcode subagent roster reply into host child-work evidence: running rows become live
// observations, ended rows land as their own idle observation plus their terminal edge
// (childSessionId the thread_id handle). The one test this phase commits is this fold as a
// codec (D-04); the mapping semantics reuse HighCWu's.

import type { AgentChildWorkEvidence } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import type { ZcodeSpawnChainOwnerOf } from './zcode-subagent-linkage'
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

/** Maps the roster's enumerated field allowlist only; a row without its child session id is skipped.
 *  The optional spawn-chain walk (the shared linkage's `ownerOf`) stamps `ownerId` on the live
 *  observation — and the ended pair's idle observation — only when it resolves a different child
 *  session id; every other row lands flat (never a guessed parent, D-05/register 6). */
export function foldZcodeSubagentRoster(
  reply: ZcodeSubagentRosterReply,
  observedAt: number,
  ownerOf?: ZcodeSpawnChainOwnerOf
): AgentChildWorkEvidence[] {
  const rosterIds = new Set<string>()
  for (const row of [...(reply.running ?? []), ...(reply.ended?.items ?? [])]) {
    if (row.childSessionId) {
      rosterIds.add(row.childSessionId)
    }
  }
  // T-04-08: a stamped owner must be a child the roster itself reported as a row and never the
  // row itself — a fabricated or self-referential id resolves to no owner and the row stays flat.
  const ownerIdFor = (row: ZcodeSubagentRunningRow | ZcodeSubagentEndedRow): string | undefined => {
    const owner =
      row.childSessionId && ownerOf ? ownerOf(row.childSessionId, row.parentToolCallId) : null
    return owner !== null && owner !== row.childSessionId && rosterIds.has(owner)
      ? owner
      : undefined
  }
  const evidence: AgentChildWorkEvidence[] = []
  for (const row of reply.running ?? []) {
    if (!row.childSessionId) {
      continue
    }
    const ownerId = ownerIdFor(row)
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
        ...(ownerId ? { ownerId } : {}),
        stoppable: false
      }
    })
  }
  for (const row of reply.ended?.items ?? []) {
    if (!row.childSessionId) {
      continue
    }
    const ownerId = ownerIdFor(row)
    const facts = {
      handle: {
        idKind: 'thread_id' as const,
        id: row.childSessionId,
        ...(rowRunId(row) ? { runId: rowRunId(row) } : {})
      },
      kind: 'agent' as const,
      residency: 'background' as const,
      ...(row.title ? { name: row.title } : {}),
      ...(row.summary ? { description: row.summary } : {}),
      ...(row.subagentType ? { agentType: row.subagentType } : {}),
      ...(ownerId ? { ownerId } : {})
    }
    // The host's admission creates records from live evidence only, so an ended row lands as its
    // own idle observation (the facts the roster carries) and its ending settles that record —
    // the roster is poll-based and often first sees a child already ended.
    evidence.push({
      type: 'live',
      observedAt,
      child: { ...facts, state: 'idle', stoppable: false }
    })
    evidence.push({
      type: 'ended',
      observedAt,
      handle: facts.handle,
      outcome: endedOutcome(row.status),
      ...(row.summary ? { lastMessage: row.summary } : {})
    })
  }
  return evidence
}
