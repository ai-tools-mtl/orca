import { describe, expect, it } from 'vitest'
import { foldZcodeSubagentRoster } from './zcode-subagent-roster-fold'
import type {
  ZcodeSubagentEndedRow,
  ZcodeSubagentRosterReply,
  ZcodeSubagentRunningRow
} from './zcode-subagent-roster'

// The phase's one committed test (D-04): this fold is a codec, so its fixtures hand-copy 03-02's
// frames of record (.planning/phases/03-subagent-roster-rows/frames/) and every expectation is a
// hardcoded frame-derived value — never derived from the code under test. The fold maps an
// enumerated field allowlist only; nothing else from a row may reach evidence.

const OBSERVED_AT = 1796492400000

// frames/20-subagent-rows.jsonl reply id 12 (t=23682): the live row of record, verbatim.
const LIVE_EXPLORE_ROW: ZcodeSubagentRunningRow = {
  childSessionId: 'sess_subagent_agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b',
  agentId: 'agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b',
  toolCallId: 'call_59ed273a961d456f98950f64',
  subagentType: 'Explore',
  title: 'Read probe file first line',
  startedAt: 1796492269922,
  status: 'running'
}

const LIVE_EXPLORE_REPLY: ZcodeSubagentRosterReply = {
  revision: 2,
  childSessionIds: ['sess_subagent_agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b'],
  running: [LIVE_EXPLORE_ROW],
  ended: { total: 0, items: [] }
}

// frames/20-subagent-rows.jsonl reply id 14 (t=28793): the ended success row of record, verbatim.
const ENDED_SUCCESS_ROW: ZcodeSubagentEndedRow = {
  childSessionId: 'sess_subagent_agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b',
  agentId: 'agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b',
  toolCallId: 'call_59ed273a961d456f98950f64',
  subagentType: 'Explore',
  title: 'Read probe file first line',
  startedAt: 1796492269922,
  status: 'success',
  summary: 'First line: probe-child-notes line one: the child reads this file and reports it.',
  endedAt: 1796492276748
}

// frames/30-resume-replay.jsonl reply id 3 (t=51763): the sweep-shape lost row of record, verbatim.
const ENDED_LOST_ROW: ZcodeSubagentEndedRow = {
  childSessionId: 'sess_subagent_agent_1d82cb1b-d3fb-4290-88c3-d81511a4e9aa',
  agentId: 'agent_1d82cb1b-d3fb-4290-88c3-d81511a4e9aa',
  toolCallId: 'call_9d98a0f574cb4464a954ad40',
  subagentType: 'general-purpose',
  title: 'Read probe file first line',
  startedAt: 1796492710181,
  status: 'lost',
  endedAt: 1796492711323
}

// The live-status family (running/waiting/blocked) and the failed/cancelled terminals are the
// wire's recorded vocabulary (PROBES 20; the 03-01 types); rows model the frame row shape.
const WAITING_ROW: ZcodeSubagentRunningRow = { ...LIVE_EXPLORE_ROW, status: 'waiting' }
const BLOCKED_ROW: ZcodeSubagentRunningRow = {
  childSessionId: 'sess_subagent_agent_106b2e0d-2e97-4e8c-aac1-33c75b9ccc54',
  agentId: 'agent_106b2e0d-2e97-4e8c-aac1-33c75b9ccc54',
  toolCallId: 'call_d8cb7e9e116f42e78091bc78',
  subagentType: 'general-purpose',
  title: 'Read probe file first line',
  startedAt: 1796492710181,
  status: 'blocked'
}
const WAITING_AND_BLOCKED_REPLY: ZcodeSubagentRosterReply = {
  running: [WAITING_ROW, BLOCKED_ROW],
  ended: { total: 0, items: [] }
}

describe('foldZcodeSubagentRoster', () => {
  it('folds the live row of record to one live edge carrying its type and title', () => {
    expect(foldZcodeSubagentRoster(LIVE_EXPLORE_REPLY, OBSERVED_AT)).toEqual([
      {
        type: 'live',
        observedAt: OBSERVED_AT,
        child: {
          handle: {
            idKind: 'thread_id',
            id: 'sess_subagent_agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b',
            runId: 'call_59ed273a961d456f98950f64'
          },
          kind: 'agent',
          residency: 'background',
          state: 'working',
          name: 'Read probe file first line',
          agentType: 'Explore',
          stoppable: false
        }
      }
    ])
  })

  it('passes waiting and blocked through as the same-named evidence states', () => {
    const evidence = foldZcodeSubagentRoster(WAITING_AND_BLOCKED_REPLY, OBSERVED_AT)
    expect(evidence).toHaveLength(2)
    expect(evidence[0]).toMatchObject({
      type: 'live',
      child: {
        handle: { id: 'sess_subagent_agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b' },
        state: 'waiting'
      }
    })
    expect(evidence[1]).toMatchObject({
      type: 'live',
      child: {
        handle: { id: 'sess_subagent_agent_106b2e0d-2e97-4e8c-aac1-33c75b9ccc54' },
        state: 'blocked'
      }
    })
  })

  it('maps ended terminals verbatim, lost to unknown, and emits running rows first', () => {
    const evidence = foldZcodeSubagentRoster(
      {
        running: LIVE_EXPLORE_REPLY.running,
        ended: {
          total: 4,
          items: [
            ENDED_SUCCESS_ROW,
            ENDED_LOST_ROW,
            {
              childSessionId: 'sess_subagent_agent_106b2e0d-2e97-4e8c-aac1-33c75b9ccc54',
              agentId: 'agent_106b2e0d-2e97-4e8c-aac1-33c75b9ccc54',
              toolCallId: 'call_d8cb7e9e116f42e78091bc78',
              subagentType: 'general-purpose',
              title: 'Read probe file first line',
              startedAt: 1796492710181,
              status: 'failed',
              endedAt: 1796492711323
            },
            {
              childSessionId: 'sess_subagent_agent_9f8a1c2b-0000-4e8c-aac1-33c75b9ccc99',
              agentId: 'agent_9f8a1c2b-0000-4e8c-aac1-33c75b9ccc99',
              toolCallId: 'call_aa11bb22cc33dd44ee55ff66',
              subagentType: 'general-purpose',
              title: 'Read probe file first line',
              startedAt: 1796492710181,
              status: 'cancelled',
              endedAt: 1796492711323
            }
          ]
        }
      },
      OBSERVED_AT
    )
    expect(evidence[0]).toMatchObject({
      type: 'live',
      child: { handle: { id: 'sess_subagent_agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b' } }
    })
    // Each ended row lands as its own idle observation (the record-creating live evidence the
    // host's admission heals against) followed by its terminal edge.
    expect(evidence.slice(1)).toEqual([
      {
        type: 'live',
        observedAt: OBSERVED_AT,
        child: {
          handle: {
            idKind: 'thread_id',
            id: 'sess_subagent_agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b',
            runId: 'call_59ed273a961d456f98950f64'
          },
          kind: 'agent',
          residency: 'background',
          state: 'idle',
          name: 'Read probe file first line',
          description:
            'First line: probe-child-notes line one: the child reads this file and reports it.',
          agentType: 'Explore',
          stoppable: false
        }
      },
      {
        type: 'ended',
        observedAt: OBSERVED_AT,
        handle: {
          idKind: 'thread_id',
          id: 'sess_subagent_agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b',
          runId: 'call_59ed273a961d456f98950f64'
        },
        outcome: 'succeeded',
        lastMessage:
          'First line: probe-child-notes line one: the child reads this file and reports it.'
      },
      {
        type: 'live',
        observedAt: OBSERVED_AT,
        child: {
          handle: {
            idKind: 'thread_id',
            id: 'sess_subagent_agent_1d82cb1b-d3fb-4290-88c3-d81511a4e9aa',
            runId: 'call_9d98a0f574cb4464a954ad40'
          },
          kind: 'agent',
          residency: 'background',
          state: 'idle',
          name: 'Read probe file first line',
          agentType: 'general-purpose',
          stoppable: false
        }
      },
      {
        type: 'ended',
        observedAt: OBSERVED_AT,
        handle: {
          idKind: 'thread_id',
          id: 'sess_subagent_agent_1d82cb1b-d3fb-4290-88c3-d81511a4e9aa',
          runId: 'call_9d98a0f574cb4464a954ad40'
        },
        outcome: 'unknown'
      },
      {
        type: 'live',
        observedAt: OBSERVED_AT,
        child: {
          handle: {
            idKind: 'thread_id',
            id: 'sess_subagent_agent_106b2e0d-2e97-4e8c-aac1-33c75b9ccc54',
            runId: 'call_d8cb7e9e116f42e78091bc78'
          },
          kind: 'agent',
          residency: 'background',
          state: 'idle',
          name: 'Read probe file first line',
          agentType: 'general-purpose',
          stoppable: false
        }
      },
      {
        type: 'ended',
        observedAt: OBSERVED_AT,
        handle: {
          idKind: 'thread_id',
          id: 'sess_subagent_agent_106b2e0d-2e97-4e8c-aac1-33c75b9ccc54',
          runId: 'call_d8cb7e9e116f42e78091bc78'
        },
        outcome: 'failed'
      },
      {
        type: 'live',
        observedAt: OBSERVED_AT,
        child: {
          handle: {
            idKind: 'thread_id',
            id: 'sess_subagent_agent_9f8a1c2b-0000-4e8c-aac1-33c75b9ccc99',
            runId: 'call_aa11bb22cc33dd44ee55ff66'
          },
          kind: 'agent',
          residency: 'background',
          state: 'idle',
          name: 'Read probe file first line',
          agentType: 'general-purpose',
          stoppable: false
        }
      },
      {
        type: 'ended',
        observedAt: OBSERVED_AT,
        handle: {
          idKind: 'thread_id',
          id: 'sess_subagent_agent_9f8a1c2b-0000-4e8c-aac1-33c75b9ccc99',
          runId: 'call_aa11bb22cc33dd44ee55ff66'
        },
        outcome: 'cancelled'
      }
    ])
  })

  it('folds an empty roster to an empty array', () => {
    expect(
      foldZcodeSubagentRoster({ running: [], ended: { total: 0, items: [] } }, OBSERVED_AT)
    ).toEqual([])
    expect(foldZcodeSubagentRoster({}, OBSERVED_AT)).toEqual([])
  })

  it('tolerates absent title, summary and id fields without throwing', () => {
    const evidence = foldZcodeSubagentRoster(
      {
        running: [
          {
            childSessionId: 'sess_subagent_agent_1d82cb1b-d3fb-4290-88c3-d81511a4e9aa',
            status: 'running',
            startedAt: 1796492710181
          }
        ],
        ended: { total: 0, items: [] }
      },
      OBSERVED_AT
    )
    expect(evidence).toEqual([
      {
        type: 'live',
        observedAt: OBSERVED_AT,
        child: {
          handle: {
            idKind: 'thread_id',
            id: 'sess_subagent_agent_1d82cb1b-d3fb-4290-88c3-d81511a4e9aa'
          },
          kind: 'agent',
          residency: 'background',
          state: 'working',
          stoppable: false
        }
      }
    ])
  })

  it('keeps look-alike rows separate, keyed by their distinct child session ids', () => {
    const evidence = foldZcodeSubagentRoster(
      {
        running: [
          WAITING_ROW,
          {
            ...WAITING_ROW,
            childSessionId: 'sess_subagent_agent_22222222-2222-4c05-9bb4-a12aade1d50b'
          }
        ],
        ended: { total: 0, items: [] }
      },
      OBSERVED_AT
    )
    expect(evidence).toHaveLength(2)
    expect(evidence[0]).toMatchObject({
      type: 'live',
      child: { handle: { id: 'sess_subagent_agent_07e37ed1-be56-4c05-9bb4-a12aade1d50b' } }
    })
    expect(evidence[1]).toMatchObject({
      type: 'live',
      child: { handle: { id: 'sess_subagent_agent_22222222-2222-4c05-9bb4-a12aade1d50b' } }
    })
  })
})
