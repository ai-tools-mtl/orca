import type { ZcodeAppServerConnection } from '../../app-server/zcode-app-server-connection-types'
import type { pushZcodeAccountConfig } from '../credentials/zcode-account-config-push'

// The boot race: a backend accepts nothing until its storage boots, and it announces readiness
// no other way than accepting a request. The account push (its acceptance is the proof; a
// standalone-account refusal is final) and the runtime's first server→client ask both end the
// wait inside the budget a blind sleep used to burn.

const STORAGE_READY_TIMEOUT_MS = 15_000
const STORAGE_READY_RETRY_INTERVAL_MS = 1_000

/** Each push attempt's own bound inside the readiness budget. */
export const STORAGE_READY_ATTEMPT_TIMEOUT_MS = 2_000

export type ZcodeAccountPushProbe = Awaited<ReturnType<typeof pushZcodeAccountConfig>>

export async function awaitStorageReady(
  connection: ZcodeAppServerConnection,
  whenServerAsks: Promise<void>,
  push: () => Promise<ZcodeAccountPushProbe>,
  signal: AbortSignal | undefined
): Promise<ZcodeAccountPushProbe> {
  const deadline = Date.now() + STORAGE_READY_TIMEOUT_MS
  const noProbe: ZcodeAccountPushProbe = {
    pushed: false,
    refusedStandaloneAccount: false,
    refusedUnsupported: false,
    attempted: false,
    declaredModels: []
  }
  for (;;) {
    signal?.throwIfAborted()
    if (connection.closed) {
      return noProbe
    }
    const startedAt = Date.now()
    const outcome = await Promise.race([
      push().then((probe) => ({ kind: 'push' as const, probe })),
      whenServerAsks.then(() => ({ kind: 'asked' }) as const)
    ])
    if (outcome.kind === 'asked') {
      // The runtime takes requests now; one final push settles the account verdict.
      return await push()
    }
    if (outcome.probe.pushed || outcome.probe.refusedStandaloneAccount) {
      return outcome.probe
    }
    if (Date.now() >= deadline) {
      return outcome.probe
    }
    await delay(Math.max(0, startedAt + STORAGE_READY_RETRY_INTERVAL_MS - Date.now()), signal)
  }
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolveDelay()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}
