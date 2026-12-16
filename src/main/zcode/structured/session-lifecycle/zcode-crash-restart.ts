import type { ZcodeStructuredSession } from './zcode-structured-session'
import type { ZcodeStructuredSessionAdapterDeps } from './zcode-structured-session-state'

// The crash-window restart machine (D-16, parity row 31 / RESL-09): a crashed zcode runtime
// restarts within the window — at most 3 restarts per sliding 60 s with a doubling deferred
// back-off (1 s, 2 s, 4 s); the FOURTH crash inside the window is the exhausted verdict the
// caller maps to the coded ended event, exactly as the pre-port path delivered it. The
// contract edges, stated here as the module's contract: the bound is consumed by scheduling
// a restart (each of crashes 1-3 schedules one), the window counts ATTEMPTS — scheduled
// restart slots — not successes (a failed attempt never frees its slot), and a crash DURING
// a restart attempt records as a crash in the same window and re-consults the bound
// (A-R9-2). A refused re-acquire (agent_session_ownership_unknown while the dead owner's
// probe stays indeterminate) is the deferred recovery's own bound, never a window slot: its
// tries are a bounded grace window, not a lease release — the adapter acquire cannot release
// the host-held lease. When every try is refused the coordinator seals the machine, removes
// its window and delivers exactly one coded ended event naming the refusal; that ending
// settles the child and lease, and the next host send-path attach probes, releases,
// re-reserves and reopens the chat. A requested close never restarts — this machine is
// consulted only from the unexpected-exit arm, and close() (with the coordinator's closeAll
// at host shutdown) seals it for good. The module owns no I/O: the re-launch work is the
// callback the caller schedules; every wait here is one deferred timeout that is cleared or
// fires once (never a repeating timer).

/** The reference supervision semantics (ZCODE-ACP-INVENTORY.md section 1, Supervise row): the
 *  window is 3 crashes per 60 s with a sliding reset; the back-off starts at 1 s and doubles. */
export type ZcodeCrashWindowPolicy = {
  windowMs: number
  maxRestarts: number
  backOffBaseMs: number
}

export const ZCODE_CRASH_WINDOW_POLICY: ZcodeCrashWindowPolicy = {
  windowMs: 60_000,
  maxRestarts: 3,
  backOffBaseMs: 1_000
}

/** The schedule of record, pure: 1 s, 2 s, 4 s per consecutive restart slot consumed, capped
 *  by the window itself. The machine's back-off reads through this, so a contract drive can
 *  read the real-bounds schedule compressed. */
export function zcodeCrashBackOffMs(
  policy: ZcodeCrashWindowPolicy,
  consumedRestarts: number
): number {
  return Math.min(policy.backOffBaseMs * 2 ** Math.max(0, consumedRestarts), policy.windowMs)
}

export class ZcodeCrashWindow {
  private crashes: number[] = []
  private restarts: number[] = []
  private pendingBackOff: ReturnType<typeof setTimeout> | null = null
  private cleanRunTimer: ReturnType<typeof setTimeout> | null = null
  private sealed = false

  constructor(
    private readonly policy: ZcodeCrashWindowPolicy,
    private readonly now: () => number
  ) {}

  /** The sliding window: entries older than the window length no longer count. */
  private prune(at: number): void {
    const floor = at - this.policy.windowMs
    this.crashes = this.crashes.filter((crashAt) => crashAt >= floor)
    this.restarts = this.restarts.filter((restartAt) => restartAt >= floor)
  }

  isSealed(): boolean {
    return this.sealed
  }

  /** Append a crash to the window (the evidence side). A crash during a pending restart
   *  counts the same way (A-R9-2 — the window counts attempts, not successes: the crashed
   *  attempt's own restart slot stays consumed); a crash ends any clean run being observed.
   *  The bound itself is consumed by scheduling a restart (scheduleRestart), so crashes 1-3
   *  each restart and the FOURTH crash inside the window is the refused one (D-16). */
  recordCrash(at: number = this.now()): void {
    if (this.sealed) {
      return
    }
    if (this.cleanRunTimer !== null) {
      clearTimeout(this.cleanRunTimer)
      this.cleanRunTimer = null
    }
    this.prune(at)
    this.crashes.push(at)
  }

  /** The restart slots consumed inside the window right now (attempts — scheduled restarts —
   *  not successes: a failed attempt never frees its slot). */
  restartCount(at: number = this.now()): number {
    this.prune(at)
    return this.restarts.length
  }

  /** The crashes sitting inside the window right now (the evidence side A-R9-2 speaks of). */
  crashCount(at: number = this.now()): number {
    this.prune(at)
    return this.crashes.length
  }

  /** Answers only while fewer restart slots than the bound sit inside the window; a sealed
   *  machine (a requested close or an exhausted verdict) never restarts. */
  mayRestart(at: number = this.now()): boolean {
    return !this.sealed && this.restartCount(at) < this.policy.maxRestarts
  }

  /** The doubling deferred back-off: 1 s, 2 s, 4 s per consecutive restart within the window,
   *  capped by the window itself. */
  backOffMs(at: number = this.now()): number {
    return zcodeCrashBackOffMs(this.policy, this.restartCount(at))
  }

  /** The exhausted-window verdict the caller maps to the coded ended event. */
  exhausted(at: number = this.now()): boolean {
    return !this.mayRestart(at)
  }

  /** ONE deferred timeout for the restart's back-off wait: created when the restart is
   *  scheduled — consuming one restart slot — and cleared when the session closes; fires
   *  once into the caller's callback. Returns the wait the schedule used (the log line's
   *  fact), or 0 when the machine is sealed or a restart is already pending. */
  scheduleRestart(fire: () => void, at: number = this.now()): number {
    if (this.sealed || this.pendingBackOff !== null || !this.mayRestart(at)) {
      return 0
    }
    const wait = this.backOffMs(at)
    this.restarts.push(at)
    this.pendingBackOff = setTimeout(() => {
      this.pendingBackOff = null
      if (!this.sealed) {
        fire()
      }
    }, wait)
    this.pendingBackOff.unref?.()
    return wait
  }

  /** windowReset on a clean run of at least the window length: ONE deferred timeout clears
   *  the window; the next crash or a close clears it first. */
  noteCleanRun(): void {
    if (this.sealed || this.cleanRunTimer !== null) {
      return
    }
    this.cleanRunTimer = setTimeout(() => {
      this.cleanRunTimer = null
      this.crashes = []
      this.restarts = []
    }, this.policy.windowMs)
    this.cleanRunTimer.unref?.()
  }

  /** The session's close (requested or host-driven): pending waits clear; the machine never
   *  restarts again — a late exit event for a closed session falls through to the ended path. */
  close(): void {
    this.sealed = true
    if (this.pendingBackOff !== null) {
      clearTimeout(this.pendingBackOff)
      this.pendingBackOff = null
    }
    if (this.cleanRunTimer !== null) {
      clearTimeout(this.cleanRunTimer)
      this.cleanRunTimer = null
    }
  }
}

// The child exit arm (zcode-structured-start.ts) consults the coordinator its adapter
// registered under the shared deps object — the registry lives here so the arm and the
// adapter share it without a module cycle.

/** The exit facts one unexpected exit carries to the restart decision; the caller keeps the
 *  ended-event delivery (the coded shape is the arm's own). */
export type ZcodeCrashExitFacts = {
  sessionId: string
  previousSession: ZcodeStructuredSession
  error: Error
  /** Deliver the coded ended event with the exhaustion reason — the arm's exact pre-port shape. */
  deliverEnded: (reason: string) => void
}

export type ZcodeCrashRestartCoordinator = {
  /** The unexpected-exit arm's consult: true when the restart path owns the aftermath
   *  (including the coded ended delivery once the window exhausts or recovery abandons). */
  onUnexpectedExit(facts: ZcodeCrashExitFacts): boolean
  /** A requested close or disposal: the session's window seals, pending waits clear. */
  closeSession(sessionId: string): void
  /** The host's close-all (app shutdown): every window seals, pending waits clear. */
  closeAll(): void
}

const coordinators = new WeakMap<object, ZcodeCrashRestartCoordinator>()

export function registerZcodeCrashRestartCoordinator(
  owner: ZcodeStructuredSessionAdapterDeps,
  coordinator: ZcodeCrashRestartCoordinator
): void {
  coordinators.set(owner, coordinator)
}

export function readZcodeCrashRestartCoordinator(
  owner: ZcodeStructuredSessionAdapterDeps | undefined
): ZcodeCrashRestartCoordinator | undefined {
  return owner === undefined ? undefined : coordinators.get(owner)
}
