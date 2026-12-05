import { boundPayload } from '../../../native-chat/agent-session-journal/item-lifecycle/journal-payload-bounds'
import type {
  ProviderTimelineEvent,
  ProviderTimelineJoin
} from '../../../native-chat/agent-session-timeline/provider-timeline-event'
import type { ZcodeSubagentLinkage } from '../subagents/zcode-subagent-linkage'

// zcode's mid-turn stream: `model.streaming` text/reasoning deltas and `tool.updated` tool cards.
// The turn key comes from the translator, which tracks the current turn by its first frame.
// A mirrored child tool frame routes through the linkage to a produced card at thread scope;
// the session's own frames keep the exact parent path below.

const TOOL_OUTPUT_LIMITS = { inlineHeadBytes: 16 * 1024 }

export function zcodeModelStreamingEvents(
  payload: unknown,
  turnKey: string | null,
  providerSessionId: string
): ProviderTimelineEvent[] {
  const kind = readString(readRecord(payload)?.kind)
  const delta = readString(readRecord(payload)?.delta)
  if (!delta) {
    return []
  }
  const join = { thread: providerSessionId, ...(turnKey ? { turn: turnKey } : {}) }
  if (kind === 'text_delta') {
    return [
      {
        type: 'text.delta',
        item: { stream: turnKey ?? providerSessionId },
        channel: 'assistant',
        text: delta,
        join
      }
    ]
  }
  if (kind === 'reasoning_delta') {
    return [
      {
        type: 'text.delta',
        item: { stream: `${turnKey ?? providerSessionId}:reasoning` },
        channel: 'reasoning',
        text: delta,
        join
      }
    ]
  }
  // `tool_call` declarations cache the tool identity the following tool.updated frames carry.
  return []
}

export function zcodeToolUpdatedEvents(
  payload: unknown,
  turnKey: string | null,
  providerSessionId: string,
  linkage?: ZcodeSubagentLinkage | null
): ProviderTimelineEvent[] {
  const record = readRecord(payload)
  const callId = readString(record?.toolCallId)
  if (!callId) {
    return []
  }
  if (linkage && record) {
    // The child-identity frames of record (source 'subagent' carrying childSessionId,
    // childToolCallId and parentToolCallId) route through the linkage; a null verdict is the
    // session's own frame and falls to the unchanged parent path below.
    const child = zcodeChildToolEvents(record, payload, callId, providerSessionId, linkage)
    if (child !== null) {
      return child
    }
  }
  const name = readString(record?.toolName) ?? 'tool'
  const kind = readString(record?.kind)
  const input = record?.input
  const join = { thread: providerSessionId, ...(turnKey ? { turn: turnKey } : {}) }
  const body = (state: 'running' | 'completed' | 'failed', output?: string | null) =>
    toolCardBody(name, input, callId, state, output)
  if (kind === 'scheduled') {
    return [{ type: 'item.open', item: callId, body: body('running'), join }]
  }
  if (kind === 'started') {
    return [{ type: 'item.update', item: callId, body: body('running'), join }]
  }
  if (kind === 'progress') {
    const tail = readString(record?.outputTail) ?? readString(record?.stderrTail)
    return [
      ...(tail
        ? [{ type: 'item.update' as const, item: callId, body: body('running', tail), join }]
        : []),
      { type: 'activity', text: `${name}…` }
    ]
  }
  if (kind === 'result') {
    const output = readString(record?.output) ?? readString(record?.outputTail)
    return [
      { type: 'item.close', item: callId, body: body('completed', output), join },
      { type: 'activity', text: null }
    ]
  }
  if (kind === 'error') {
    const output = readString(record?.error) ?? readString(record?.message)
    return [{ type: 'item.close', item: callId, body: body('failed', output), join }]
  }
  return kind ? [{ type: 'provider.frame', frameKind: `tool.updated.${kind}`, payload, join }] : []
}

/** One child frame's routing: the same card shapes keyed by the verdict's item id, carrying the
 *  producer, at thread scope — never the parent's open turn, never a parent activity line. Null
 *  hands the frame back to the parent path; a fault or an unroutable child frame lands as the
 *  bounded fallback row (thread scope), never a throw into the notification path. */
function zcodeChildToolEvents(
  record: Record<string, unknown>,
  payload: unknown,
  callId: string,
  providerSessionId: string,
  linkage: ZcodeSubagentLinkage
): ProviderTimelineEvent[] | null {
  const fallback = (): ProviderTimelineEvent[] =>
    zcodeChildFallbackRow(payload, readString(record.kind), providerSessionId)
  try {
    linkage.observe(record)
    const verdict = linkage.childVerdict(record, callId)
    if (verdict === null) {
      return null
    }
    if (verdict.kind === 'unroutable') {
      return fallback()
    }
    const name = readString(record.toolName) ?? 'tool'
    const kind = readString(record.kind)
    const input = record.input
    const producer = verdict.producer
    const join: ProviderTimelineJoin = {
      thread: providerSessionId,
      scope: { kind: 'thread' }
    }
    const body = (state: 'running' | 'completed' | 'failed', output?: string | null) =>
      toolCardBody(name, input, callId, state, output)
    if (kind === 'scheduled') {
      return [{ type: 'item.open', item: verdict.itemId, body: body('running'), producer, join }]
    }
    if (kind === 'started') {
      return [{ type: 'item.update', item: verdict.itemId, body: body('running'), producer, join }]
    }
    if (kind === 'progress') {
      const tail = readString(record.outputTail) ?? readString(record.stderrTail)
      return tail
        ? [
            {
              type: 'item.update',
              item: verdict.itemId,
              body: body('running', tail),
              producer,
              join
            }
          ]
        : []
    }
    if (kind === 'result') {
      const output = readString(record.output) ?? readString(record.outputTail)
      return [
        {
          type: 'item.close',
          item: verdict.itemId,
          body: body('completed', output),
          producer,
          join
        }
      ]
    }
    if (kind === 'error') {
      const output = readString(record.error) ?? readString(record.message)
      return [
        { type: 'item.close', item: verdict.itemId, body: body('failed', output), producer, join }
      ]
    }
    return fallback()
  } catch {
    return fallback()
  }
}

/** The unexpected-frame arm for a child frame: the bounded fallback row at thread scope. */
function zcodeChildFallbackRow(
  payload: unknown,
  kind: string | null,
  providerSessionId: string
): ProviderTimelineEvent[] {
  const join: ProviderTimelineJoin = {
    thread: providerSessionId,
    scope: { kind: 'thread' }
  }
  return kind ? [{ type: 'provider.frame', frameKind: `tool.updated.${kind}`, payload, join }] : []
}

/** The one card body both paths map: name, input, state and the bounded output, nothing more. */
function toolCardBody(
  name: string,
  input: unknown,
  callId: string,
  state: 'running' | 'completed' | 'failed',
  output?: string | null
) {
  return {
    kind: 'tool-call' as const,
    name,
    input,
    callId,
    state,
    ...(output ? { output: boundPayload(output, TOOL_OUTPUT_LIMITS) } : {})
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
