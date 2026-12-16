import { afterEach, describe, expect, it, vi } from 'vitest'
import { recoverZcodeOwnership } from './zcode-ownership-recovery'

// The 2026-12-12/13 field failure: the re-acquire is refused with
// agent_session_ownership_unknown while the dead owner's probe still answers indeterminate.
// The recovery owns a bounded cadence and never treats the refusal as a crash-window slot.

const DEFERRED_WAIT_MS = 5_000

afterEach(() => {
  vi.useRealTimers()
})

describe('recoverZcodeOwnership', () => {
  it('recovers on the first immediate try without waiting', async () => {
    vi.useFakeTimers()
    const run = vi.fn(async () => undefined)
    const onRetry = vi.fn()

    const outcome = await recoverZcodeOwnership({ run, onRetry })

    expect(outcome).toEqual({ state: 'recovered', tries: 1 })
    expect(run).toHaveBeenCalledTimes(1)
    expect(onRetry).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retries on the fixed cadence only after the deferred wait', async () => {
    vi.useFakeTimers()
    let calls = 0
    const run = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        throw new Error('agent_session_ownership_unknown')
      }
    })
    const onRetry = vi.fn()

    const recovery = recoverZcodeOwnership({ run, onRetry })
    await vi.advanceTimersByTimeAsync(0)

    expect(run).toHaveBeenCalledTimes(1)
    expect(onRetry).toHaveBeenCalledWith({
      tryNumber: 1,
      attempts: 4,
      delayMs: 5_000,
      error: expect.any(Error)
    })
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS - 1)
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2)
    expect(await recovery).toEqual({ state: 'recovered', tries: 2 })
  })

  it('exhausts after four tries and three deferred waits', async () => {
    vi.useFakeTimers()
    const errors: Error[] = []
    const run = vi.fn(async () => {
      const error = new Error('agent_session_ownership_unknown')
      errors.push(error)
      throw error
    })

    const recovery = recoverZcodeOwnership({ run })
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS)
    expect(run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS)
    expect(run).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS)
    expect(run).toHaveBeenCalledTimes(4)

    const outcome = await recovery
    expect(outcome).toMatchObject({ state: 'exhausted', tries: 4, waitedMs: 15_000 })
    if (outcome.state === 'exhausted') {
      expect(outcome.error).toBe(errors[3])
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fails at once for a non-ownership rejection and schedules no retry', async () => {
    vi.useFakeTimers()
    const run = vi.fn(async () => {
      throw new Error('spawn failed')
    })

    const outcome = await recoverZcodeOwnership({ run })

    expect(run).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ state: 'failed', tries: 1 })
    if (outcome.state === 'failed') {
      expect(outcome.error.message).toBe('spawn failed')
    }
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS)
    expect(run).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels during the deferred wait without another try', async () => {
    vi.useFakeTimers()
    let cancelled = false
    const run = vi.fn(async () => {
      throw new Error('agent_session_ownership_unknown')
    })

    const recovery = recoverZcodeOwnership({ run, isCancelled: () => cancelled })
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(1)

    cancelled = true
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS)

    expect(run).toHaveBeenCalledTimes(1)
    expect(await recovery).toEqual({ state: 'cancelled', tries: 1 })
  })
})
