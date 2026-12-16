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

// The Edit frame capture of record (probe 80, 2026-12-06): a parent session's tool.updated
// frames omit the call's input (payload carries inputOmitted true + inputRef "model_stream",
// no input field) — the model stream declares it verbatim in the tool_call payload one frame
// earlier, and its result frame carries no toolName either (the open body's name is replaced
// by the nameless close body; the wired 4.1.2 run shows the same shape). The card body joins
// the cached declaration's input and name so the renderer's existing derivation sees the
// fields and the edit-tool name it folds. Display-only join through the same bounded frame
// path: no filesystem read and no new trust surface (T-08-27).
const STREAM_TOOL_INPUT_LIMITS = { maxEntries: 512, maxInputJsonChars: 256 * 1024 }
const streamToolDeclarations = new Map<string, { name: string | null; input: unknown }>()

function cacheStreamToolDeclaration(
  toolCallId: unknown,
  input: unknown,
  name: unknown,
  providerSessionId: string
): void {
  const id = readString(toolCallId)
  if (!id || ((input === undefined || input === null) && name === null)) {
    return
  }
  if (
    input !== undefined &&
    input !== null &&
    JSON.stringify(input).length > STREAM_TOOL_INPUT_LIMITS.maxInputJsonChars
  ) {
    return
  }
  const key = `${providerSessionId}:${id}`
  // Re-setting an existing key refreshes its FIFO position; the bound evicts the oldest.
  const hasInput = input !== undefined && input !== null
  const declaration: { name: string | null; input: unknown } = {
    name: readString(name),
    input: hasInput ? input : undefined
  }
  streamToolDeclarations.delete(key)
  streamToolDeclarations.set(key, declaration)
  while (streamToolDeclarations.size > STREAM_TOOL_INPUT_LIMITS.maxEntries) {
    const oldest = streamToolDeclarations.keys().next().value
    if (oldest === undefined) {
      break
    }
    streamToolDeclarations.delete(oldest)
  }
}

function readStreamToolDeclaration(
  callId: string,
  providerSessionId: string
): { name: string | null; input: unknown } | undefined {
  return streamToolDeclarations.get(`${providerSessionId}:${callId}`)
}

export function zcodeModelStreamingEvents(
  payload: unknown,
  turnKey: string | null,
  providerSessionId: string
): ProviderTimelineEvent[] {
  const record = readRecord(payload)
  const kind = readString(record?.kind)
  if (kind === 'tool_call') {
    cacheStreamToolDeclaration(
      record?.toolCallId,
      record?.input,
      record?.toolName,
      providerSessionId
    )
  }
  const join = { thread: providerSessionId, ...(turnKey ? { turn: turnKey } : {}) }
  // The runtime signals a provider/model stream error here (no delta) and may retry the request;
  // surface it once per turn instead of leaving the row silent until a terminal event.
  if (kind === 'error') {
    return [
      {
        type: 'item.open',
        item: `${turnKey ?? providerSessionId}:stream-error`,
        body: {
          kind: 'status',
          text: 'ZCode reported a model stream error; it may retry the provider request.'
        },
        join
      }
    ]
  }
  const delta = readString(record?.delta)
  if (!delta) {
    return []
  }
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
  const name = readString(record?.toolName)
  const kind = readString(record?.kind)
  const input = record?.input
  const join = { thread: providerSessionId, ...(turnKey ? { turn: turnKey } : {}) }
  const body = (state: 'running' | 'completed' | 'failed', output?: string | null) =>
    toolCardBody(name, input, callId, state, output, providerSessionId)
  if (kind === 'scheduled') {
    return [{ type: 'item.open', item: callId, body: body('running'), join }]
  }
  if (kind === 'started') {
    return [{ type: 'item.update', item: callId, body: body('running'), join }]
  }
  if (kind === 'progress') {
    const tail = readString(record?.outputTail) ?? readString(record?.stderrTail)
    // The activity line reads the same joined name the card body does: parent progress frames
    // may omit toolName (probe 80) — never interpolate the raw nullable.
    const shown = name ?? readStreamToolDeclaration(callId, providerSessionId)?.name ?? 'tool'
    return [
      ...(tail
        ? [{ type: 'item.update' as const, item: callId, body: body('running', tail), join }]
        : []),
      { type: 'activity', text: `${shown}…` }
    ]
  }
  if (kind === 'result') {
    // The capture of record (probe 80; the phase-5 mirrored Write frames agree): this runtime
    // nests the tool result as an object — {success, content, …} — so the fold's created-file
    // wording reads result.content when no flat output field rides the frame.
    const output =
      readString(record?.output) ??
      readString(record?.outputTail) ??
      readString(readRecord(record?.result)?.content)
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
    const name = readString(record.toolName)
    const kind = readString(record.kind)
    const input = record.input
    const producer = verdict.producer
    const join: ProviderTimelineJoin = {
      thread: providerSessionId,
      scope: { kind: 'thread' }
    }
    const body = (state: 'running' | 'completed' | 'failed', output?: string | null) =>
      toolCardBody(name, input, callId, state, output, providerSessionId)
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
  name: string | null,
  input: unknown,
  callId: string,
  state: 'running' | 'completed' | 'failed',
  output?: string | null,
  providerSessionId?: string
) {
  // The capture of record (probe 80; the wired 4.1.2 run agrees): parent tool.updated frames
  // omit the call's input, and the nameless result frame replaces the open body — join the
  // model stream's cached declaration so the fold sees the edit-tool name and the fields it
  // reads. Inline inputs and framed names (mirrored child frames) pass through verbatim.
  const declaration = providerSessionId
    ? readStreamToolDeclaration(callId, providerSessionId)
    : undefined
  return {
    kind: 'tool-call' as const,
    name: name ?? declaration?.name ?? 'tool',
    input: input ?? declaration?.input,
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
