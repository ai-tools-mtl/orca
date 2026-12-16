import type { ProviderTimelineEvent } from '../../../native-chat/agent-session-timeline/provider-timeline-event'
import type { StructuredAgentSessionLogger } from '../../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import type { ZcodeAppServerConnection } from '../../app-server/zcode-app-server-connection-types'
import { readRecord, readString } from '../catalog/zcode-model-catalog-rows'

// A completed turn that streamed no assistant text still owes the chat its reply (RESL-02,
// 04-CONTEXT D-04): poll `session/messages` for up to ZCODE_NO_DELTA_REPLY_MS (4 s), take the
// last assistant row's string text from the recorded reply-row shape ({info, parts[]} with
// typed text parts), and emit it as an assistant message row joined to the ended turn. Honest
// edges (the flagged empty-input disposition): an empty page or a page with no assistant row
// keeps polling until the deadline, then ends with one quiet warn and no invented row; a read
// error ends the window at once; the returned cancel (held by the session) tears the loop
// down between ticks — the deadline bounds any in-flight read.

export const ZCODE_NO_DELTA_REPLY_MS = 4_000

const PAGE_LIMIT = 200
const POLL_PAUSE_MS = 250

export type ZcodeNoDeltaReplyDeps = {
  connection: ZcodeAppServerConnection
  providerSessionId: string
  /** The ended turn's key — the reply row joins it. */
  turnKey: string | null
  /** The turn's input anchor: messages are read from it forward, so only the turn's rows appear. */
  inputMessageId: string
  emit: (events: ProviderTimelineEvent[]) => void
  now: () => number
  /** The session's logger is optional in its deps; the warn stays quiet without one. */
  log?: StructuredAgentSessionLogger
  deadlineMs?: number
}

/** Arms the bounded poll; never rejects. Returns the cancel the session holds for its end. */
export function pollZcodeNoDeltaReply(deps: ZcodeNoDeltaReplyDeps): () => void {
  let canceled = false
  void runNoDeltaPoll(deps, () => canceled).catch(() => undefined)
  return () => {
    canceled = true
  }
}

export type ZcodeNoDeltaReplyTarget = { turnKey: string; inputMessageId: string }

/** The ended completed turn a no-delta poll should arm for, or null: only a turn.end-bearing
 *  completion with a known input anchor that streamed no assistant text qualifies (RESL-02). */
export function zcodeNoDeltaReplyTarget(
  type: string,
  events: ProviderTimelineEvent[],
  translator: ZcodeNoDeltaReplyEligibility
): ZcodeNoDeltaReplyTarget | null {
  if (type !== 'turn.completed') {
    return null
  }
  const end = events.find((event) => event.type === 'turn.end')
  const turnKey = end?.type === 'turn.end' ? (end.turn ?? null) : null
  const inputMessageId = translator.inputMessageIdOf(turnKey)
  if (turnKey === null || inputMessageId === null || translator.streamedText(turnKey)) {
    return null
  }
  return { turnKey, inputMessageId }
}

/** The translator reads the arm's eligibility: the turn's anchor and its streamed-text state. */
type ZcodeNoDeltaReplyEligibility = {
  inputMessageIdOf(turnKey: string | null): string | null
  streamedText(turnKey: string | null): boolean
}

async function runNoDeltaPoll(deps: ZcodeNoDeltaReplyDeps, canceled: () => boolean): Promise<void> {
  const deadline = deps.now() + (deps.deadlineMs ?? ZCODE_NO_DELTA_REPLY_MS)
  let afterMessageId: string | null = deps.inputMessageId
  let warned = false
  const quietWarn = (reason: string): void => {
    if (warned) {
      return
    }
    warned = true
    deps.log?.warn('zcode no-delta reply poll ended without a reply row', {
      scope: 'zcode-no-delta-reply',
      sessionId: deps.providerSessionId,
      reason
    })
  }
  try {
    while (!canceled() && deps.now() < deadline) {
      const page = await deps.connection.request(
        'session/messages',
        {
          sessionId: deps.providerSessionId,
          ...(afterMessageId ? { afterMessageId } : {}),
          limit: PAGE_LIMIT
        },
        { timeoutMs: Math.max(1, deadline - deps.now()) }
      )
      const listed = readRecord(page)?.messages
      const rows = Array.isArray(listed) ? listed : []
      const reply = lastAssistantReply(rows)
      if (reply !== null) {
        deps.emit([replyRowEvent(deps, reply)])
        return
      }
      const lastId = rowMessageId(rows.at(-1))
      if (rows.length >= PAGE_LIMIT && lastId !== null) {
        afterMessageId = lastId
        continue
      }
      await pause(Math.max(1, Math.min(POLL_PAUSE_MS, deadline - deps.now())))
    }
    if (!canceled()) {
      quietWarn('deadline')
    }
  } catch {
    quietWarn('read-error')
  }
}

/** The last assistant row's string text, or null: only string-typed text parts count. */
function lastAssistantReply(rows: unknown[]): { messageId: string | null; text: string } | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = readRecord(rows[index])
    const info = readRecord(row?.info)
    if (info?.role !== 'assistant') {
      continue
    }
    const parts = Array.isArray(row?.parts) ? row.parts : []
    const texts: string[] = []
    for (const part of parts) {
      const record = readRecord(part)
      if (record?.type !== 'text' || typeof record.text !== 'string' || record.text === '') {
        continue
      }
      texts.push(record.text)
    }
    if (texts.length === 0) {
      continue
    }
    return { messageId: readString(info.messageId), text: texts.join('\n\n') }
  }
  return null
}

/** The assistant message row joined to the ended turn — identity from the row of record. */
function replyRowEvent(
  deps: ZcodeNoDeltaReplyDeps,
  reply: { messageId: string | null; text: string }
): ProviderTimelineEvent {
  return {
    type: 'item.open',
    item: reply.messageId ?? `${deps.turnKey ?? deps.providerSessionId}:reply`,
    body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: reply.text }] },
    join: { thread: deps.providerSessionId, ...(deps.turnKey ? { turn: deps.turnKey } : {}) }
  }
}

function rowMessageId(row: unknown): string | null {
  return readString(readRecord(readRecord(row)?.info)?.messageId)
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })
