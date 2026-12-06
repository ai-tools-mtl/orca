import {
  providerDiagnostic,
  type ProviderDiagnostic
} from '../../../../shared/agent-session/failures/agent-session-failure'
import { isZcodeAppServerRequestError } from '../../../zcode/app-server/zcode-app-server-errors'

/**
 * The refusals behind `session/send`'s one shared `-32010`, told apart BEFORE any settle
 * (04-CONTEXT D-03 — the blind retry is the hazard). Shapes of record
 * (frames/20-refusal-shapes.jsonl, plan 04-01): the mid-turn repeat send refuses `-32010`
 * with data ABSENT and the message "A prompt is already running for this session" — the
 * message spelling is the discriminator when no reasonCode rides the data. The read-only
 * child guard refuses with `reasonCode: "guard.subagentReadOnly"` and the message
 * "Subagent sessions are read-only" — verified-from-source (zcode server-operations.ts
 * :2025-2033), never wire-observed: a child session id refuses `-32004` "runtimeNotReady"
 * before the guard can fire.
 */

/** The one bounded wait the orphan recovery arms after its stop (RESL-01: at most 5 s). */
export const ZCODE_SEND_REFUSAL_RECOVERY_WAIT_MS = 5_000

/** Only the orphaned lock arms the recovery; every other class settles without a retry. */
export type ZcodeSendRefusal =
  | { kind: 'readOnlyChildGuard'; reason: ProviderDiagnostic | undefined }
  | { kind: 'orphanedTurnLock'; reason: ProviderDiagnostic | undefined }
  | { kind: 'repeatSend'; reason: ProviderDiagnostic | undefined }
  | { kind: 'other'; reason: ProviderDiagnostic | undefined }

const GUARD_REASON_CODE = 'guard.subagentReadOnly'
const GUARD_MESSAGE = 'Subagent sessions are read-only'
const PROMPT_LOCK_MESSAGE = 'A prompt is already running for this session'

/**
 * A send refusal classified by sub-reason. The read prefers the error's data reasonCode,
 * falling back to the captured message spellings; an unreadable error is class other —
 * never guessed into a recoverable class.
 */
export function classifyZcodeSendRefusal(
  error: unknown,
  input: { turnOpen: boolean }
): ZcodeSendRefusal {
  if (!isZcodeAppServerRequestError(error)) {
    return {
      kind: 'other',
      reason: personReason(error instanceof Error ? error.message : String(error))
    }
  }
  const reasonCode = readReasonCode(error.data)
  if (reasonCode === GUARD_REASON_CODE) {
    return {
      kind: 'readOnlyChildGuard',
      reason: personReason(error.message) ?? personReason(GUARD_MESSAGE)
    }
  }
  if (error.code !== -32010 || reasonCode !== null) {
    // Any other code (the captured -32004 runtimeNotReady among them) and any unrecognized
    // sub-reason settle on their own terms — none of them is recoverable.
    return { kind: 'other', reason: personReason(error.message) }
  }
  if (error.message === GUARD_MESSAGE) {
    return { kind: 'readOnlyChildGuard', reason: personReason(error.message) }
  }
  if (error.message !== PROMPT_LOCK_MESSAGE) {
    // A -32010 spelling off the record is none of the three known refusals.
    return { kind: 'other', reason: personReason(error.message) }
  }
  // The captured prompt-lock refusal: whose turn holds the lock is the caller's own fact.
  return input.turnOpen
    ? { kind: 'repeatSend', reason: personReason(error.message) }
    : { kind: 'orphanedTurnLock', reason: personReason(error.message) }
}

function personReason(text: string): ProviderDiagnostic | undefined {
  return providerDiagnostic(text, 'person')
}

function readReasonCode(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) {
    return null
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames own the refusal data shape.
  const value = (data as { reasonCode?: unknown }).reasonCode
  return typeof value === 'string' && value.trim() ? value : null
}
