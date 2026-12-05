// Folds a zcode subagent roster reply into host child-work evidence: running rows become live
// observations, ended rows terminal edges, childSessionId the thread_id handle. The one test
// this phase commits is this fold as a codec (D-04); the mapping semantics reuse HighCWu's.

import type { AgentChildWorkEvidence } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import type { ZcodeSubagentRosterReply } from './zcode-subagent-roster'

/** The roster's ended statuses mapped onto AGENT_CHILD_WORK_OUTCOMES:
 *  success→succeeded, failed→failed, cancelled→cancelled, lost→unknown. */
export type ZcodeSubagentTerminalOutcome = 'succeeded' | 'failed' | 'cancelled' | 'unknown'

/** Skeleton (D-05): the signature 03-03 implements and the phase's one test pins. */
export function foldZcodeSubagentRoster(
  reply: ZcodeSubagentRosterReply,
  observedAt: number
): AgentChildWorkEvidence[] {
  void reply
  void observedAt
  return []
}
