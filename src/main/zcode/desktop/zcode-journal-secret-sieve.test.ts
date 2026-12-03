import { describe, expect, it } from 'vitest'
import { ZcodeStructuredLane } from '../structured/timeline/zcode-structured-lane'
import type { StructuredAgentSessionTransition } from '../../native-chat/agent-session-wire/journal-ingress/structured-agent-session-transition'
import type { ProviderTimelineEvent } from '../../native-chat/agent-session-timeline/provider-timeline-event'
import type { ProviderTimelineSink } from '../../native-chat/agent-session-timeline/provider-timeline-plan'
import { installZcodeJournalSecretSieve } from './zcode-journal-secret-sieve'

// Synthetic values, one per secret family from the phase-2 sweep (never real material).
const TOKEN = 'synthetic-bearer-token-0123456789abcdef'
const KID = 'synthetickid000000000000000'
const BLOB = `enc:v2:os:${KID}:AAAA-synthetic-iv-BBBB.CCCC-synthetic-tag-DDDD.EEEE-synthetic-ct-FFFF`
const ENV_VALUE = 'synthetic-endpoint-secret-1234'
const CLEAN_TEXT = 'clean row: ready GLM-5.3-Flash'

function stubSink(captured: StructuredAgentSessionTransition[]): ProviderTimelineSink {
  return {
    tryAppendTransition: (transition) => {
      captured.push(transition)
      return { accepted: true }
    }
  }
}

function newLane(captured: StructuredAgentSessionTransition[]): {
  lane: ZcodeStructuredLane
  failures: string[]
} {
  const failures: string[] = []
  const lane = new ZcodeStructuredLane({
    sink: stubSink(captured),
    sessionId: 'session-synthetic',
    agent: 'zcode',
    generation: 'generation-synthetic',
    providerSessionId: 'provider-session-synthetic',
    logger: { warn: () => {}, error: () => {} },
    onInputAccepted: () => {},
    onFailed: (reason) => failures.push(reason)
  })
  return { lane, failures }
}

describe('zcode journal secret sieve', () => {
  it('redacts the three secret families at the lane seam and passes clean rows unchanged', () => {
    const captured: StructuredAgentSessionTransition[] = []
    const { lane, failures } = newLane(captured)
    installZcodeJournalSecretSieve(lane)
    const secretText = `blob ${BLOB}; auth Bearer ${TOKEN}; ZCODE_OFFICIAL_ENDPOINT_TOKEN="${ENV_VALUE}"`
    const events: ProviderTimelineEvent[] = [
      { type: 'turn.open', turn: 'provider-turn-1', at: 1 },
      {
        type: 'item.open',
        item: 'item-1',
        body: {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: secretText }]
        }
      }
    ]
    lane.apply(events)
    expect(failures).toEqual([])
    const journal = captured.map((transition) => JSON.stringify(transition)).join('\n')
    const unescaped = journal.replaceAll('\\"', '"')
    expect(journal).toContain('[REDACTED]')
    expect(journal).toContain('Bearer [REDACTED]')
    expect(unescaped).toContain('ZCODE_OFFICIAL_ENDPOINT_TOKEN="[REDACTED]')
    expect(journal).not.toContain(TOKEN)
    expect(journal).not.toContain(KID)
    expect(journal).not.toContain(ENV_VALUE)

    const clean: ProviderTimelineEvent[] = [
      {
        type: 'item.open',
        item: 'item-2',
        body: {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: CLEAN_TEXT }]
        }
      }
    ]
    lane.apply(clean)
    const cleanJournal = JSON.stringify(captured.at(-1))
    expect(cleanJournal).toContain(CLEAN_TEXT)
    expect(cleanJournal).not.toContain('[REDACTED]')
  })
})
