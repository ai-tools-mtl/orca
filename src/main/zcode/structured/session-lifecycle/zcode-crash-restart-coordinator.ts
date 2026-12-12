import type { ZcodeAcquisitions } from './zcode-structured-session-acquisition'
import type { ZcodeStructuredSession } from './zcode-structured-session'
import type { ZcodeStructuredSessionAdapterDeps } from './zcode-structured-session-state'
import {
  ZCODE_CRASH_WINDOW_POLICY,
  ZcodeCrashWindow,
  type ZcodeCrashExitFacts,
  type ZcodeCrashRestartCoordinator
} from './zcode-crash-restart'
import {
  ZCODE_OWNERSHIP_RECOVERY_POLICY,
  ZcodeOwnershipRecoveryExhaustedError,
  isZcodeOwnershipRefusal,
  recoverZcodeOwnership
} from './zcode-ownership-recovery'

// The crash-window coordinator's construction (D-16): the per-chat window machine, the
// re-launch through the chat's own acquire path and the bounded attempt loop the child exit
// arm consults. Split from the session adapter to hold the exit-arm contract — the consult
// guard, the A-R9-2 attempt counting and the admission-boundary retry — in one focused
// module the adapter registers under the shared deps object. An ownership refusal after the
// provider died waits out the indeterminate probe on the deferred recovery's own cadence and
// never consumes a window slot; when every try is refused the chat gets exactly one coded
// ended event instead of silently accepting input.

export function createZcodeCrashRestartCoordinator(input: {
  deps: ZcodeStructuredSessionAdapterDeps
  sessions: Map<string, ZcodeStructuredSession>
  acquisitions: Pick<
    ZcodeAcquisitions,
    'acquire' | 'acknowledgeSessionRelease' | 'forceClose' | 'retainFailedStart'
  >
  windows: Map<string, ZcodeCrashWindow>
}): ZcodeCrashRestartCoordinator {
  const { deps, sessions, acquisitions, windows } = input
  const policy = deps.crashRestart?.policy ?? ZCODE_CRASH_WINDOW_POLICY
  const now = deps.now ?? Date.now
  const logger = deps.logger
  const windowFor = (sessionId: string): ZcodeCrashWindow => {
    const existing = windows.get(sessionId)
    if (existing !== undefined) {
      return existing
    }
    const machine = new ZcodeCrashWindow(policy, now)
    windows.set(sessionId, machine)
    return machine
  }
  const relaunch = async (
    sessionId: string,
    previousSession: ZcodeStructuredSession,
    machine: ZcodeCrashWindow
  ): Promise<void> => {
    const injected = deps.crashRestart?.relaunch
    if (injected) {
      await injected({ sessionId, previousSession })
      return
    }
    const acquire = previousSession.deps.acquire
    // The chat's own re-acquire: acknowledge the ended session FIRST (its claim release is
    // what the spawn admission's live entry needs — wired-verified: the plain re-acquire
    // without the explicit acknowledgment races the claim release and refuses), then the
    // same acquire entry the host uses — dead-owner release, stop-failed handoff, retiring
    // wait; the launch (bundle-first, model binding, mount-at-launch release) and the
    // resume session id are the chat's own.
    // The delete is undone on the failure path below for every mode the A-R9-2 re-consult owns.
    sessions.delete(sessionId)
    acquisitions.acknowledgeSessionRelease(sessionId)
    // An ownership refusal is the spawn admission's admission race after the provider died:
    // the deferred recovery re-runs this same acquire and never consumes a crash-window slot.
    const outcome = await recoverZcodeOwnership({
      policy: ZCODE_OWNERSHIP_RECOVERY_POLICY,
      run: async () => {
        await acquisitions.acquire(acquire)
      },
      isOwnershipRefusal: isZcodeOwnershipRefusal,
      isCancelled: () => machine.isSealed() || acquire.signal?.aborted === true,
      onRetry: ({ tryNumber, attempts, delayMs, error }) => {
        logger?.warn(
          `zcode chat ${sessionId}: ownership recovery retry ${tryNumber} of ${attempts} in ${delayMs}ms`,
          {
            scope: 'zcode-crash-restart',
            sessionId,
            tryNumber,
            attempts,
            delayMs,
            reason: error.message
          }
        )
      }
    })
    if (outcome.state === 'failed') {
      // Any other acquire failure re-opens the row the relaunch deleted: the re-entrant consult
      // passes the guard, the attempt's crash records in the same window (A-R9-2) and the
      // window's bound still ends it.
      sessions.set(sessionId, previousSession)
      throw outcome.error
    }
    if (outcome.state === 'exhausted') {
      throw new ZcodeOwnershipRecoveryExhaustedError(outcome.tries, outcome.waitedMs, outcome.error)
    }
  }
  const attempt = (facts: ZcodeCrashExitFacts): boolean => {
    const machine = windowFor(facts.sessionId)
    if (machine.isSealed()) {
      return false
    }
    // Only the chat's LIVE session restarts: a failed attempt's retained cleanup child (or
    // any stale session row) never re-arms the machine — the attempt itself already counted.
    if (sessions.get(facts.sessionId) !== facts.previousSession) {
      return false
    }
    const at = now()
    machine.recordCrash(at)
    const restarts = machine.restartCount(at)
    if (machine.exhausted(at)) {
      // The exhausted-window verdict: the coded ended event exactly as the pre-port path
      // delivered it, with the bound as the reason.
      machine.close()
      windows.delete(facts.sessionId)
      facts.deliverEnded(
        `crash window exhausted (${restarts} restarts in ${Math.round(policy.windowMs / 1000)}s)`
      )
      return true
    }
    const wait = machine.scheduleRestart(() => {
      logger?.warn(
        `zcode chat ${facts.sessionId}: restarting crashed runtime (attempt ${restarts} of ${policy.maxRestarts})`,
        { scope: 'zcode-crash-restart', sessionId: facts.sessionId, attempt: restarts }
      )
      void relaunch(facts.sessionId, facts.previousSession, machine).then(
        () => machine.noteCleanRun(),
        (error: unknown) => {
          const failure = error instanceof Error ? error : new Error(String(error))
          logger?.warn(`zcode chat ${facts.sessionId}: restart attempt ${restarts} failed`, {
            scope: 'zcode-crash-restart',
            sessionId: facts.sessionId,
            attempt: restarts,
            reason: failure.message
          })
          // The exit arm already returned restartHandled, so this branch owns the exactly-once
          // coded ended delivery when every ownership try was refused.
          if (failure instanceof ZcodeOwnershipRecoveryExhaustedError) {
            machine.close()
            windows.delete(facts.sessionId)
            facts.deliverEnded(`restart abandoned: ${failure.message}`)
            return
          }
          // A non-ownership relaunch failure is a crash during a restart attempt: it counts in
          // the same window (A-R9-2). The relaunch re-opened the session row for this failure,
          // so the re-consult passes the stale-session guard.
          attempt({ ...facts, error: failure })
        }
      )
    }, at)
    logger?.warn(
      `zcode chat ${facts.sessionId}: runtime crashed (${facts.error.message}); restart ${restarts} scheduled in ${wait}ms (window ${policy.maxRestarts}/${Math.round(policy.windowMs / 1000)}s)`,
      {
        scope: 'zcode-crash-restart',
        sessionId: facts.sessionId,
        restarts,
        waitMs: wait,
        reason: facts.error.message
      }
    )
    return true
  }
  return {
    onUnexpectedExit: (facts) => attempt(facts),
    closeSession: (sessionId) => {
      windows.get(sessionId)?.close()
      windows.delete(sessionId)
    },
    closeAll: () => {
      for (const machine of windows.values()) {
        machine.close()
      }
      windows.clear()
    }
  }
}
