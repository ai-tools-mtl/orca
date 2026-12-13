import {
  agentSessionFailureFact,
  providerDiagnostic,
  type ProviderDiagnostic
} from '../../../../shared/agent-session/failures/agent-session-failure'
import {
  agentSessionFailureWords,
  type AgentJournalDispatchRejection
} from '../../../../shared/agent-session/failures/agent-session-failure-words'
import type { AgentJournalItemIdentity } from '../../../../shared/agent-session/journal/agent-session-journal-identity'
import type { ZcodeAppServerConnection } from '../../../zcode/app-server/zcode-app-server-connection-types'
import type { ZcodeStructuredLane } from '../timeline/zcode-structured-lane'
import type { ZcodeTimelineTranslator } from '../timeline/zcode-timeline-translator'
import { classifyZcodeSendRefusal, ZCODE_SEND_REFUSAL_RECOVERY_WAIT_MS } from './zcode-send-refusal'

// zcode's `session/send` answers acceptance immediately; turns end through events. A send made
// while a turn runs is refused -32010 mid-turn and queued by the backend only post-terminal
// (steer events carry it), so Orca only tracks which of its own sends still await a provider echo.

/** A send accepted by a live session echoes as turn.started almost immediately. A wedged
 *  runtime accepts the send and then never starts the turn (the 2026-12-12 field wedge: the
 *  provider request owns the core's loop, so a queued stop is never processed) — the bound
 *  turns that silence into a rejection and a runtime restart. */
export const ZCODE_SEND_ECHO_BOUND_MS = 20_000

/** The provider's receipt or explicit refusal for one send, as the host's follow-up reads it. */
export type ZcodeSendSettlement =
  | { clientMessageId: string; providerIdentity: AgentJournalItemIdentity }
  | { clientMessageId: string; state: 'unknown'; reason: string }
  | ({ clientMessageId: string; state: 'rejected' } & AgentJournalDispatchRejection)

export type ZcodeTurnsDeps = {
  connection: () => ZcodeAppServerConnection
  lane: () => ZcodeStructuredLane | null
  translator: () => ZcodeTimelineTranslator | null
  agentName: string
  now: () => number
  settle: (settlement: ZcodeSendSettlement) => void
  /** The runtime accepted a send and never started its turn: kill it so the crash-restart arm
   *  reopens the chat (a stop would sit behind the wedged request forever). */
  restartUnresponsive: () => void
}

export class ZcodeStructuredTurns {
  private readonly unsettled = new Set<string>()
  /** Sends mid-recovery awaiting their single retry; each wait is one deferred timeout. */
  private readonly recoveryWaits = new Map<string, ReturnType<typeof setTimeout>>()
  /** Accepted sends awaiting their turn echo; one deferred timeout per send. */
  private readonly echoWaits = new Map<string, ReturnType<typeof setTimeout>>()
  private ended = false

  constructor(private readonly deps: ZcodeTurnsDeps) {}

  get heldSends(): ReadonlySet<string> {
    return this.unsettled
  }

  /** A send is outstanding until a provider echo or a failure names it. */
  dispatch(input: { clientMessageId: string; text: string }): { state: 'admitted' } {
    this.unsettled.add(input.clientMessageId)
    this.armEchoWait(input.clientMessageId)
    this.deps.translator()?.beginSend(input.clientMessageId, input.text)
    const target = this.sendTargetSessionId()
    if (target === null) {
      // The chat never opened — nothing is sent to any session id, empty or otherwise.
      this.rejectSend(
        input.clientMessageId,
        providerDiagnostic('the chat never opened a provider session', 'person')
      )
      return { state: 'admitted' }
    }
    this.sendOnce(input, target, false)
    return { state: 'admitted' }
  }

  /**
   * The resolved send target, or null when the chat never opened: an empty id never
   * reaches the wire.
   */
  private sendTargetSessionId(): string | null {
    const id = this.sessionId()
    return id === '' ? null : id
  }

  private sendOnce(
    input: { clientMessageId: string; text: string },
    target: string,
    recovered: boolean
  ): void {
    void this.deps
      .connection()
      .request('session/send', { sessionId: target, content: input.text })
      .then(
        (result) => {
          if (this.isAccepted(result)) {
            // Delivery proof comes from the turn echo; an accepted answer stays admitted.
            return
          }
          this.rejectUnknown(input.clientMessageId, 'zcode answered the send without accepting it')
        },
        (error: unknown) => {
          const refusal = classifyZcodeSendRefusal(error, { turnOpen: this.turnOpen() })
          if (refusal.kind === 'orphanedTurnLock' && !recovered) {
            // Classified before any settle: the orphaned lock arms the one recovery —
            // a stop on the parent session, one bounded wait, one retry of this send.
            this.deps.connection().notify('session/stop', { sessionId: target })
            this.awaitRetry(input, target)
            return
          }
          if (refusal.kind === 'other' && !recovered) {
            this.rejectUnknown(
              input.clientMessageId,
              error instanceof Error ? error.message : String(error)
            )
            return
          }
          // Guard, repeat-send, and every refusal on the retry: rejected, never retried.
          this.rejectSend(input.clientMessageId, refusal.reason)
        }
      )
  }

  private awaitRetry(input: { clientMessageId: string; text: string }, target: string): void {
    const timer = setTimeout(() => {
      this.recoveryWaits.delete(input.clientMessageId)
      if (this.ended || !this.unsettled.has(input.clientMessageId)) {
        return
      }
      this.sendOnce(input, target, true)
    }, ZCODE_SEND_REFUSAL_RECOVERY_WAIT_MS)
    timer.unref()
    this.recoveryWaits.set(input.clientMessageId, timer)
  }

  /** One deferred timeout per accepted send: the turn echo clears it, a silent runtime fires
   *  the rejection and the restart. */
  private armEchoWait(clientMessageId: string): void {
    this.clearEchoWait(clientMessageId)
    const timer = setTimeout(() => {
      this.echoWaits.delete(clientMessageId)
      if (this.ended || !this.unsettled.has(clientMessageId)) {
        return
      }
      this.rejectSend(
        clientMessageId,
        providerDiagnostic('the session stopped responding; restarting it', 'person')
      )
      this.deps.restartUnresponsive()
    }, ZCODE_SEND_ECHO_BOUND_MS)
    timer.unref()
    this.echoWaits.set(clientMessageId, timer)
  }

  private clearEchoWait(clientMessageId: string): void {
    const timer = this.echoWaits.get(clientMessageId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.echoWaits.delete(clientMessageId)
    }
  }

  private turnOpen(): boolean {
    return this.deps.translator()?.currentTurnKey != null
  }

  private sessionId(): string {
    return this.deps.lane()?.translator.providerSessionId ?? ''
  }

  private isAccepted(result: unknown): boolean {
    return (
      typeof result === 'object' &&
      result !== null &&
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
      (result as { accepted?: unknown }).accepted === true
    )
  }

  /**
   * A provider echo settled this send (input.accepted event). The echo's input message id is the
   * rewind anchor session/messages matches; the turn key is only the fallback spelling.
   */
  accept(
    clientMessageId: string,
    providerTurnId: string | null,
    providerMessageId: string | null
  ): void {
    this.clearEchoWait(clientMessageId)
    if (this.unsettled.delete(clientMessageId)) {
      const sessionId = this.sessionId()
      const turnToken = providerMessageId ?? providerTurnId
      this.deps.settle({
        clientMessageId,
        ...(sessionId && turnToken
          ? {
              providerIdentity: {
                provider: 'zcode' as const,
                sessionId,
                turnId: turnToken
              }
            }
          : { providerIdentity: { provider: 'orca' as const, clientMessageId } })
      })
    }
  }

  private rejectUnknown(clientMessageId: string, reason: string): void {
    this.clearEchoWait(clientMessageId)
    this.deps.translator()?.forgetSend(clientMessageId)
    if (!this.unsettled.delete(clientMessageId)) {
      return
    }
    this.deps.settle({ clientMessageId, state: 'unknown', reason })
  }

  private rejectSend(clientMessageId: string, reason: ProviderDiagnostic | undefined): void {
    this.clearEchoWait(clientMessageId)
    this.deps.translator()?.forgetSend(clientMessageId)
    if (!this.unsettled.delete(clientMessageId)) {
      return
    }
    this.deps.settle({
      clientMessageId,
      state: 'rejected',
      ...agentSessionFailureWords(
        agentSessionFailureFact('providerRejected', { neverReachedAgent: true, detail: reason }),
        { surface: 'rejection', agentName: this.deps.agentName }
      )
    })
  }

  /** Interrupt the running turn; the backend answers with turn.completed/turn.failed events. */
  async stop(): Promise<void> {
    if (this.ended) {
      return
    }
    const target = this.sendTargetSessionId()
    if (target === null) {
      // A chat that never opened has no turn to interrupt; nobody is notified.
      return
    }
    this.deps.connection().notify('session/stop', { sessionId: target })
  }

  /** Teardown: every send still owed reads as delivery unknown, never as sent. */
  end(reason: string): void {
    this.ended = true
    for (const timer of this.recoveryWaits.values()) {
      clearTimeout(timer)
    }
    this.recoveryWaits.clear()
    for (const timer of this.echoWaits.values()) {
      clearTimeout(timer)
    }
    this.echoWaits.clear()
    // Set iteration tolerates deleting the current entry, so no snapshot copy is needed.
    for (const clientMessageId of this.unsettled) {
      this.deps.translator()?.forgetSend(clientMessageId)
      this.unsettled.delete(clientMessageId)
      this.deps.settle({ clientMessageId, state: 'unknown', reason })
    }
  }
}
