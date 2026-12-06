import { describe, expect, it } from 'vitest'
import { ZcodeTimelineTranslator } from './zcode-timeline-translator'

// THE phase's one committed test (04-CONTEXT D-06): the ending invariant. The parent's turn
// ends exactly once and only on its own terminal — a child's or background turn's terminal, a
// terminal resolving to an already-ended turn, and a duplicate terminal each emit no second
// ending (SC3; D-02: the latch compares the turn id, not the input id alone).
//
// Fixtures hand-copy the session/event payloads of record:
// .planning/phases/04-attribution-and-turn-settlement/frames/10-parent-stream.jsonl
// (both foreground turns of record, the background child turn pair) and
// .planning/phases/02-linux-verification-and-probe-matrix/frames/90-cancel-then-send.jsonl
// (the turn.failed shape of record; its stack field trimmed — the failure words read only
// error.message). The recorded desktop-continuous posture carries no interleaved child
// terminals, so the interleaved orders below arrange the REAL frames per the handoff — each
// arm labels its arrangement.

const SESSION_ID = 'sess_e4051107-1bc6-4f64-81e0-6683ec24598c'
const PARENT_KEY = 'query_97fb2aea-0f05-47a8-b2ad-e12cf03deb65'
const CHILD_KEY = '01a24856-327d-7868-8eec-196af0150095'
const TURN_B_KEY = 'query_2f2f450f-23bd-4ba5-a9c1-9e6760410e0e'
const PARENT_MESSAGE_ID = 'msg_mxazmflb_5d08bea7-27df-49d9-96f0-d4d3d8ac6fa7'
const CHILD_MESSAGE_ID = 'msg_mxazmryu_2dcb3964-c9d8-495a-a8ef-4441e5b54691'
const TURN_B_MESSAGE_ID = 'msg_mxazozjp_732452d6-e186-4f4e-9f1f-2a96296c573b'
const AT = 1796509922159

// frames/10-parent-stream.jsonl line 69 (seq 2): the parent turn.started of record, verbatim.
const PARENT_INPUT =
  'zcode probe turn: use your subagent tool (the agent tool that runs a child agent) to spawn exactly ONE subagent in the background. The child must do exactly one small thing: read the file probe-child-notes.txt in the workspace root and report its first line back in one line, then finish. Do nothing else in this parent turn.'
const PARENT_TURN_STARTED = {
  executionStartedAt: 1796509921965.354,
  turnNumber: 0,
  input: PARENT_INPUT,
  messageId: PARENT_MESSAGE_ID,
  foregroundExecutionId: 'runtime_command_1',
  queryId: PARENT_KEY
}

// frames/10-parent-stream.jsonl line 747 (seq 47): the parent turn.completed of record (bare —
// no inputId), verbatim.
const PARENT_TURN_COMPLETED = {
  response:
    "Spawned exactly one background subagent. It will read `probe-child-notes.txt` and report its first line in one line. I'll relay the result when the completion notification arrives.",
  tokenCount: 39136,
  usage: {
    source: 'provider',
    modelRequestCount: 2,
    inputTokens: 38474,
    outputTokens: 662,
    totalTokens: 39136,
    cacheReadTokens: 256,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    webFetchRequests: 0,
    webSearchRequests: 0
  },
  toolCallCount: 1,
  historyRoundCount: 2,
  duration: 15400,
  resultType: 'success',
  cacheStats: { totalMessages: 14, cachedMessages: 13, lastCacheHit: true, cacheReadTokens: 256 }
}

// frames/10-parent-stream.jsonl line 787 (seq 50): the background child turn.started of record
// (inputSource background_task, backgroundSource subagent), verbatim.
const CHILD_INPUT =
  '<task-notification>\n<task-id>agent_a8e4d068-0820-472c-9b7b-805d4f0de99e</task-id>\n<tool-use-id>call_9cd9d5bc03d74e65aff426b4</tool-use-id>\n<output-file>/home/nil/DiskD/W/Djarvur/orca-zcode/.planning/phases/04-attribution-and-turn-settlement/probe-data/parent-stream-run/home/.zcode/cli/agents/sess_e4051107-1bc6-4f64-81e0-6683ec24598c/agent_a8e4d068-0820-472c-9b7b-805d4f0de99e/output.txt</output-file>\n<status>completed</status>\n<summary>Agent "Read probe file first line" finished</summary>\n<note>A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.</note>\n<result>probe-child-notes line one: the child reads this file and reports it.</result>\n<usage><subagent_tokens>29569</subagent_tokens><tool_uses>1</tool_uses><duration_ms>6344</duration_ms></usage>\n</task-notification>'
const CHILD_TURN_STARTED = {
  executionStartedAt: 1796509938302.1465,
  turnNumber: 1,
  input: CHILD_INPUT,
  messageId: CHILD_MESSAGE_ID,
  inputId: CHILD_KEY,
  foregroundExecutionId: 'runtime_command_3',
  queryId: CHILD_KEY,
  inputSource: 'background_task',
  inputVisibility: 'model-only',
  originMeta: {
    backgroundSource: 'subagent',
    title: 'Read probe file first line',
    workId: 'agent_a8e4d068-0820-472c-9b7b-805d4f0de99e',
    subagentResult: { status: 'completed' }
  },
  backgroundSource: 'subagent'
}

// frames/10-parent-stream.jsonl line 860 (seq 60): the background turn.completed of record —
// the one terminal spelling that names its started turn's input id, verbatim.
const CHILD_TURN_COMPLETED = {
  response:
    'Subagent finished — first line of `probe-child-notes.txt`: `probe-child-notes line one: the child reads this file and reports it.`',
  tokenCount: 22576,
  usage: {
    source: 'provider',
    modelRequestCount: 1,
    inputTokens: 22527,
    outputTokens: 49,
    totalTokens: 22576,
    cacheReadTokens: 1600,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    webFetchRequests: 0,
    webSearchRequests: 0
  },
  toolCallCount: 0,
  historyRoundCount: 1,
  duration: 3489,
  resultType: 'success',
  backgroundSubagentResultConsumed: true,
  cacheStats: { totalMessages: 16, cachedMessages: 15, lastCacheHit: true, cacheReadTokens: 1600 },
  inputId: CHILD_KEY
}

// frames/10-parent-stream.jsonl line 950 (seq 61): the second foreground turn.started of record.
const TURN_B_INPUT =
  'zcode probe turn: use your subagent tool (the agent tool that runs a child agent) to spawn exactly ONE subagent in the background. That child must do exactly two small things: read the file probe-child-notes.txt in the workspace root, and then use ITS OWN subagent tool to spawn exactly ONE sub-subagent of its own that reads the same file and reports one line back to it. Wait for your child to finish, then report one line. Do nothing else in this parent turn.'
const TURN_B_STARTED = {
  executionStartedAt: 1796510041307.0657,
  turnNumber: 2,
  input: TURN_B_INPUT,
  messageId: TURN_B_MESSAGE_ID,
  foregroundExecutionId: 'runtime_command_4',
  queryId: TURN_B_KEY
}

// frames/10-parent-stream.jsonl line 1559 (seq 108): the second foreground turn.completed (bare).
const TURN_B_COMPLETED = {
  response:
    "Spawned the one background child agent; it will read `probe-child-notes.txt` and spawn exactly one sub-subagent of its own to read the same file. I'll report one line when it finishes.",
  tokenCount: 47151,
  usage: {
    source: 'provider',
    modelRequestCount: 2,
    inputTokens: 46388,
    outputTokens: 763,
    totalTokens: 47151,
    cacheReadTokens: 45120,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    webFetchRequests: 0,
    webSearchRequests: 0
  },
  toolCallCount: 1,
  historyRoundCount: 2,
  duration: 12563,
  resultType: 'success',
  cacheStats: { totalMessages: 20, cachedMessages: 19, lastCacheHit: true, cacheReadTokens: 22656 }
}

// 90-cancel-then-send.jsonl reply 6 (t=12794): the turn.failed shape of record (bare), with the
// error's stack field trimmed (the failure words read error.message only).
const TURN_FAILED = {
  error: {
    type: 'unknown_error',
    attribution: {
      source: 'provider',
      reason: 'unknown',
      errorPhase: 'stream',
      exceptionKind: 'generic',
      providerId: 'account:zai-individual-coding-plan',
      modelId: 'GLM-5.3-Flash',
      providerKind: 'anthropic',
      transport: 'sse',
      retryable: false,
      highspeedCardId: null
    },
    code: 'model_request_failed',
    message: 'Model request failed.',
    detail:
      'Turn execution failed\nprovider=account:zai-individual-coding-plan model=GLM-5.3-Flash request=59295bde-42bd-4544-8ecd-b9d77355829c reason=unknown retryable=false\nClient signing requires an API Key or Project Access Token.',
    underlyingErrorMessage: 'Client signing requires an API Key or Project Access Token.'
  },
  turnPhase: 'processing_input'
}

type Frame = { type: string; payload: unknown; at: number }

const translator = (): ZcodeTimelineTranslator =>
  new ZcodeTimelineTranslator({ providerSessionId: SESSION_ID })
const drive = (subject: ZcodeTimelineTranslator, frame: Frame) =>
  subject.sessionEvent(frame.type, frame.payload, frame.at)
const started = (payload: unknown, at: number): Frame => ({ type: 'turn.started', payload, at })
const completed = (payload: unknown, at: number): Frame => ({ type: 'turn.completed', payload, at })

// The usage row the recorded usage objects map to (zcode inputTokens is cache-inclusive).
const usageRow = (at: number, input: number, cacheRead: number, output: number) => ({
  type: 'context.usage',
  usage: {
    used: {
      kind: 'estimate',
      usage: {
        inputTokens: input,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: cacheRead,
        outputTokens: output
      },
      capturedAt: at
    }
  },
  join: { thread: SESSION_ID }
})

describe('ZcodeTimelineTranslator turn ending', () => {
  it('ends the parent turn once on its own completed; a duplicate emits no second ending', () => {
    const subject = translator()
    subject.beginSend('client-1', PARENT_INPUT)
    expect(drive(subject, started(PARENT_TURN_STARTED, AT))).toEqual([
      { type: 'turn.open', turn: PARENT_KEY, at: AT },
      {
        type: 'input.accepted',
        clientMessageId: 'client-1',
        requestedAt: AT,
        providerMessageId: PARENT_MESSAGE_ID,
        join: { thread: SESSION_ID, turn: PARENT_KEY }
      },
      {
        type: 'item.open',
        item: PARENT_MESSAGE_ID,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: PARENT_INPUT }] },
        join: { thread: SESSION_ID, turn: PARENT_KEY }
      }
    ])
    expect(drive(subject, completed(PARENT_TURN_COMPLETED, AT + 1))).toEqual([
      {
        type: 'turn.end',
        turn: PARENT_KEY,
        at: AT + 1,
        state: 'completed',
        outcome: 'success'
      },
      usageRow(AT + 1, 38218, 256, 662)
    ])
    expect(drive(subject, completed(PARENT_TURN_COMPLETED, AT + 2))).toEqual([
      usageRow(AT + 2, 38218, 256, 662)
    ])
  })

  it('keeps the parent turn open when an interleaved background child terminal settles itself', () => {
    const subject = translator()
    subject.beginSend('client-1', PARENT_INPUT)
    drive(subject, started(PARENT_TURN_STARTED, AT))
    // The child's background turn starts INSIDE the parent's open turn: it takes no slot.
    expect(drive(subject, started(CHILD_TURN_STARTED, AT + 1))).toEqual([])
    // Its terminal settles only its own registration — no ending, usage aside.
    expect(drive(subject, completed(CHILD_TURN_COMPLETED, AT + 2))).toEqual([
      usageRow(AT + 2, 20927, 1600, 49)
    ])
    // The parent's own completed still ends it, exactly once.
    expect(drive(subject, completed(PARENT_TURN_COMPLETED, AT + 3))).toEqual([
      { type: 'turn.end', turn: PARENT_KEY, at: AT + 3, state: 'completed', outcome: 'success' },
      usageRow(AT + 3, 38218, 256, 662)
    ])
  })

  it('refuses a terminal whose resolved key names an already-ended turn', () => {
    const subject = translator()
    drive(subject, started(PARENT_TURN_STARTED, AT))
    drive(subject, completed(PARENT_TURN_COMPLETED, AT + 1))
    // The ended background child takes the idle slot and ends on its own terminal.
    expect(drive(subject, started(CHILD_TURN_STARTED, AT + 2))).toEqual([
      { type: 'turn.open', turn: CHILD_KEY, at: AT + 2 }
    ])
    expect(drive(subject, completed(CHILD_TURN_COMPLETED, AT + 3))).toEqual([
      { type: 'turn.end', turn: CHILD_KEY, at: AT + 3, state: 'completed', outcome: 'success' },
      usageRow(AT + 3, 20927, 1600, 49)
    ])
    // Turn B of record opens; the child terminal REPLAYS (same payload of record again).
    drive(subject, started(TURN_B_STARTED, AT + 4))
    expect(drive(subject, completed(CHILD_TURN_COMPLETED, AT + 5))).toEqual([
      usageRow(AT + 5, 20927, 1600, 49)
    ])
    // B's own completed still ends it, exactly once.
    expect(drive(subject, completed(TURN_B_COMPLETED, AT + 6))).toEqual([
      { type: 'turn.end', turn: TURN_B_KEY, at: AT + 6, state: 'completed', outcome: 'success' },
      usageRow(AT + 6, 1268, 45120, 763)
    ])
  })

  it('emits exactly one ending when a failed follows the completed of the same turn', () => {
    const subject = translator()
    drive(subject, started(PARENT_TURN_STARTED, AT))
    drive(subject, completed(PARENT_TURN_COMPLETED, AT + 1))
    expect(drive(subject, { type: 'turn.failed', payload: TURN_FAILED, at: AT + 2 })).toEqual([])
  })

  it('still ends the open turn on an unattributed bare terminal (the preserved fallback)', () => {
    const subject = translator()
    expect(drive(subject, started(PARENT_TURN_STARTED, AT))).toEqual([
      { type: 'turn.open', turn: PARENT_KEY, at: AT },
      {
        type: 'item.open',
        item: PARENT_MESSAGE_ID,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: PARENT_INPUT }] },
        join: { thread: SESSION_ID, turn: PARENT_KEY }
      }
    ])
    expect(drive(subject, completed(PARENT_TURN_COMPLETED, AT + 1))).toEqual([
      { type: 'turn.end', turn: PARENT_KEY, at: AT + 1, state: 'completed', outcome: 'success' },
      usageRow(AT + 1, 38218, 256, 662)
    ])
    expect(subject.currentTurnKey).toBeNull()
  })

  it('rides the completed terminal usage with the one ending, cache-exclusive as recorded', () => {
    const subject = translator()
    drive(subject, started(PARENT_TURN_STARTED, AT))
    const events = drive(subject, completed(PARENT_TURN_COMPLETED, AT + 1))
    expect(events.filter((event) => event.type === 'turn.end')).toHaveLength(1)
    expect(events.at(-1)).toEqual(usageRow(AT + 1, 38218, 256, 662))
  })
})
