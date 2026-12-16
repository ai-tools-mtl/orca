import type { StructuredAgentSessionEventSink } from '../../../native-chat/agent-session-wire/journal-ingress/structured-agent-session-event-sink'
import type { AgentSessionIdleConfirmation } from '../../../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import type { AgentSessionSlashCommand } from '../../../../shared/agent-session/agent-session-wire'
import type { ProviderTimelineEvent } from '../../../native-chat/agent-session-timeline/provider-timeline-event'
import type { ZcodeAppServerConnection } from '../../app-server/zcode-app-server-connection-types'
import { createZcodeAppServerCapabilityCache } from '../../app-server/zcode-app-server-capability-cache'
import { readRecord, readString } from '../catalog/zcode-model-catalog-rows'
import type { ZcodeStructuredLane } from '../timeline/zcode-structured-lane'
import { pollZcodeNoDeltaReply, zcodeNoDeltaReplyTarget } from '../timeline/zcode-no-delta-reply'
import { ZcodeStructuredOptions } from '../options/zcode-structured-options'
import { ZcodeStructuredPrompts } from '../prompts/zcode-structured-prompts'
import { ZcodeStructuredTurns } from '../turns/zcode-structured-turns'
import {
  createZcodeSubagentRoster,
  type ZcodeSubagentRoster
} from '../subagents/zcode-subagent-roster'
import { ZcodeSubagentLinkage } from '../subagents/zcode-subagent-linkage'
import {
  ZCODE_STALL_BOUNDS,
  createZcodeSessionStallWatchdog
} from '../timeline/zcode-stall-watchdog'
import { createZcodeSessionCatalogRefresh } from '../catalog/zcode-model-catalog-refresh'
import { openZcodeSession } from './zcode-structured-session-open'
import { answerZcodeServerRequest } from './zcode-structured-session-server-request'
import { ZcodeRuntimeHeadersAsks } from './zcode-runtime-headers-ask'
import { restartUnresponsiveZcodeRuntime } from './zcode-runtime-restart'
import type {
  ZcodePendingPushRefusal,
  ZcodeStructuredSessionDeps
} from './zcode-structured-session-state'

// One zcode app-server child serving one Orca chat. Frames arrive from the spawn handlers; the
// handshake (runtime preferences, account push, create/resume, subscribe) happens in `open`.

export class ZcodeStructuredSession {
  readonly options = new ZcodeStructuredOptions()
  readonly prompts: ZcodeStructuredPrompts
  readonly turns: ZcodeStructuredTurns
  readonly subagents: ZcodeSubagentRoster
  /** The one child-frame registry: the lane's translator and (04-03) the roster read share it. */
  readonly subagentLinkage = new ZcodeSubagentLinkage()
  lane: ZcodeStructuredLane | null = null
  providerSessionId: string | null = null
  /** The account push ran with credentials during acquire; open skips repeating it. */
  accountPushed = false
  /** The model ids the account push declared; the backend lists only the live selection. */
  declaredModels: readonly { providerId: string; modelId: string }[] = []
  /** A refused account push or a refused Desktop-login exchange, awaiting its one status row;
   *  cleared when the lane publishes it. */
  pendingPushRefusal: ZcodePendingPushRefusal | null = null
  /** The turn id and routed model of the last seen headers ask, for one notice per real switch. */
  private readonly headersAsks = new ZcodeRuntimeHeadersAsks()
  /** The per-connection probe cache; the open-path catalog probe reads it beside the class. */
  readonly capabilities = createZcodeAppServerCapabilityCache()
  /** The live child's `/` skills, probed once after open; undefined keeps the client catalog. */
  commands: AgentSessionSlashCommand[] | undefined = undefined
  /** A dispatch is between admission and its write; Stop and restarts treat it as held. */
  dispatchPending = false
  readonly acquisitionGeneration: string
  closeRequested = false
  failureClose: string | null = null
  journalClosed: string | null = null
  ended = false
  exitObservedAt: number | null = null
  /** Compaction command awaiting its `session_compact_*` outcome. */
  private compactionTurnId: string | null = null
  /** The armed no-delta reply poll's cancel (RESL-02); held until session end tears it down. */
  private noDeltaCancel: (() => void) | null = null
  /** The turn-scoped stall watchdog (row 24, D-03); constructed below, torn down on end/close. */
  private readonly stallWatchdog: ReturnType<typeof createZcodeSessionStallWatchdog>
  /** The live catalog refresh arm (row 18, RESL-08); registered with the process coordinator. */
  private readonly catalogRefresh: ReturnType<typeof createZcodeSessionCatalogRefresh>
  /** Undoes the journal-backpressure → provider-reader coupling installed at open. */
  readingUnbind: (() => void) | null = null
  private readonly early: (() => void)[] = []

  constructor(
    readonly connection: ZcodeAppServerConnection,
    readonly deps: ZcodeStructuredSessionDeps,
    readonly sink: StructuredAgentSessionEventSink
  ) {
    this.acquisitionGeneration = deps.generation
    this.prompts = new ZcodeStructuredPrompts({
      lane: () => this.lane,
      admits: () => !this.ended && this.journalClosed === null && !this.closeRequested,
      respond: (frameId, reply) => connection.respond(frameId, reply)
    })
    this.turns = new ZcodeStructuredTurns({
      connection: () => connection,
      lane: () => this.lane,
      translator: () => this.lane?.translator ?? null,
      agentName: 'ZCode',
      now: deps.now,
      settle: (settlement) => deps.onSettled(settlement),
      restartUnresponsive: () => restartUnresponsiveZcodeRuntime(connection)
    })
    // The roster read is feature-detected through this session's own capability cache; evidence
    // publishes with the session's sink as producer, so rows land in this chat's journal. Its
    // nesting walk shares THE one linkage instance with the lane's translator (04-03).
    this.subagents = createZcodeSubagentRoster({
      connection: () => connection,
      providerSessionId: () => this.providerSessionId,
      capabilities: () => this.capabilities,
      now: deps.now,
      requestTimeoutMs: deps.requestTimeoutMs,
      log: deps.logger,
      ownerOf: this.subagentLinkage.ownerOf,
      publish: (evidence) =>
        deps.onChildWorkEvidence?.(deps.acquire.identity.sessionId, evidence, this.sink)
    })
    // The stall watchdog (row 24, D-03): the real bounds inline at this construction site; the
    // drive compresses time through the module's constructor parameters, never through host deps.
    this.stallWatchdog = createZcodeSessionStallWatchdog({
      bounds: ZCODE_STALL_BOUNDS,
      now: deps.now,
      lane: () => this.lane,
      providerSessionId: () => this.providerSessionId,
      request: (method, params, options) => this.connection.request(method, params, options),
      notifyStop: (sessionId) => this.connection.notify('session/stop', { sessionId }),
      restartUnresponsive: () => restartUnresponsiveZcodeRuntime(connection),
      requestTimeoutMs: () => deps.requestTimeoutMs,
      log: deps.logger
    })
    // The catalog refresh arm (row 18): credential changes and providers patches merge through
    // it; the fallback re-asserts this session's own current model via the normal write path.
    this.catalogRefresh = createZcodeSessionCatalogRefresh({
      connection,
      providerSessionId: () => this.providerSessionId,
      declaredRows: () => this.declaredModels,
      applyRows: (rows) => this.declareModels(rows),
      currentModel: () => this.options.modelId,
      reassertModel: (value) => this.setOption('model', value, deps.requestTimeoutMs),
      isClosing: () => this.ended || this.journalClosed !== null || this.closeRequested,
      log: deps.logger
    })
  }

  /** The open handshake lives in zcode-structured-session-open.ts. */
  open(signal: AbortSignal): ReturnType<typeof openZcodeSession> {
    return openZcodeSession(this, signal)
  }

  /** Routes one connection notification. */
  onNotification(method: string, params: unknown): void {
    this.whenLane(() => {
      const lane = this.lane
      if (!lane) {
        return
      }
      if (method === 'session/event') {
        const record = readRecord(params)
        const type = readString(record?.type)
        if (!type) {
          return
        }
        if (type === 'session.updated') {
          const payload = readRecord(record?.payload)
          const now = this.deps.now()
          if (typeof payload?.mode === 'string') {
            const planEnabled =
              typeof payload.planEnabled === 'boolean'
                ? payload.planEnabled
                : payload.mode === 'plan'
            this.options.adoptMode(payload.mode, planEnabled)
            this.publishOptions()
          }
          const usage = lane.translator.contextUsage(payload?.usage, payload?.contextWindow, now)
          if (usage.length > 0) {
            lane.apply(usage)
          }
        }
        const events = lane.translator.sessionEvent(type, record?.payload, this.deps.now())
        lane.apply(events)
        this.stallWatchdog.observeSessionEvent(type, record?.payload, events)
        this.armNoDeltaReply(lane, type, events)
        return
      }
      if (method === 'state.updated') {
        this.onStateUpdated(params)
        return
      }
      // Telemetry, process samples and hook descriptors are bookkeeping, never chat rows.
      lane.apply(lane.translator.frame(method, params))
    })
  }

  private onStateUpdated(params: unknown): void {
    const record = readRecord(params)
    const patch = readRecord(record?.patch)
    const reason = readString(record?.reason) ?? ''
    if (patch?.model) {
      const model = readRecord(patch.model)
      this.options.adoptAvailability(model?.available, model?.current)
      // The providers-patch arm (row 18): the patch's scopes merge into the declared rows and
      // latch an in-flight refresh; the frame itself stays timeline noise (isNoise untouched).
      this.catalogRefresh.onProvidersPatchFrame(model?.available)
      // Selection reports drift from what actually routes, so the switch notice reads only the
      // outgoing headers ask; this push never touches the notice's last-known model.
      this.publishOptions()
    }
    if (patch?.mode) {
      this.options.adoptMode(readRecord(patch.mode)?.current)
      // Mode-only pushes also change the permission/interaction read; republish without a model.
      this.publishOptions()
    }
    if (this.compactionTurnId && reason.startsWith('session_compact_')) {
      const turnId = this.compactionTurnId
      this.compactionTurnId = null
      this.whenLane(() => {
        this.lane?.apply([
          {
            type: 'turn.end',
            turn: turnId,
            at: this.deps.now(),
            state: 'completed',
            outcome: 'success'
          }
        ])
      })
    }
  }

  /** Routes one server→client request; its answers live in zcode-structured-session-server-request.ts. */
  onServerRequest(method: string, params: unknown, id: number | string): void {
    answerZcodeServerRequest(this, this.headersAsks, method, params, id)
  }

  /** A completed turn that streamed no text polls session/messages for its reply (RESL-02);
   *  fire-and-forget through the lane's apply so the sieve stays in the path. */
  private armNoDeltaReply(
    lane: ZcodeStructuredLane,
    type: string,
    events: ProviderTimelineEvent[]
  ): void {
    const target = zcodeNoDeltaReplyTarget(type, events, lane.translator)
    if (target === null || this.providerSessionId === null) {
      return
    }
    this.noDeltaCancel?.()
    this.noDeltaCancel = pollZcodeNoDeltaReply({
      connection: this.connection,
      providerSessionId: this.providerSessionId,
      ...target,
      emit: (reply) => lane.apply(reply),
      now: this.deps.now,
      log: this.deps.logger
    })
  }

  adoptSnapshotContextWindow(window: number): void {
    this.whenLane(() => {
      this.lane?.apply(this.lane!.translator.contextUsage(null, window, this.deps.now()))
    })
  }

  /** Store the account push's declared models and seed the picker with them. */
  declareModels(models: readonly { providerId: string; modelId: string }[]): void {
    this.declaredModels = models
    this.options.adoptDeclaredModels(models)
  }

  /** Re-seed with the snapshot's own level menu once it arrives. */
  adoptDeclaredModelLevels(levels?: readonly { value: string; label: string }[]): void {
    this.options.adoptDeclaredModels(this.declaredModels, levels)
  }

  /** Writes one option through the session, journaling a model switch the fold never hides. */
  async setOption(
    key: string,
    value: string,
    timeoutMs: number | null
  ): Promise<Record<string, string>> {
    const session = this.providerSessionId
    if (!session) {
      throw new Error('zcode session is not open yet')
    }
    const result = await this.options.write(this.connection, session, key, value, timeoutMs)
    return result
  }

  /** The open handshake's publish entry (open is a free function beside this class). */
  publishOptions(): void {
    this.deps.onEvent({
      type: 'options-reported',
      sessionId: this.deps.acquire.identity.sessionId,
      fence: this.deps.acquire.fence,
      acquisitionGeneration: this.deps.generation,
      reportedOptions: this.options.live(null).current
    })
  }

  /** Frames that arrived before the lane existed replay once it exists. */
  private whenLane(deliver: () => void): void {
    if (this.lane) {
      deliver()
    } else if (this.early.length < 2048) {
      this.early.push(deliver)
    }
  }

  /** Journals a goal change Orca itself made; zcode announces none, so the adapter records it. */
  recordGoalChange(
    change: { kind: 'status'; status: 'active' | 'paused' } | { kind: 'clear' },
    confirmed?: { goal: Record<string, unknown> | null }
  ): void {
    this.whenLane(() => {
      this.lane?.apply(this.lane!.translator.goalChange(change, this.deps.now(), confirmed))
    })
  }

  /** Replays buffered frames after open creates the lane; later frames deliver directly. */
  drainEarly(): void {
    this.early.splice(0).forEach((deliver) => deliver())
  }

  markJournalClosed(reason: string): void {
    this.journalClosed ??= reason
  }

  /** Names the provider turn a running `/compact` command fills once its outcome lands. */
  startCompaction(turnId: string): void {
    this.compactionTurnId = turnId
  }
  cancelCompaction(): void {
    this.compactionTurnId = null
  }

  /** Fresh idle verdict for the host's sweep: held sends and open prompts keep the child. */
  idleConfirmation(): AgentSessionIdleConfirmation {
    return this.turns.heldSends.size > 0 || this.prompts.size > 0 ? 'busy' : 'idle'
  }

  /** Claim this input's still-unsettled send; its echo or teardown ends the pending window. */
  armPendingOutput(input: ZcodeArmPendingOutputInput): (() => boolean) | undefined {
    if (
      this.ended ||
      this.deps.acquire.fence !== input.fence ||
      this.acquisitionGeneration !== input.generation
    ) {
      return undefined
    }
    return () => this.journalClosed === null && this.turns.heldSends.has(input.clientMessageId)
  }

  markEnded(observedAt: number): void {
    this.noDeltaCancel?.()
    this.stallWatchdog.dispose()
    this.catalogRefresh.dispose()
    this.ended = true
    this.exitObservedAt = observedAt
    this.turns.end('zcode app-server exited')
    this.prompts.clear()
    // The session-ended evidence settles live rows before the lane goes (D-02's ordering).
    this.subagents.publishSessionEnded()
    this.lane?.dispose()
  }

  async close(): Promise<boolean> {
    this.closeRequested = true
    this.stallWatchdog.dispose()
    this.readingUnbind?.()
    this.readingUnbind = null
    return this.connection.close()
  }
}

type ZcodeArmPendingOutputInput = { clientMessageId: string; fence: number; generation: string }
