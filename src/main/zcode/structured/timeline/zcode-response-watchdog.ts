import type { ProviderTimelineEvent } from '../../../native-chat/agent-session-timeline/provider-timeline-event'
import type { StructuredAgentSessionLogger } from '../../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { readRecord, readString } from '../catalog/zcode-model-catalog-rows'

// The provider-request half of the turn liveness watch: the runtime sends no error and no
// terminal when the provider connection hangs (the 2026-12-12 field hang — the request start is
// the last frame), so a request that produced nothing for the bound ends the turn with a coded
// failure instead of leaving it Working until the 15-minute idle stall. Model output (the first
// delta or tool frame) hands the turn back to the stall arm; a terminal ends the watch; a retry
// announcement re-arms a fresh bound for the new attempt. The class never owns the ending — it
// rides the session's existing turn path through endTurn, exactly once.

/** The no-first-response bound for one provider request. */
export const ZCODE_MODEL_RESPONSE_BOUND_MS = 2 * 60_000

export type ZcodeNoResponseEnding = {
  arm: 'no-response'
  turnKey: string | null
  message: string
}

export type ZcodeResponseWatchdogDeps = {
  boundMs: number
  /** Whether a turn is open right now; a request on no turn never arms. */
  isOpen: () => boolean
  /** The open turn's key at fire time. */
  turnKey: () => string | null
  /** The ending through the session's own turn path; true when the turn ended. */
  endTurn: (ending: ZcodeNoResponseEnding) => boolean
  log?: StructuredAgentSessionLogger
}

export class ZcodeResponseWatchdog {
  private timer: ReturnType<typeof setTimeout> | null = null
  /** Bumped on every clear: a fire whose epoch moved on is stale and aborts. */
  private epoch = 0
  private disposed = false

  constructor(private readonly deps: ZcodeResponseWatchdogDeps) {}

  /** The armed timer right now — zero after output, a terminal or dispose. */
  get pendingTimers(): number {
    return this.timer === null ? 0 : 1
  }

  /** One session event with its translated batch: request starts and retry announcements arm,
   *  model output and terminals clear. */
  observeSessionEvent(
    type: string,
    payload: unknown,
    events: readonly ProviderTimelineEvent[]
  ): void {
    if (this.disposed) {
      return
    }
    if (events.some((event) => event.type === 'turn.end' || event.type === 'session.ended')) {
      this.clear()
      return
    }
    if (type === 'model.streaming') {
      if (readString(readRecord(payload)?.kind) === 'error') {
        this.arm()
      } else {
        this.clear()
      }
      return
    }
    if (type === 'streamRecovery.updated') {
      this.arm()
      return
    }
    if (type === 'session.updated') {
      this.noteModelRequestPayload(readRecord(payload))
    }
  }

  /** A turn opened or ended: any request wait belonged to the previous turn. */
  noteTurnOpened(): void {
    this.clear()
  }

  /** Model output arrived; the stall arm owns the rest of the turn. */
  noteProgress(): void {
    this.clear()
  }

  noteTerminal(): void {
    this.clear()
  }

  dispose(): void {
    this.disposed = true
    this.clear()
  }

  private noteModelRequestPayload(payload: Record<string, unknown> | null): void {
    if (!payload) {
      return
    }
    const type = readString(payload.type)
    const sessionType = readString(payload.modelRequestSessionType)
    const requestStart = typeof payload.baseURL === 'string' || type === 'model_request_started'
    const apiRetry =
      readRecord(payload.apiRetry) ?? readRecord(readRecord(payload.runtime)?.apiRetry)
    const retry =
      type === 'model_retry_scheduled' || (apiRetry !== null && Object.keys(apiRetry).length > 0)
    if ((requestStart || retry) && (sessionType === null || sessionType === 'main')) {
      this.arm()
    }
  }

  private arm(): void {
    if (this.disposed || !this.deps.isOpen()) {
      return
    }
    this.clear()
    const epoch = this.epoch
    this.timer = setTimeout(() => {
      this.timer = null
      this.fire(epoch)
    }, this.deps.boundMs)
    this.timer.unref()
  }

  private clear(): void {
    this.epoch += 1
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private fire(epoch: number): void {
    if (this.disposed || epoch !== this.epoch || !this.deps.isOpen()) {
      return
    }
    const turnKey = this.deps.turnKey()
    this.clear()
    this.deps.log?.warn('zcode provider request produced no response', {
      scope: 'zcode-stall-watchdog',
      arm: 'no-response',
      boundMs: this.deps.boundMs
    })
    this.deps.endTurn({
      arm: 'no-response',
      turnKey,
      message: `zcode response watchdog: the provider request produced no response for ${this.deps.boundMs}ms (no-response)`
    })
  }
}
