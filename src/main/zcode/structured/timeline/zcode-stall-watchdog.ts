import type { ProviderTimelineEvent } from '../../../native-chat/agent-session-timeline/provider-timeline-event'
import type { StructuredAgentSessionLogger } from '../../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { readRecord } from '../catalog/zcode-model-catalog-rows'
import { ZCODE_MODEL_RESPONSE_BOUND_MS, ZcodeResponseWatchdog } from './zcode-response-watchdog'
import type { ZcodeStructuredLane } from './zcode-structured-lane'
import {
  ZCODE_SUBAGENT_ROSTER_METHOD,
  type ZcodeSubagentRunningRow
} from '../subagents/zcode-subagent-roster'

// The turn-scoped stall watchdog (parity row 24, RESL-03, 08-CONTEXT D-03): a turn with no model
// progress for 15 minutes — or none for 30 minutes while a tool card is open — ends with a coded
// error naming the stall, and live waiting or blocked subagents never count as a stall (the
// recorded 03-02 roster row states are the exemption's inputs). Progress signals are the
// session's own translation events: text deltas and tool card transitions (A-S3-2). Every wait is
// one deferred timeout armed once per turn or per exemption check, cleared on fire, terminal or
// close — no recurring schedule (D5). The exemption's roster read is one bounded call on the fire
// path, never per event; a refusal, a throw or an empty answer exempts nothing (T-08-10). The
// read is bounded even when the host passes no requestTimeoutMs: a hung-but-alive child would
// otherwise park fire() forever and the coded stall would never deliver. The bounds and the
// clock are constructor parameters — the session applies the real constants inline at its
// construction site, and the contract drive compresses time through the same parameters.

export const ZCODE_STALL_IDLE_MS = 15 * 60_000
export const ZCODE_STALL_TOOL_ACTIVE_MS = 30 * 60_000
/** The D-03 bounds as one constant of record, the crash-window policy's shape; the session
 *  applies it inline at its construction site and the drive cites it over its compressed own. */
export const ZCODE_STALL_BOUNDS = {
  idleBoundMs: ZCODE_STALL_IDLE_MS,
  toolActiveBoundMs: ZCODE_STALL_TOOL_ACTIVE_MS,
  responseBoundMs: ZCODE_MODEL_RESPONSE_BOUND_MS
}

/** The fire-path roster read's bound when the host passes no requestTimeoutMs (the connection's
 *  30 s request convention): the arm's 15/30-min context dwarfs it, so a read that outlives it
 *  is a wedged child — a timed-out read exempts nothing and the coded stall delivers. */
export const ZCODE_ROSTER_READ_BOUND_MS = 30_000

export type ZcodeStallArm = 'idle-stall' | 'tool-active-stall' | 'no-response'

export type ZcodeStallEnding = {
  arm: ZcodeStallArm
  turnKey: string | null
  message: string
}

export type ZcodeStallWatchdogDeps = {
  idleBoundMs: number
  toolActiveBoundMs: number
  responseBoundMs: number
  now: () => number
  readLiveRoster: () => Promise<readonly ZcodeSubagentRunningRow[] | null>
  /** The ending delivery through the session's existing turn path; true when the turn ended. */
  endTurn: (ending: ZcodeStallEnding) => boolean
  /** A no-response ending also restarts the wedged child (a stop would never be processed). */
  restartUnresponsive?: () => void
  log?: StructuredAgentSessionLogger
}

/** The session's wiring shape: accessor closures over the session's own lane, provider session
 *  id and connection. The bounds arrive from the call site — the session applies the real
 *  constants inline at its construction site; there is no adapter-deps seam. */
export type ZcodeSessionStallWiring = {
  bounds: { idleBoundMs: number; toolActiveBoundMs: number; responseBoundMs: number }
  now: () => number
  lane: () => ZcodeStructuredLane | null
  providerSessionId: () => string | null
  request: (
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number | null }
  ) => Promise<unknown>
  notifyStop: (sessionId: string) => void
  /** The no-response arm's recovery: kill the wedged child so the crash-restart arm reopens. */
  restartUnresponsive?: () => void
  requestTimeoutMs: () => number | null
  log?: StructuredAgentSessionLogger
}

/** The session's construction helper: the roster read is one bounded request through the
 *  existing roster module (a refusal — -32004 until a run exists — or an empty answer exempts
 *  nothing), and the ending rides the session's existing turn path: the synthesized turn.failed
 *  terminal goes through the same latch (exactly once — a closed slot or a stale armed key ends
 *  nothing), the coded row applies through lane.apply so the sieve covers it, and the runtime
 *  stop is sent once per admitted ending. */
export function createZcodeSessionStallWatchdog(
  wiring: ZcodeSessionStallWiring
): ZcodeStallWatchdog {
  return new ZcodeStallWatchdog({
    idleBoundMs: wiring.bounds.idleBoundMs,
    toolActiveBoundMs: wiring.bounds.toolActiveBoundMs,
    responseBoundMs: wiring.bounds.responseBoundMs,
    now: wiring.now,
    readLiveRoster: async () => {
      const sessionId = wiring.providerSessionId()
      if (sessionId === null) {
        return null
      }
      const reply = await wiring.request(
        ZCODE_SUBAGENT_ROSTER_METHOD,
        { sessionId, endedLimit: 1 },
        { timeoutMs: wiring.requestTimeoutMs() ?? ZCODE_ROSTER_READ_BOUND_MS }
      )
      const running = readRecord(reply)?.running
      return Array.isArray(running)
        ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
          (running as readonly ZcodeSubagentRunningRow[])
        : []
    },
    endTurn: (ending) => {
      const lane = wiring.lane()
      if (!lane) {
        return false
      }
      const current = lane.translator.currentTurnKey
      if (ending.turnKey !== null && current !== null && current !== ending.turnKey) {
        return false
      }
      const events = lane.translator.sessionEvent(
        'turn.failed',
        { error: { message: ending.message } },
        wiring.now()
      )
      if (events.length === 0) {
        return false
      }
      lane.apply(events)
      const sessionId = wiring.providerSessionId()
      if (sessionId !== null) {
        wiring.notifyStop(sessionId)
      }
      return true
    },
    restartUnresponsive: wiring.restartUnresponsive,
    log: wiring.log
  })
}

export class ZcodeStallWatchdog {
  private readonly deps: ZcodeStallWatchdogDeps
  private armedKey: string | null = null
  private armed = false
  private disposed = false
  /** The parent-turn tool cards still open — the tool-active bound's condition. */
  private readonly openCards = new Set<string>()
  private progressAt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  /** Bumped on every schedule and clear: a fire whose epoch moved on is stale and aborts. */
  private epoch = 0
  /** The provider-request arm; composed here so both arms share one ending path. */
  private readonly response: ZcodeResponseWatchdog

  constructor(deps: ZcodeStallWatchdogDeps) {
    this.deps = deps
    this.response = new ZcodeResponseWatchdog({
      boundMs: deps.responseBoundMs,
      isOpen: () => this.armed && !this.disposed,
      turnKey: () => this.armedKey,
      endTurn: (ending) => {
        // The no-response ending is this turn's terminal: disarm the stall arm, deliver the
        // row, then restart the wedged child (a stop would sit behind the hung request).
        this.terminal()
        const ended = deps.endTurn(ending)
        deps.restartUnresponsive?.()
        return ended
      },
      log: deps.log
    })
  }

  /** Armed timers right now — always zero after a terminal, the session end or dispose (T-08-12). */
  get pendingTimers(): number {
    return (this.timer === null ? 0 : 1) + this.response.pendingTimers
  }

  /** Feeds one translated batch: turn openings arm, terminals clear, and text deltas, activity
   *  lines and tool card transitions are progress. Parent cards (no producer, no thread scope)
   *  drive the tool-open set; mirrored child cards count as progress without touching it. */
  observe(events: readonly ProviderTimelineEvent[]): void {
    for (const event of events) {
      if (this.disposed) {
        return
      }
      switch (event.type) {
        case 'turn.open':
          this.open(event.turn ?? null)
          break
        case 'turn.end':
        case 'session.ended':
          this.terminal()
          break
        case 'text.delta':
        case 'text.close':
        case 'activity':
          this.progress()
          break
        case 'item.open':
        case 'item.update':
        case 'item.close': {
          if (event.body.kind !== 'tool-call') {
            break
          }
          if (event.producer === undefined && event.join?.scope === undefined) {
            if (event.type === 'item.open') {
              this.openCards.add(event.item)
            }
            if (event.type === 'item.close') {
              this.openCards.delete(event.item)
            }
          }
          this.progress()
          break
        }
        // Host receipts, usage facts, fallback rows and prompt requests are neither progress
        // nor turn lifecycle (A-S3-2's letter: text deltas and tool state transitions only).
        case 'input.accepted':
        case 'context.usage':
        case 'provider.frame':
        case 'request.open':
        case 'request.subject':
        case 'request.withdrawn':
          break
      }
    }
  }

  /** One session event with its translated batch: the stall arm sees the batch and the
   *  provider-request arm reads the same frame stream (request starts, retries, output). */
  observeSessionEvent(
    type: string,
    payload: unknown,
    events: readonly ProviderTimelineEvent[]
  ): void {
    this.observe(events)
    this.response.observeSessionEvent(type, payload, events)
  }

  /** Teardown: the session end and the requested close both land here; nothing survives. */
  dispose(): void {
    this.disposed = true
    this.terminal()
    this.response.dispose()
  }

  private open(turnKey: string | null): void {
    if (this.disposed) {
      return
    }
    this.armedKey = turnKey
    this.armed = true
    this.openCards.clear()
    this.response.noteTurnOpened()
    this.progressAt = this.deps.now()
    this.schedule(false)
  }

  private progress(): void {
    if (!this.armed || this.disposed) {
      return
    }
    this.response.noteProgress()
    this.progressAt = this.deps.now()
    this.schedule(false)
  }

  private terminal(): void {
    this.armed = false
    this.armedKey = null
    this.openCards.clear()
    this.clearTimer()
    this.response.noteTerminal()
  }

  /** One deferred timeout: the remaining bound from the last progress, or a fresh full bound for
   *  an exemption deferral — one arm per turn or per exemption check, never a schedule (D5). */
  private schedule(deferred: boolean): void {
    this.clearTimer()
    if (!this.armed || this.disposed) {
      return
    }
    const bound = this.openCards.size > 0 ? this.deps.toolActiveBoundMs : this.deps.idleBoundMs
    const wait = deferred ? bound : Math.max(0, this.progressAt + bound - this.deps.now())
    const epoch = this.epoch
    this.timer = setTimeout(() => {
      this.timer = null
      void this.fire(epoch)
    }, wait)
    this.timer.unref()
  }

  private clearTimer(): void {
    this.epoch += 1
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  /** A provider request that produced nothing for the bound ends the turn with its own coded
   *  failure — never the idle-stall wording, which names a different condition. */
  private async fire(epoch: number): Promise<void> {
    if (!this.armed || this.disposed || epoch !== this.epoch) {
      return
    }
    let rows: readonly ZcodeSubagentRunningRow[] | null = null
    try {
      rows = await this.deps.readLiveRoster()
    } catch {
      rows = null
    }
    if (!this.armed || this.disposed || epoch !== this.epoch) {
      return
    }
    if (rows !== null && rows.some((row) => row.status === 'waiting' || row.status === 'blocked')) {
      this.deps.log?.warn('zcode stall deferred: a live subagent is waiting or blocked', {
        scope: 'zcode-stall-watchdog',
        arm: this.openCards.size > 0 ? 'tool-active-stall' : 'idle-stall'
      })
      this.schedule(true)
      return
    }
    const turnKey = this.armedKey
    const arm: ZcodeStallArm = this.openCards.size > 0 ? 'tool-active-stall' : 'idle-stall'
    // Disarm before delivering: the armed key fires exactly once, and a second fire is a no-op.
    this.terminal()
    this.deps.endTurn({
      arm,
      turnKey,
      message:
        arm === 'tool-active-stall'
          ? `zcode stall watchdog: a tool has been active with no model progress for ${this.deps.toolActiveBoundMs}ms (tool-active-stall)`
          : `zcode stall watchdog: no model progress for ${this.deps.idleBoundMs}ms (idle-stall)`
    })
  }
}
