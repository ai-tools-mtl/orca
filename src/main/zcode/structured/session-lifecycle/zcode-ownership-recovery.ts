// The bounded deferred ownership recovery (WINDOWS id 25, WR-01): a crash relaunch's re-acquire
// can be refused with agent_session_ownership_unknown while the dead owner's probe still answers
// indeterminate. This one state machine re-runs the chat's own acquire at a fixed cadence, never
// consuming a crash-window slot, and reports the outcome the coordinator maps. No I/O beyond the
// caller's run and one deferred wait per retry.

export type ZcodeOwnershipRecoveryPolicy = {
  /** Tries in total, including the immediate first one. */
  attempts: number
  /** The deferred wait between two tries. */
  delayMs: number
}

export const ZCODE_OWNERSHIP_RECOVERY_POLICY: ZcodeOwnershipRecoveryPolicy = {
  attempts: 4,
  delayMs: 5_000
}

export type ZcodeOwnershipRecoveryOutcome =
  | { state: 'recovered'; tries: number }
  | { state: 'failed'; error: Error; tries: number }
  | { state: 'exhausted'; error: Error; tries: number; waitedMs: number }
  | { state: 'cancelled'; tries: number }

export type ZcodeOwnershipRecoveryInput = {
  run: () => Promise<void>
  /** Which refusals the deferred loop owns; any other rejection fails at once. */
  isOwnershipRefusal?: (error: Error) => boolean
  /** Checked before every try: a closed chat or aborted acquire stops the recovery. */
  isCancelled?: () => boolean
  policy?: ZcodeOwnershipRecoveryPolicy
  wait?: (delayMs: number) => Promise<void>
  onRetry?: (retry: { tryNumber: number; attempts: number; delayMs: number; error: Error }) => void
}

/** The exhaustion verdict the coordinator maps to the one coded ended event. */
export class ZcodeOwnershipRecoveryExhaustedError extends Error {
  constructor(
    readonly attempts: number,
    readonly waitedMs: number,
    readonly lastError: Error
  ) {
    super(
      `agent_session_ownership_unknown after ${attempts} restart attempts in ${Math.round(waitedMs / 1_000)}s`
    )
    this.name = 'ZcodeOwnershipRecoveryExhaustedError'
  }
}

export function isZcodeOwnershipRefusal(error: Error): boolean {
  return error.message.includes('agent_session_ownership_unknown')
}

function waitDeferred(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    // One unref'd timeout: a pending recovery never keeps the app alive at quit.
    setTimeout(resolve, delayMs).unref()
  })
}

export async function recoverZcodeOwnership(
  input: ZcodeOwnershipRecoveryInput
): Promise<ZcodeOwnershipRecoveryOutcome> {
  const policy = input.policy ?? ZCODE_OWNERSHIP_RECOVERY_POLICY
  const isOwnershipRefusal = input.isOwnershipRefusal ?? isZcodeOwnershipRefusal
  const wait = input.wait ?? waitDeferred
  const isCancelled = input.isCancelled ?? (() => false)
  let tries = 0
  let waitedMs = 0
  for (;;) {
    if (isCancelled()) {
      return { state: 'cancelled', tries }
    }
    tries += 1
    try {
      await input.run()
      return { state: 'recovered', tries }
    } catch (rejection) {
      const error = rejection instanceof Error ? rejection : new Error(String(rejection))
      if (!isOwnershipRefusal(error)) {
        return { state: 'failed', error, tries }
      }
      if (tries >= policy.attempts) {
        return { state: 'exhausted', error, tries, waitedMs }
      }
      input.onRetry?.({
        tryNumber: tries,
        attempts: policy.attempts,
        delayMs: policy.delayMs,
        error
      })
      await wait(policy.delayMs)
      waitedMs += policy.delayMs
    }
  }
}
