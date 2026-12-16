import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderTimelineEvent } from '../../../native-chat/agent-session-timeline/provider-timeline-event'
import { ZcodeStallWatchdog, type ZcodeStallEnding } from './zcode-stall-watchdog'

// The 2026-12-12 field hang: a provider connection the runtime never reports on. The request
// start is the last frame the turn sees, so the no-response arm is the only ending — and a
// healthy stream, a terminal, or a retry each keep the turn alive.

const RESPONSE_BOUND_MS = 120_000

function watchdog(
  endTurn: (ending: ZcodeStallEnding) => boolean,
  restartUnresponsive?: () => void
): ZcodeStallWatchdog {
  return new ZcodeStallWatchdog({
    idleBoundMs: 15 * 60_000,
    toolActiveBoundMs: 30 * 60_000,
    responseBoundMs: RESPONSE_BOUND_MS,
    now: () => Date.now(),
    readLiveRoster: async () => [],
    endTurn,
    ...(restartUnresponsive ? { restartUnresponsive } : {})
  })
}

const TURN_OPEN: ProviderTimelineEvent[] = [{ type: 'turn.open', turn: 't1', at: 0 }]
const TEXT_DELTA: ProviderTimelineEvent[] = [
  {
    type: 'text.delta',
    item: { stream: 't1' },
    channel: 'assistant',
    text: 'ok',
    join: { thread: 'sess' }
  }
]
const TURN_END: ProviderTimelineEvent[] = [
  { type: 'turn.end', turn: 't1', at: 0, state: 'completed' }
]
const REQUEST_STARTED = {
  baseURL: 'https://api.subq.ai/v1',
  requestId: 'req_1',
  modelRequestSessionType: 'main'
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ZcodeStallWatchdog no-response arm', () => {
  it('ends the open turn when a provider request produces nothing for the bound', () => {
    vi.useFakeTimers()
    const endTurn = vi.fn((_ending: ZcodeStallEnding) => true)
    const restart = vi.fn()
    const dog = watchdog(endTurn, restart)
    dog.observe(TURN_OPEN)
    dog.observeSessionEvent('session.updated', REQUEST_STARTED, [])
    vi.advanceTimersByTime(RESPONSE_BOUND_MS - 1)
    expect(endTurn).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(endTurn).toHaveBeenCalledTimes(1)
    expect(restart).toHaveBeenCalledTimes(1)
    expect(endTurn.mock.calls[0][0]).toMatchObject({ arm: 'no-response', turnKey: 't1' })
    expect(endTurn.mock.calls[0][0].message).toMatch(/produced no response/)
    expect(dog.pendingTimers).toBe(0)
  })

  it('stays silent once the model responds', () => {
    vi.useFakeTimers()
    const endTurn = vi.fn((_ending: ZcodeStallEnding) => true)
    const restart = vi.fn()
    const dog = watchdog(endTurn, restart)
    dog.observe(TURN_OPEN)
    dog.observeSessionEvent('session.updated', REQUEST_STARTED, [])
    dog.observeSessionEvent('model.streaming', { kind: 'reasoning_delta', delta: 'x' }, TEXT_DELTA)
    vi.advanceTimersByTime(RESPONSE_BOUND_MS * 3)
    expect(endTurn).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
  })

  it('a terminal clears the arm', () => {
    vi.useFakeTimers()
    const endTurn = vi.fn((_ending: ZcodeStallEnding) => true)
    const restart = vi.fn()
    const dog = watchdog(endTurn, restart)
    dog.observe(TURN_OPEN)
    dog.observeSessionEvent('session.updated', REQUEST_STARTED, [])
    dog.observeSessionEvent('turn.completed', { resultType: 'success' }, TURN_END)
    vi.advanceTimersByTime(RESPONSE_BOUND_MS * 2)
    expect(endTurn).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
  })

  it('a scheduled retry re-arms a fresh bound', () => {
    vi.useFakeTimers()
    const endTurn = vi.fn((_ending: ZcodeStallEnding) => true)
    const dog = watchdog(endTurn)
    dog.observe(TURN_OPEN)
    dog.observeSessionEvent('session.updated', REQUEST_STARTED, [])
    vi.advanceTimersByTime(60_000)
    dog.observeSessionEvent('session.updated', { type: 'model_retry_scheduled' }, [])
    vi.advanceTimersByTime(RESPONSE_BOUND_MS - 1)
    expect(endTurn).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(endTurn).toHaveBeenCalledTimes(1)
  })

  it('a background request does not arm the foreground turn', () => {
    vi.useFakeTimers()
    const endTurn = vi.fn((_ending: ZcodeStallEnding) => true)
    const dog = watchdog(endTurn)
    dog.observe(TURN_OPEN)
    dog.observeSessionEvent(
      'session.updated',
      { ...REQUEST_STARTED, modelRequestSessionType: 'background_task' },
      []
    )
    vi.advanceTimersByTime(RESPONSE_BOUND_MS * 2)
    expect(endTurn).not.toHaveBeenCalled()
  })

  it('dispose cancels the arm', () => {
    vi.useFakeTimers()
    const endTurn = vi.fn((_ending: ZcodeStallEnding) => true)
    const dog = watchdog(endTurn)
    dog.observe(TURN_OPEN)
    dog.observeSessionEvent('session.updated', REQUEST_STARTED, [])
    dog.dispose()
    vi.advanceTimersByTime(RESPONSE_BOUND_MS * 2)
    expect(endTurn).not.toHaveBeenCalled()
    expect(dog.pendingTimers).toBe(0)
  })
})
