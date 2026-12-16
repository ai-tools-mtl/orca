import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ZcodeStructuredSession } from './zcode-structured-session'
import type { ZcodeStructuredSessionAdapterDeps } from './zcode-structured-session-state'
import { createZcodeCrashRestartCoordinator } from './zcode-crash-restart-coordinator'

// The 2026-12-12/13 field failure: the crash relaunch's acquire is refused with
// agent_session_ownership_unknown and the chat silently keeps accepting input. The coordinator
// recovers on the deferred cadence, or ends the chat exactly once when every try is refused.

const CRASH_BACK_OFF_MS = 1_000
const DEFERRED_WAIT_MS = 5_000

function fakeSession(sessionId: string): ZcodeStructuredSession {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the coordinator only awaits acquire and reads previousSession.deps.acquire; the session's child wiring is never touched
  return {
    deps: {
      acquire: {
        attemptId: 'attempt-1',
        identity: {
          sessionId,
          workspaceId: 'workspace-1',
          hostId: 'host-1',
          agent: 'zcode',
          providerHandle: null
        },
        fence: 1,
        spawnToken: 'spawn-token'
      }
    }
  } as unknown as ZcodeStructuredSession
}

function coordinatorDeps(): ZcodeStructuredSessionAdapterDeps {
  return {
    resolveLaunch: async () => {
      throw new Error('the coordinator test never resolves a launch')
    },
    resolveChatCredentials: async () => null,
    now: () => Date.now()
  }
}

function acquiredChild(): {
  process: { hostId: string; pid: number; processStartTimeMs: null; spawnToken: string }
  acquisitionGeneration: string
  launchAccount: { kind: 'untracked' }
} {
  return {
    process: { hostId: 'host-1', pid: 4242, processStartTimeMs: null, spawnToken: 'spawn-token' },
    acquisitionGeneration: 'generation-1',
    launchAccount: { kind: 'untracked' }
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createZcodeCrashRestartCoordinator deferred ownership recovery', () => {
  it('recovers an ownership refusal after the deferred wait and never ends the chat', async () => {
    vi.useFakeTimers()
    const sessionId = 'session-1'
    const previousSession = fakeSession(sessionId)
    const sessions = new Map([[sessionId, previousSession]])
    let acquireCalls = 0
    const acquire = vi.fn(async () => {
      acquireCalls += 1
      if (acquireCalls === 1) {
        throw new Error('agent_session_ownership_unknown')
      }
      sessions.set(sessionId, previousSession)
      return acquiredChild()
    })
    const coordinator = createZcodeCrashRestartCoordinator({
      deps: coordinatorDeps(),
      sessions,
      acquisitions: {
        acquire,
        acknowledgeSessionRelease: vi.fn(),
        forceClose: vi.fn(async () => undefined),
        retainFailedStart: vi.fn()
      },
      windows: new Map()
    })
    const deliverEnded = vi.fn()

    expect(
      coordinator.onUnexpectedExit({
        sessionId,
        previousSession,
        error: new Error('runtime exited'),
        deliverEnded
      })
    ).toBe(true)

    await vi.advanceTimersByTimeAsync(CRASH_BACK_OFF_MS)
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(sessions.has(sessionId)).toBe(false)
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS - 1)
    expect(acquire).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)

    expect(acquire).toHaveBeenCalledTimes(2)
    expect(sessions.get(sessionId)).toBe(previousSession)
    expect(deliverEnded).not.toHaveBeenCalled()
  })

  it('ends the chat exactly once when every ownership try is refused', async () => {
    vi.useFakeTimers()
    const sessionId = 'session-2'
    const previousSession = fakeSession(sessionId)
    const sessions = new Map([[sessionId, previousSession]])
    const acquire = vi.fn(async () => {
      throw new Error('agent_session_ownership_unknown')
    })
    const coordinator = createZcodeCrashRestartCoordinator({
      deps: coordinatorDeps(),
      sessions,
      acquisitions: {
        acquire,
        acknowledgeSessionRelease: vi.fn(),
        forceClose: vi.fn(async () => undefined),
        retainFailedStart: vi.fn()
      },
      windows: new Map()
    })
    const deliverEnded = vi.fn()
    const facts = {
      sessionId,
      previousSession,
      error: new Error('runtime exited'),
      deliverEnded
    }

    expect(coordinator.onUnexpectedExit(facts)).toBe(true)

    await vi.advanceTimersByTimeAsync(CRASH_BACK_OFF_MS)
    expect(acquire).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS)
    expect(acquire).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS)
    expect(acquire).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS)

    expect(acquire).toHaveBeenCalledTimes(4)
    expect(deliverEnded).toHaveBeenCalledTimes(1)
    expect(deliverEnded.mock.calls[0][0]).toContain('agent_session_ownership_unknown')
    expect(sessions.has(sessionId)).toBe(false)
    expect(coordinator.onUnexpectedExit(facts)).toBe(false)
    expect(deliverEnded).toHaveBeenCalledTimes(1)
  })

  it('cancels the deferred wait when the chat closes', async () => {
    vi.useFakeTimers()
    const sessionId = 'session-3'
    const previousSession = fakeSession(sessionId)
    const sessions = new Map([[sessionId, previousSession]])
    const acquire = vi.fn(async () => {
      throw new Error('agent_session_ownership_unknown')
    })
    const coordinator = createZcodeCrashRestartCoordinator({
      deps: coordinatorDeps(),
      sessions,
      acquisitions: {
        acquire,
        acknowledgeSessionRelease: vi.fn(),
        forceClose: vi.fn(async () => undefined),
        retainFailedStart: vi.fn()
      },
      windows: new Map()
    })
    const deliverEnded = vi.fn()
    const facts = {
      sessionId,
      previousSession,
      error: new Error('runtime exited'),
      deliverEnded
    }

    expect(coordinator.onUnexpectedExit(facts)).toBe(true)
    await vi.advanceTimersByTimeAsync(CRASH_BACK_OFF_MS)
    expect(acquire).toHaveBeenCalledTimes(1)

    coordinator.closeSession(sessionId)
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS + 1)

    expect(acquire).toHaveBeenCalledTimes(1)
    expect(deliverEnded).not.toHaveBeenCalled()
    expect(coordinator.onUnexpectedExit(facts)).toBe(false)
  })

  it('cancels the deferred wait when all adapters close', async () => {
    vi.useFakeTimers()
    const sessionId = 'session-4'
    const previousSession = fakeSession(sessionId)
    const sessions = new Map([[sessionId, previousSession]])
    const acquire = vi.fn(async () => {
      throw new Error('agent_session_ownership_unknown')
    })
    const coordinator = createZcodeCrashRestartCoordinator({
      deps: coordinatorDeps(),
      sessions,
      acquisitions: {
        acquire,
        acknowledgeSessionRelease: vi.fn(),
        forceClose: vi.fn(async () => undefined),
        retainFailedStart: vi.fn()
      },
      windows: new Map()
    })
    const deliverEnded = vi.fn()
    const facts = {
      sessionId,
      previousSession,
      error: new Error('runtime exited'),
      deliverEnded
    }

    expect(coordinator.onUnexpectedExit(facts)).toBe(true)
    await vi.advanceTimersByTimeAsync(CRASH_BACK_OFF_MS)
    expect(acquire).toHaveBeenCalledTimes(1)

    coordinator.closeAll()
    await vi.advanceTimersByTimeAsync(DEFERRED_WAIT_MS + 1)

    expect(acquire).toHaveBeenCalledTimes(1)
    expect(deliverEnded).not.toHaveBeenCalled()
    expect(coordinator.onUnexpectedExit(facts)).toBe(false)
  })
})
