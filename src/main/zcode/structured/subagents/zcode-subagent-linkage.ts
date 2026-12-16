// The single interpreter of a child's identity on the parent stream (04-CONTEXT D-01): a
// mirrored child tool frame stamps its producer with the child's own session id and keys its
// card by the child's own call id, one card per call. Pure frame reading plus a small registry
// — no repeating timer and no child-session subscription ever live here (roadmap D5).

import type { AgentJournalProducerLinkage } from '../../../../shared/agent-session/journal/agent-session-journal-types'

/** The routing verdict for one tool frame payload; null means the session's own (parent) path. */
export type ZcodeSubagentFrameVerdict =
  | { kind: 'child'; itemId: string; producer: AgentJournalProducerLinkage }
  /** A child frame whose captured identity fields cannot route it (no child session id): the
   *  bounded fallback row, never root attribution under the parent's turn (T-04-04). */
  | { kind: 'unroutable' }

/** The spawn-call facts a child frame binds, keyed by child session id — the chain walk's input. */
export type ZcodeSpawnCallFacts = {
  agentId: string
  /** The spawn call's own tool call id on the parent stream. */
  parentToolCallId: string | null
  agentType: string | null
}

export type ZcodeSubagentLinkageOptions = {
  /** Nothing today; the spawn-chain walk (04-03) extends this object, never the call sites. */
}

/** The spawn-chain lookup the roster fold stamps `ownerId` through: the session wires this walk
 *  beside the lane's resolver, one registry feeding both (04-03). Null keeps the row flat. */
export type ZcodeSpawnChainOwnerOf = (
  childSessionId: string,
  rowParentRef?: string
) => string | null

/** The spawn-chain depth the walk trusts from parent-stream evidence alone; the runtime of record
 *  nests one level (04-01: nested-spawn-not-achievable — the child toolset has no Agent tool), so
 *  the cap only pins the bound against a crafted cyclic registry (T-04-07; Claude's linkage
 *  precedent MAX_PARENT_RESOLUTION_DEPTH). */
const MAX_SPAWN_CHAIN_DEPTH = 8

export class ZcodeSubagentLinkage {
  /** child session id → spawn-call facts, from the child frames the parent stream mirrors. */
  private readonly spawnCalls = new Map<string, ZcodeSpawnCallFacts>()
  /** A child's own Agent spawn call id → the child session that owns the call: the map parent
   *  references resolve through (the parent session's own calls are never child frames, so they
   *  never enter it — their children stay flat). */
  private readonly spawnCallOwners = new Map<string, string>()

  constructor(_options: ZcodeSubagentLinkageOptions = {}) {}

  /** Notes every tool frame's spawn facts; the session's own frames leave the registry untouched. */
  observe = (payload: unknown): void => {
    const record = readRecord(payload)
    const childSessionId = readString(record?.childSessionId)
    if (!childSessionId || !this.isChildFrame(record)) {
      return
    }
    this.spawnCalls.set(childSessionId, {
      agentId: readString(record?.agentId) ?? childSessionId,
      parentToolCallId: readString(record?.parentToolCallId),
      agentType: readString(record?.agentType)
    })
    const childToolCallId = readString(record?.childToolCallId)
    if (childToolCallId && readString(record?.toolName) === 'Agent') {
      this.spawnCallOwners.set(childToolCallId, childSessionId)
    }
  }

  /** Resolves one tool frame: null hands it to the parent path; a child verdict keys the card by
   *  the child's own call id when the frame carries one, else the frame's tool call id. */
  childVerdict = (payload: unknown, frameToolCallId: string): ZcodeSubagentFrameVerdict | null => {
    const record = readRecord(payload)
    if (!this.isChildFrame(record)) {
      return null
    }
    const childSessionId = readString(record?.childSessionId)
    if (!childSessionId) {
      return { kind: 'unroutable' }
    }
    const parentToolCallId = readString(record?.parentToolCallId)
    return {
      kind: 'child',
      itemId: readString(record?.childToolCallId) ?? frameToolCallId,
      producer: {
        agentId: childSessionId,
        producerKind: 'agent',
        ...(parentToolCallId ? { providerParentRef: parentToolCallId } : {})
      }
    }
  }

  /** The spawn-call facts bound so far; 04-03's roster read walks the chain from here. */
  spawnCallOf = (childSessionId: string): ZcodeSpawnCallFacts | null =>
    this.spawnCalls.get(childSessionId) ?? null

  /** The child session that owns this row's spawner, walked from the row's explicit parent
   *  reference (a V4 row may carry one, D-05) or the registry's spawn-call binding — one step
   *  per level, bounded by MAX_SPAWN_CHAIN_DEPTH with a self-reference guard: a cycle ends with
   *  the last resolvable owner, a row is never its own owner, an unresolvable reference stays
   *  flat (never a guessed attribution, D-05/register 6). */
  ownerOf = (childSessionId: string, rowParentRef?: string): string | null => {
    const seen = new Set<string>([childSessionId])
    let current = childSessionId
    let parentRef = rowParentRef ?? null
    let owner: string | null = null
    for (let depth = 0; depth < MAX_SPAWN_CHAIN_DEPTH; depth += 1) {
      parentRef ??= this.spawnCalls.get(current)?.parentToolCallId ?? null
      if (parentRef === null) {
        break
      }
      const next = this.spawnCallOwners.get(parentRef) ?? null
      if (next === null || seen.has(next)) {
        break
      }
      seen.add(next)
      owner = next
      current = next
      parentRef = null
    }
    return owner
  }

  /** A frame is a child frame when its source names a subagent or it carries a child session id. */
  private isChildFrame(record: Record<string, unknown> | null): boolean {
    return readString(record?.source) === 'subagent' || readString(record?.childSessionId) !== null
  }
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
      (value as Record<string, unknown>)
    : null
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}
