import { describe, expect, it } from 'vitest'
import { ZcodeSubagentLinkage, type ZcodeSpawnChainOwnerOf } from './zcode-subagent-linkage'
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

  it('folds a reply whose ended items span two pages to the full set — order preserved, none dropped at the boundary', () => {
    // frames/40-subagents-volume.jsonl (the SC4 volume run of record, 2026-12-05): page 1 answered
    // 20 of 24 ended rows with the endedCursor continuation and page 2 answered the remaining 4;
    // both pages hand-copied verbatim below. The reply is the exact merged shape readRoster
    // produces after its page loop (items: page 1 ++ page 2, nextCursor from page 2 — absent).
    const VOLUME_TWO_PAGE_REPLY: ZcodeSubagentRosterReply = {
      running: [],
      ended: {
        total: 24,
        items: [
          {
            childSessionId: 'sess_subagent_agent_eac27062-c9fe-41d5-afd7-c4982d409107',
            agentId: 'agent_eac27062-c9fe-41d5-afd7-c4982d409107',
            toolCallId: 'call_0d1052d6b8874dbb88ef61c2',
            subagentType: 'Explore',
            title: 'Probe child 20 read notes',
            startedAt: 1796504026535,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796504062545
          },
          {
            childSessionId: 'sess_subagent_agent_0b2e74cf-7546-4dda-b02c-450d9f9b2201',
            agentId: 'agent_0b2e74cf-7546-4dda-b02c-450d9f9b2201',
            toolCallId: 'call_9ef3ffac66124b558eecc241',
            subagentType: 'Explore',
            title: 'Probe child 19 read notes',
            startedAt: 1796504026534,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796504054284
          },
          {
            childSessionId: 'sess_subagent_agent_30eec865-a4b4-4e90-b9bf-14bf70190eca',
            agentId: 'agent_30eec865-a4b4-4e90-b9bf-14bf70190eca',
            toolCallId: 'call_239059e1574a4be7bd7945cf',
            subagentType: 'Explore',
            title: 'Probe child 15 read notes',
            startedAt: 1796504026532,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796504054258
          },
          {
            childSessionId: 'sess_subagent_agent_cd29d604-e5c6-4038-a509-d3d60e7639c7',
            agentId: 'agent_cd29d604-e5c6-4038-a509-d3d60e7639c7',
            toolCallId: 'call_4e970b1b5e6442c29a06a2fd',
            subagentType: 'Explore',
            title: 'Probe child 17 read notes',
            startedAt: 1796504026533,
            status: 'success',
            summary:
              'First line: "probe-child-notes line one: the child reads this file and reports it."',
            endedAt: 1796504054233
          },
          {
            childSessionId: 'sess_subagent_agent_e2acfe5b-a64d-4679-a20f-b3e4670e5d5c',
            agentId: 'agent_e2acfe5b-a64d-4679-a20f-b3e4670e5d5c',
            toolCallId: 'call_1489a4d08f1a47cabf1f0216',
            subagentType: 'Explore',
            title: 'Probe child 14 read notes',
            startedAt: 1796504026532,
            status: 'success',
            summary:
              'The first line of the file is: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796504051569
          },
          {
            childSessionId: 'sess_subagent_agent_5ec39555-9300-4ca3-b06a-379177272c3d',
            agentId: 'agent_5ec39555-9300-4ca3-b06a-379177272c3d',
            toolCallId: 'call_34bd916ee2f347d9a71899f1',
            subagentType: 'Explore',
            title: 'Probe child 13 read notes',
            startedAt: 1796504026531,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796504051536
          },
          {
            childSessionId: 'sess_subagent_agent_f50a9542-7756-42de-990c-304591063276',
            agentId: 'agent_f50a9542-7756-42de-990c-304591063276',
            toolCallId: 'call_a60a3e760ca74aedabf8ce06',
            subagentType: 'Explore',
            title: 'Probe child 22 read notes',
            startedAt: 1796504026536,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796504051505
          },
          {
            childSessionId: 'sess_subagent_agent_1a3d696c-6e58-46e3-8490-42ba4fedd009',
            agentId: 'agent_1a3d696c-6e58-46e3-8490-42ba4fedd009',
            toolCallId: 'call_a3f2d662e61a43058ce9ef0f',
            subagentType: 'Explore',
            title: 'Probe child 18 read notes',
            startedAt: 1796504026534,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796504051474
          },
          {
            childSessionId: 'sess_subagent_agent_f0dba85f-c013-409f-a234-a28ba0dfc765',
            agentId: 'agent_f0dba85f-c013-409f-a234-a28ba0dfc765',
            toolCallId: 'call_85d192a83e094b7d80109e68',
            subagentType: 'Explore',
            title: 'Probe child 16 read notes',
            startedAt: 1796504026533,
            status: 'success',
            summary: 'probe-child-notes line one: the child reads this file and reports it.',
            endedAt: 1796504051059
          },
          {
            childSessionId: 'sess_subagent_agent_dd98d5dd-d94a-4ccf-9a96-087a23676cb1',
            agentId: 'agent_dd98d5dd-d94a-4ccf-9a96-087a23676cb1',
            toolCallId: 'call_951ddd3e2f7148aa80b4c1dc',
            subagentType: 'Explore',
            title: 'Probe child 21 read notes',
            startedAt: 1796504026536,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796504047704
          },
          {
            childSessionId: 'sess_subagent_agent_5944099d-1306-43c5-a7e5-93ed93d66e42',
            agentId: 'agent_5944099d-1306-43c5-a7e5-93ed93d66e42',
            toolCallId: 'call_058fbcc791d742abb3e41cfd',
            subagentType: 'Explore',
            title: 'Probe child 24 read notes',
            startedAt: 1796504034045,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796504046762
          },
          {
            childSessionId: 'sess_subagent_agent_4d7e80d4-4373-421e-94c3-2bb963878583',
            agentId: 'agent_4d7e80d4-4373-421e-94c3-2bb963878583',
            toolCallId: 'call_50f0d84571694e3991f44a53',
            subagentType: 'Explore',
            title: 'Probe child 23 read notes',
            startedAt: 1796504034044,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796504046438
          },
          {
            childSessionId: 'sess_subagent_agent_1957a228-b064-49e3-a232-919c47102bec',
            agentId: 'agent_1957a228-b064-49e3-a232-919c47102bec',
            toolCallId: 'call_88509a5e2c4b486d960e5feb',
            subagentType: 'Explore',
            title: 'Probe child 9 read notes',
            startedAt: 1796503551129,
            status: 'success',
            summary:
              'First line: "probe-child-notes line one: the child reads this file and reports it."',
            endedAt: 1796503582318
          },
          {
            childSessionId: 'sess_subagent_agent_f3ea60ec-2c68-4bd2-ba77-c6cadf2ac32a',
            agentId: 'agent_f3ea60ec-2c68-4bd2-ba77-c6cadf2ac32a',
            toolCallId: 'call_42279348d8874025bbd9dea3',
            subagentType: 'Explore',
            title: 'Probe child 11 read notes',
            startedAt: 1796503557964,
            status: 'success',
            summary:
              'First line: probe-child-notes line one: the child reads this file and reports it.',
            endedAt: 1796503582285
          },
          {
            childSessionId: 'sess_subagent_agent_b46bdde5-45fe-42cf-99a4-939abb599cd4',
            agentId: 'agent_b46bdde5-45fe-42cf-99a4-939abb599cd4',
            toolCallId: 'call_bfe07306d53d4dd9bbccec50',
            subagentType: 'Explore',
            title: 'Probe child 12 read notes',
            startedAt: 1796503557965,
            status: 'success',
            summary: 'probe-child-notes line one: the child reads this file and reports it.',
            endedAt: 1796503581333
          },
          {
            childSessionId: 'sess_subagent_agent_8d2fe54a-c4de-4e58-92de-7fcc66852270',
            agentId: 'agent_8d2fe54a-c4de-4e58-92de-7fcc66852270',
            toolCallId: 'call_523f0f87531340ecbc1d1019',
            subagentType: 'Explore',
            title: 'Probe child 8 read notes',
            startedAt: 1796503551128,
            status: 'success',
            summary:
              'The first line is: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796503580598
          },
          {
            childSessionId: 'sess_subagent_agent_94833509-513d-4c01-8eff-2536fe4fa485',
            agentId: 'agent_94833509-513d-4c01-8eff-2536fe4fa485',
            toolCallId: 'call_b2f80995ee2445cbb1a0ce26',
            subagentType: 'Explore',
            title: 'Probe child 7 read notes',
            startedAt: 1796503551127,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796503579808
          },
          {
            childSessionId: 'sess_subagent_agent_f4cf43ea-50ee-478d-a905-e7bb2c720fd0',
            agentId: 'agent_f4cf43ea-50ee-478d-a905-e7bb2c720fd0',
            toolCallId: 'call_71718012c32f4477ae9ba062',
            subagentType: 'Explore',
            title: 'Probe child 6 read notes',
            startedAt: 1796503551126,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796503578808
          },
          {
            childSessionId: 'sess_subagent_agent_dec652a3-64f7-4e74-8ac2-87c309745b4b',
            agentId: 'agent_dec652a3-64f7-4e74-8ac2-87c309745b4b',
            toolCallId: 'call_837fcd506c524212b9aeb4d1',
            subagentType: 'Explore',
            title: 'Probe child 10 read notes',
            startedAt: 1796503551129,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796503577772
          },
          {
            childSessionId: 'sess_subagent_agent_b8138d26-1412-4bcc-86f7-c1dee652f315',
            agentId: 'agent_b8138d26-1412-4bcc-86f7-c1dee652f315',
            toolCallId: 'call_dcb4c376ca6a4e2ea9a4ced0',
            subagentType: 'Explore',
            title: 'Probe child 4 read notes',
            startedAt: 1796503551124,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796503573914
          },
          {
            childSessionId: 'sess_subagent_agent_6fd1519b-a5a7-45ed-9cd0-29811578a7e7',
            agentId: 'agent_6fd1519b-a5a7-45ed-9cd0-29811578a7e7',
            toolCallId: 'call_04d3e5f284004db1b3de2d57',
            subagentType: 'Explore',
            title: 'Probe child 3 read notes',
            startedAt: 1796503551123,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796503572165
          },
          {
            childSessionId: 'sess_subagent_agent_65a4be6e-fb2b-4f8b-8dea-4880364cf742',
            agentId: 'agent_65a4be6e-fb2b-4f8b-8dea-4880364cf742',
            toolCallId: 'call_8470271321864905bb05836c',
            subagentType: 'Explore',
            title: 'Probe child 2 read notes',
            startedAt: 1796503551122,
            status: 'success',
            summary:
              'First line: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796503572137
          },
          {
            childSessionId: 'sess_subagent_agent_62a1174a-ad18-4b06-9011-f42e60e53be0',
            agentId: 'agent_62a1174a-ad18-4b06-9011-f42e60e53be0',
            toolCallId: 'call_b0066c6b05824070a5c632b0',
            subagentType: 'Explore',
            title: 'Probe child 5 read notes',
            startedAt: 1796503551125,
            status: 'success',
            summary:
              'Line 1: `probe-child-notes line one: the child reads this file and reports it.`',
            endedAt: 1796503572106
          },
          {
            childSessionId: 'sess_subagent_agent_2d108d7f-8511-431b-bfd1-ce80bb3d29f2',
            agentId: 'agent_2d108d7f-8511-431b-bfd1-ce80bb3d29f2',
            toolCallId: 'call_f7b28b9463dd4eed81533d60',
            subagentType: 'Explore',
            title: 'Probe child 1 read notes',
            startedAt: 1796503551119,
            status: 'success',
            summary: 'probe-child-notes line one: the child reads this file and reports it.',
            endedAt: 1796503571810
          }
        ]
      }
    }
    const evidence = foldZcodeSubagentRoster(VOLUME_TWO_PAGE_REPLY, OBSERVED_AT)
    // Every item mapped: each ended row lands as its own idle observation plus its terminal edge.
    expect(evidence).toHaveLength(48)
    const endedEdges = evidence.filter((edge) => edge.type === 'ended')
    const idleEdges = evidence.filter((edge) => edge.type === 'live')
    expect(endedEdges).toHaveLength(24)
    expect(idleEdges).toHaveLength(24)
    // Order preserved: page 1's rows first (page order), then page 2's — none dropped at the boundary.
    const endedIds = endedEdges.map((edge) => ({ type: edge.type, id: edge.handle.id }))
    expect(endedIds.map((edge) => edge.id)).toEqual([
      'sess_subagent_agent_eac27062-c9fe-41d5-afd7-c4982d409107',
      'sess_subagent_agent_0b2e74cf-7546-4dda-b02c-450d9f9b2201',
      'sess_subagent_agent_30eec865-a4b4-4e90-b9bf-14bf70190eca',
      'sess_subagent_agent_cd29d604-e5c6-4038-a509-d3d60e7639c7',
      'sess_subagent_agent_e2acfe5b-a64d-4679-a20f-b3e4670e5d5c',
      'sess_subagent_agent_5ec39555-9300-4ca3-b06a-379177272c3d',
      'sess_subagent_agent_f50a9542-7756-42de-990c-304591063276',
      'sess_subagent_agent_1a3d696c-6e58-46e3-8490-42ba4fedd009',
      'sess_subagent_agent_f0dba85f-c013-409f-a234-a28ba0dfc765',
      'sess_subagent_agent_dd98d5dd-d94a-4ccf-9a96-087a23676cb1',
      'sess_subagent_agent_5944099d-1306-43c5-a7e5-93ed93d66e42',
      'sess_subagent_agent_4d7e80d4-4373-421e-94c3-2bb963878583',
      'sess_subagent_agent_1957a228-b064-49e3-a232-919c47102bec',
      'sess_subagent_agent_f3ea60ec-2c68-4bd2-ba77-c6cadf2ac32a',
      'sess_subagent_agent_b46bdde5-45fe-42cf-99a4-939abb599cd4',
      'sess_subagent_agent_8d2fe54a-c4de-4e58-92de-7fcc66852270',
      'sess_subagent_agent_94833509-513d-4c01-8eff-2536fe4fa485',
      'sess_subagent_agent_f4cf43ea-50ee-478d-a905-e7bb2c720fd0',
      'sess_subagent_agent_dec652a3-64f7-4e74-8ac2-87c309745b4b',
      'sess_subagent_agent_b8138d26-1412-4bcc-86f7-c1dee652f315',
      'sess_subagent_agent_6fd1519b-a5a7-45ed-9cd0-29811578a7e7',
      'sess_subagent_agent_65a4be6e-fb2b-4f8b-8dea-4880364cf742',
      'sess_subagent_agent_62a1174a-ad18-4b06-9011-f42e60e53be0',
      'sess_subagent_agent_2d108d7f-8511-431b-bfd1-ce80bb3d29f2'
    ])
    expect(new Set(endedIds.map((edge) => edge.id)).size).toBe(24)
    // The page-boundary rows fold like any other: each idle edge carries the row's facts, each
    // terminal edge maps its summary and the success outcome.
    expect(idleEdges[19]).toMatchObject({
      child: {
        handle: {
          id: 'sess_subagent_agent_b8138d26-1412-4bcc-86f7-c1dee652f315',
          runId: 'call_dcb4c376ca6a4e2ea9a4ced0'
        },
        state: 'idle',
        name: 'Probe child 4 read notes'
      }
    })
    expect(idleEdges[20]).toMatchObject({
      child: {
        handle: {
          id: 'sess_subagent_agent_6fd1519b-a5a7-45ed-9cd0-29811578a7e7',
          runId: 'call_04d3e5f284004db1b3de2d57'
        },
        state: 'idle',
        name: 'Probe child 3 read notes'
      }
    })
    expect(endedEdges[19]).toMatchObject({
      handle: { id: 'sess_subagent_agent_b8138d26-1412-4bcc-86f7-c1dee652f315' },
      outcome: 'succeeded',
      lastMessage:
        'First line: `probe-child-notes line one: the child reads this file and reports it.`'
    })
    expect(endedEdges[20]).toMatchObject({
      handle: { id: 'sess_subagent_agent_6fd1519b-a5a7-45ed-9cd0-29811578a7e7' },
      outcome: 'succeeded',
      lastMessage:
        'First line: `probe-child-notes line one: the child reads this file and reports it.`'
    })
  })
})

// frames/10-parent-stream.jsonl (04-01's capture of record): the binding vocabulary verbatim. The
// direct-child arm hand-copies the REAL frames; the grandchild/cycle arms extend that vocabulary
// synthetically — 04-01's verdict of record is nested-spawn-not-achievable (no Agent tool in the
// child toolset; one nesting level is this runtime's max), so the refused depth stays the
// recorded register-6/K6 finding, never invented.
const CHILD_SESSION = 'sess_subagent_agent_a8e4d068-0820-472c-9b7b-805d4f0de99e'
const SPAWN_CALL = 'call_9cd9d5bc03d74e65aff426b4'
const CHILD_READ_CALL = 'call_140fa548ca5548bf9c286229'
const GC_SESSION = 'sess_subagent_agent_1a2b3c4d-0000-4c05-9bb4-a12aade1d50b'
const GC_READ_CALL = 'call_aa11bb22cc33dd44ee55ff77'
const GC_SPAWN_CALL = 'call_bb22cc33dd44ee55ff66aa11'
const CYCLE_A = 'sess_subagent_agent_2b3c4d5e-1111-4c05-9bb4-a12aade1d50b'
const CYCLE_A_AGENT = 'agent_2b3c4d5e-1111-4c05-9bb4-a12aade1d50b'
const CYCLE_B = 'sess_subagent_agent_3c4d5e6f-2222-4c05-9bb4-a12aade1d50b'
const CYCLE_B_AGENT = 'agent_3c4d5e6f-2222-4c05-9bb4-a12aade1d50b'
const CYCLE_CALL_X = 'call_cc33dd44ee55ff66aa11bb22'
const CYCLE_CALL_Y = 'call_dd44ee55ff66aa11bb22cc33'

// t=26151: the child's own mirrored tool call, verbatim shape (one parentToolCallId per child).
const FRAME = {
  source: 'subagent',
  agentId: 'agent_a8e4d068-0820-472c-9b7b-805d4f0de99e',
  childSessionId: CHILD_SESSION,
  childToolCallId: CHILD_READ_CALL,
  parentToolCallId: SPAWN_CALL,
  toolName: 'Read',
  agentType: 'general-purpose',
  background: true,
  kind: 'started',
  description: 'Read probe file first line'
}
// Positional mirror of a child tool call; toolName 'Agent' marks the session's own spawn call,
// an empty call id models the announcement frame's absent childToolCallId.
const childFrame = (
  session: string,
  agentId: string,
  call: string,
  parent: string,
  toolName?: string
) => ({
  ...FRAME,
  agentId,
  childSessionId: session,
  childToolCallId: call,
  parentToolCallId: parent,
  ...(toolName ? { toolName } : {})
})
const runningRow = (
  childSessionId: string,
  toolCallId: string,
  parentToolCallId?: string
): ZcodeSubagentRunningRow => ({ childSessionId, toolCallId, parentToolCallId, status: 'running' })
// The 04-01 running row of record (reply id 12): its toolCallId IS its spawn call (O5).
const DIRECT_CHILD_ROW: ZcodeSubagentRunningRow = {
  childSessionId: CHILD_SESSION,
  agentId: 'agent_a8e4d068-0820-472c-9b7b-805d4f0de99e',
  toolCallId: SPAWN_CALL,
  subagentType: 'general-purpose',
  title: 'Read probe file first line',
  status: 'running'
}
const GRANDCHILD_ROW: ZcodeSubagentEndedRow = {
  childSessionId: GC_SESSION,
  agentId: 'agent_1a2b3c4d-0000-4c05-9bb4-a12aade1d50b',
  toolCallId: GC_SPAWN_CALL,
  summary: 'First line: probe-child-notes line one: the child reads this file and reports it.',
  status: 'success',
  endedAt: 1796509940123
}
const FOLD_WITH = (ownerOf: ZcodeSpawnChainOwnerOf, reply: ZcodeSubagentRosterReply) =>
  foldZcodeSubagentRoster(reply, OBSERVED_AT, ownerOf)
const CYCLE_ROWS = [runningRow(CYCLE_A, CYCLE_CALL_X), runningRow(CYCLE_B, CYCLE_CALL_Y)]

describe('foldZcodeSubagentRoster nesting (ownerId, 04-03)', () => {
  it('stamps a grandchild row with the spawner child session id its parent reference resolves to — live row and ended pair alike', () => {
    const linkage = new ZcodeSubagentLinkage()
    linkage.observe(childFrame(CHILD_SESSION, FRAME.agentId, GC_SPAWN_CALL, SPAWN_CALL, 'Agent'))
    linkage.observe(
      childFrame(GC_SESSION, GRANDCHILD_ROW.agentId ?? '', GC_READ_CALL, GC_SPAWN_CALL)
    )
    const evidence = FOLD_WITH(linkage.ownerOf, {
      running: [DIRECT_CHILD_ROW, { ...GRANDCHILD_ROW, status: 'running' }],
      ended: { total: 1, items: [GRANDCHILD_ROW] }
    })
    // The child row stays flat: its spawn call belongs to the parent session itself.
    expect(evidence[0]).toMatchObject({ type: 'live', child: { handle: { id: CHILD_SESSION } } })
    expect(evidence[0]).not.toMatchObject({ child: { ownerId: expect.anything() } })
    // ownerId is the spawner's child session id, on the live row and the ended pair alike.
    expect(evidence[1]).toMatchObject({ child: { handle: { id: GC_SESSION } } })
    expect(evidence[1]).toMatchObject({ child: { ownerId: CHILD_SESSION } })
    expect(evidence[2]).toMatchObject({
      child: { handle: { id: GC_SESSION }, ownerId: CHILD_SESSION }
    })
    expect(evidence[2]).toMatchObject({ child: { state: 'idle' } })
    expect(evidence[3]).toEqual({
      type: 'ended',
      observedAt: OBSERVED_AT,
      handle: { idKind: 'thread_id', id: GC_SESSION, runId: GC_SPAWN_CALL },
      outcome: 'succeeded',
      lastMessage: GRANDCHILD_ROW.summary
    })
  })

  it('keeps the direct child of record flat — its spawn call belongs to the parent session itself', () => {
    const linkage = new ZcodeSubagentLinkage()
    linkage.observe(FRAME)
    // t=22804: the spawn announcement binds the child-identity set with no tool call.
    linkage.observe(childFrame(CHILD_SESSION, FRAME.agentId, '', SPAWN_CALL))
    const evidence = FOLD_WITH(linkage.ownerOf, { running: [DIRECT_CHILD_ROW] })
    // Root rows never gain a phantom owner: every binding resolves to the parent's own call.
    expect(evidence).toHaveLength(1)
    expect(evidence[0]).toMatchObject({
      child: {
        handle: { idKind: 'thread_id', id: CHILD_SESSION, runId: SPAWN_CALL },
        kind: 'agent',
        residency: 'background',
        state: 'working',
        name: 'Read probe file first line',
        agentType: 'general-purpose',
        stoppable: false
      }
    })
    expect(evidence[0]).not.toMatchObject({ child: { ownerId: expect.anything() } })
  })

  it('stays flat when a row parent reference names a call no frame ever bound', () => {
    const evidence = FOLD_WITH(new ZcodeSubagentLinkage().ownerOf, {
      running: [runningRow(GC_SESSION, GC_READ_CALL, GC_SPAWN_CALL)]
    })
    // Unresolved identity never becomes a guessed attribution (the explicit V4-row shape, D-05).
    expect(evidence[0]).not.toMatchObject({ child: { ownerId: expect.anything() } })
    expect(evidence[0]).toMatchObject({ child: { handle: { id: GC_SESSION } } })
  })

  it('ends a cyclic registry at the named depth cap with the last resolvable owner — no loop, no throw', () => {
    const linkage = new ZcodeSubagentLinkage()
    // Each frame binds its session's spawn call AND names its own Agent call — a two-node cycle.
    linkage.observe(childFrame(CYCLE_A, CYCLE_A_AGENT, CYCLE_CALL_X, CYCLE_CALL_Y, 'Agent'))
    linkage.observe(childFrame(CYCLE_B, CYCLE_B_AGENT, CYCLE_CALL_Y, CYCLE_CALL_X, 'Agent'))
    const evidence = FOLD_WITH(linkage.ownerOf, { running: CYCLE_ROWS })
    // The walk ends with the last resolvable owner, never the row itself.
    expect(evidence[0]).toMatchObject({ child: { handle: { id: CYCLE_A }, ownerId: CYCLE_B } })
    expect(evidence[1]).toMatchObject({ child: { handle: { id: CYCLE_B }, ownerId: CYCLE_A } })
  })
})
