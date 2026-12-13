import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ZCODE_SEND_ECHO_BOUND_MS,
  ZcodeStructuredTurns,
  type ZcodeSendSettlement
} from './zcode-structured-turns'

// The 2026-12-12 field wedge: the runtime accepted the send and never started its turn, so the
// chat stayed silent forever. The echo bound turns that silence into a rejection and a restart;
// a normal turn echo or the session teardown clears it.

function harness() {
  const settle = vi.fn((_settlement: ZcodeSendSettlement) => undefined)
  const restart = vi.fn()
  const translator = {
    beginSend: vi.fn(),
    forgetSend: vi.fn(),
    currentTurnKey: null,
    providerSessionId: 'sess'
  }
  const lane = { translator }
  const connection = { request: vi.fn(async () => ({ accepted: true })), notify: vi.fn() }
  const turns = new ZcodeStructuredTurns({
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the class reads only this recording connection's request.
    connection: () => connection as never,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the class reads only the recording translator's session id.
    lane: () => lane as never,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: same recording translator as above.
    translator: () => translator as never,
    agentName: 'ZCode',
    now: () => Date.now(),
    settle,
    restartUnresponsive: restart
  })
  return { turns, settle, restart }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ZcodeStructuredTurns send echo bound', () => {
  it('rejects the send and restarts when no turn echo arrives', async () => {
    vi.useFakeTimers()
    const { turns, settle, restart } = harness()
    turns.dispatch({ clientMessageId: 'm1', text: 'hi' })
    await Promise.resolve()
    await Promise.resolve()
    vi.advanceTimersByTime(ZCODE_SEND_ECHO_BOUND_MS - 1)
    expect(restart).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(settle).toHaveBeenCalledTimes(1)
    expect(settle.mock.calls[0][0]).toMatchObject({ clientMessageId: 'm1', state: 'rejected' })
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('a turn echo clears the bound', async () => {
    vi.useFakeTimers()
    const { turns, settle, restart } = harness()
    turns.dispatch({ clientMessageId: 'm1', text: 'hi' })
    await Promise.resolve()
    await Promise.resolve()
    turns.accept('m1', 'turn_1', 'msg_1')
    vi.advanceTimersByTime(ZCODE_SEND_ECHO_BOUND_MS * 2)
    expect(restart).not.toHaveBeenCalled()
    expect(settle).toHaveBeenCalledTimes(1)
    expect(settle.mock.calls[0][0]).toMatchObject({ clientMessageId: 'm1' })
  })

  it('teardown clears the bound and settles the send as unknown', async () => {
    vi.useFakeTimers()
    const { turns, settle, restart } = harness()
    turns.dispatch({ clientMessageId: 'm1', text: 'hi' })
    await Promise.resolve()
    await Promise.resolve()
    turns.end('closed')
    vi.advanceTimersByTime(ZCODE_SEND_ECHO_BOUND_MS * 2)
    expect(restart).not.toHaveBeenCalled()
    expect(settle).toHaveBeenCalledWith({
      clientMessageId: 'm1',
      state: 'unknown',
      reason: 'closed'
    })
  })
})
