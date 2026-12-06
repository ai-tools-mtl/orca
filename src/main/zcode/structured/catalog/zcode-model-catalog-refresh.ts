import type { ZcodeAppServerConnection } from '../../app-server/zcode-app-server-connection-types'
import { mergeZcodeCatalogModelRows, readRecord, readString } from './zcode-model-catalog-rows'

// The live catalog refresh (row 18, RESL-08; acpfront/catalogrefresh.go semantics ported).
//
// The merge rule: a fresh read-back or providers patch scoped to one provider merges by
// provider id (mergeZcodeCatalogModelRows) — a provider-scoped reply never replaces the
// catalog; an entry it explicitly marks unavailable is the only thing removed.
//
// A-R8-1 (serialization): ONE in-flight refresh per process — the coordinator runs at most
// one fan-out pass at a time; triggers landing while a pass runs coalesce into exactly one
// next pass; no recurring retry after a failed pass, the next trigger retries. A hostile
// settings write storm therefore cannot fabricate more than one queued pass (T-08-21).
//
// The fallback: when a refresh attempt latches no providers patch (the registry did not
// answer), the open session issues ONE live `session/setModel` for its current model as the
// binding fallback; the outcome (answered or coded refusal) is recorded in the result, never
// thrown into the notification path. A refresh while the session is closing is dropped.
//
// Detection is per-response shape only (the evidence rule C2): no branch anywhere keys on a
// runtime version. The providers-patch read parses a `state.updated` frame narrowly — the
// frame stays timeline noise (zcode-timeline-translator's isNoise classification unchanged).
// Outcomes carry reasons, never credential material (T-08-24).

/** How long one refresh attempt waits for the registry's providers patch before falling back. */
export const ZCODE_CATALOG_PATCH_LATCH_WAIT_MS = 5_000

/** The bounded registry read when a caller passes no requestTimeoutMs (the connection's 30 s
 *  request convention); an unbounded pass would park the coordinator forever. */
export const ZCODE_CATALOG_REFRESH_REQUEST_TIMEOUT_MS = 30_000

/** The pass's own bound for one attempt's re-assert: the host's request timeout when it supplies
 *  one, else the seam default — the pass's finally frees the coordinator's inFlight, so no leg
 *  of an attempt may wait on a wedged child forever. */
function zcodeCatalogAttemptTimeoutMs(deps: ZcodeCatalogRefreshSessionDeps): number {
  return deps.requestTimeoutMs?.() ?? ZCODE_CATALOG_REFRESH_REQUEST_TIMEOUT_MS
}

export type ZcodeCatalogRefreshTrigger = 'credential-change'

export type ZcodeCatalogRefreshResult = {
  trigger: ZcodeCatalogRefreshTrigger
  ran: boolean
  /** Why nothing ran: the session was closing or had no provider session id. */
  reason?: 'closing-session' | 'no-session'
  /** Whether a providers patch latched during this attempt (the registry answered). */
  patchLatched: boolean
  /** The provider ids the latched patch scoped. */
  patchScopes?: string[]
  /** The `provider/refreshRegistry` outcome: `answered`, `not-requested`, or `refused:<detail>`. */
  registry: string
  /** The fallback arm: exactly one live setModel per no-patch attempt, outcome recorded
   *  (`answered`, `no-current-model`, or `refused:<detail>`). */
  fallback?: {
    issued: boolean
    model: string | null
    outcome: string
  }
}

export type ZcodeProviderCatalogReply = {
  providerId: string
  modelIds: readonly string[]
  unavailableModelIds: readonly string[]
}

/**
 * The narrow providers-patch read: the provider scopes a `state.updated` `patch.model.available`
 * array names, each entry's model id a "still valid" name for its provider. The wire carries no
 * explicit unavailability marker today, so `unavailableModelIds` stays empty here — the merge
 * contract still owns explicit removal, proven at the contract-drive edge. Parsing never
 * promotes the frame out of the timeline noise class.
 */
export function readZcodeProvidersPatchScope(available: unknown): ZcodeProviderCatalogReply[] {
  const entries = Array.isArray(available) ? available : []
  const scopes = new Map<string, string[]>()
  for (const entry of entries) {
    const ref = readRecord(readRecord(entry)?.ref)
    const providerId = readString(ref?.providerId)
    const modelId = readString(ref?.modelId)
    if (!providerId || !modelId) {
      continue
    }
    const named = scopes.get(providerId) ?? []
    if (!named.includes(modelId)) {
      named.push(modelId)
    }
    scopes.set(providerId, named)
  }
  return [...scopes.entries()].map(([providerId, modelIds]) => ({
    providerId,
    modelIds,
    unavailableModelIds: []
  }))
}

/** One open session's refresh arm: the session gates, rows and the setModel re-assert. */
export type ZcodeCatalogRefreshSessionDeps = {
  connection: Pick<ZcodeAppServerConnection, 'request'>
  providerSessionId: () => string | null
  declaredRows: () => readonly { providerId: string; modelId: string }[]
  applyRows: (rows: readonly { providerId: string; modelId: string }[]) => void
  currentModel: () => string | null
  /** One live setModel re-assert of the binding; refusal throws (recorded, never propagated).
   *  The arm bounds the wait itself — a wedged child records as the refusal, never a parked pass. */
  reassertModel: (value: string) => Promise<unknown>
  isClosing: () => boolean
  requestTimeoutMs?: () => number | null
  /** Defaults to ZCODE_CATALOG_PATCH_LATCH_WAIT_MS; a contract drive compresses it. */
  patchLatchWaitMs?: () => number
  log?: { warn(message: string, fields?: Record<string, unknown>): void }
  /** Defaults to the process singleton; a contract drive injects its own coordinator. */
  coordinator?: ZcodeCatalogRefreshCoordinator
}

export type ZcodeCatalogRefreshSessionArm = {
  /** The patch arm: merge the patch's scopes into the declared rows; latch an in-flight run. */
  onProvidersPatchFrame(available: unknown): ZcodeProviderCatalogReply[]
  /** Cancels a pending latch wait and unregisters from the process coordinator. */
  dispose(): void
  /** Drives/diagnostics: run this arm's refresh attempt now (the coordinator's per-arm body). */
  runAttempt(trigger: ZcodeCatalogRefreshTrigger): Promise<ZcodeCatalogRefreshResult>
}

type RegisteredArm = {
  arm: ZcodeCatalogRefreshSessionArm
  log?: ZcodeCatalogRefreshSessionDeps['log']
}

/** The per-process coordinator: one in-flight fan-out pass, later triggers coalesce (A-R8-1). */
export type ZcodeCatalogRefreshCoordinator = {
  noteCredentialChange(): void
  register(arm: ZcodeCatalogRefreshSessionArm, log?: ZcodeCatalogRefreshSessionDeps['log']): void
  unregister(arm: ZcodeCatalogRefreshSessionArm): void
  runCount(): number
}

export function createZcodeCatalogRefreshCoordinator(): ZcodeCatalogRefreshCoordinator {
  const arms = new Set<RegisteredArm>()
  let inFlight = false
  let scheduled = false
  let nextOwed = false
  let runs = 0
  const runPass = async (): Promise<void> => {
    runs += 1
    for (const entry of arms) {
      try {
        await entry.arm.runAttempt('credential-change')
      } catch (error) {
        entry.log?.warn('zcode catalog refresh attempt faulted', {
          detail: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }
  const schedule = (): void => {
    if (inFlight) {
      nextOwed = true
      return
    }
    if (scheduled) {
      return
    }
    scheduled = true
    // Deliberately ref'd: a scheduled pass must run even if the triggering call was the last
    // live work in the tick (a 0 ms hop never meaningfully delays exit).
    setTimeout(() => {
      scheduled = false
      inFlight = true
      void runPass()
        .catch(() => undefined)
        .finally(() => {
          inFlight = false
          if (nextOwed) {
            nextOwed = false
            schedule()
          }
        })
    }, 0)
  }
  return {
    noteCredentialChange: schedule,
    register: (arm, log) => arms.add({ arm, log }),
    unregister: (arm) => {
      for (const entry of arms) {
        if (entry.arm === arm) {
          arms.delete(entry)
        }
      }
    },
    runCount: () => runs
  }
}

/** The process singleton the credential-change surfaces notify (the D-15-style closed seam). */
export const zcodeCatalogRefreshCoordinator = createZcodeCatalogRefreshCoordinator()

/** The credential-change trigger the saved-key write/clear, the site change and the first
 *  exchange resolution call; invalidates the catalog and schedules one coalesced refresh. */
export function noteZcodeCatalogCredentialChange(): void {
  zcodeCatalogRefreshCoordinator.noteCredentialChange()
}

/** Build one session's refresh arm and register it with the process coordinator. */
export function createZcodeSessionCatalogRefresh(
  deps: ZcodeCatalogRefreshSessionDeps
): ZcodeCatalogRefreshSessionArm {
  const coordinator = deps.coordinator ?? zcodeCatalogRefreshCoordinator
  let latchRelease: ((replies: ZcodeProviderCatalogReply[]) => void) | null = null
  const runFallbackAttempt = async (
    trigger: ZcodeCatalogRefreshTrigger,
    registry: ZcodeCatalogRefreshResult['registry']
  ): Promise<ZcodeCatalogRefreshResult> => {
    const model = deps.currentModel()
    if (!model) {
      return {
        trigger,
        ran: true,
        patchLatched: false,
        registry,
        fallback: { issued: false, model: null, outcome: 'no-current-model' }
      }
    }
    const boundMs = zcodeCatalogAttemptTimeoutMs(deps)
    let reassertTimer: ReturnType<typeof setTimeout> | null = null
    try {
      // The re-assert rides one deferred timeout of the pass's own (cleared-or-fires-once): a
      // wedged child records as the fallback's coded refusal and the pass's finally frees the
      // coordinator — the orphan write settles ignored (the refresh already happened; the
      // re-assert is best-effort).
      await Promise.race([
        deps.reassertModel(model),
        new Promise<never>((_, rejectWait) => {
          reassertTimer = setTimeout(
            () => rejectWait(new Error(`zcode setModel re-assert exceeded ${boundMs}ms`)),
            boundMs
          )
        })
      ])
      return {
        trigger,
        ran: true,
        patchLatched: false,
        registry,
        fallback: { issued: true, model, outcome: 'answered' }
      }
    } catch (error) {
      deps.log?.warn('zcode catalog refresh fallback setModel was refused', {
        model,
        detail: error instanceof Error ? error.message : String(error)
      })
      return {
        trigger,
        ran: true,
        patchLatched: false,
        registry,
        fallback: {
          issued: true,
          model,
          outcome: `refused:${error instanceof Error ? error.message : String(error)}`
        }
      }
    } finally {
      if (reassertTimer !== null) {
        clearTimeout(reassertTimer)
        reassertTimer = null
      }
    }
  }
  const arm: ZcodeCatalogRefreshSessionArm = {
    onProvidersPatchFrame(available) {
      const replies = readZcodeProvidersPatchScope(available)
      for (const reply of replies) {
        deps.applyRows(mergeZcodeCatalogModelRows(deps.declaredRows(), reply))
      }
      if (replies.length > 0) {
        latchRelease?.(replies)
        latchRelease = null
      }
      return replies
    },
    dispose() {
      latchRelease?.([])
      latchRelease = null
      coordinator.unregister(arm)
    },
    async runAttempt(trigger) {
      if (deps.isClosing()) {
        return {
          trigger,
          ran: false,
          reason: 'closing-session',
          patchLatched: false,
          registry: 'not-requested'
        }
      }
      if (deps.providerSessionId() === null) {
        return {
          trigger,
          ran: false,
          reason: 'no-session',
          patchLatched: false,
          registry: 'not-requested'
        }
      }
      // The latch is armed before the registry request: a patch landing at any point of the
      // attempt (the runtime's own state.updated push after refreshRegistry) releases it.
      let releaseWait: ((replies: ZcodeProviderCatalogReply[] | null) => void) | null = null
      const latchWait = new Promise<ZcodeProviderCatalogReply[] | null>((resolveWait) => {
        // One deferred timeout, cleared-or-fires-once; deliberately ref'd so an in-flight
        // refresh keeps the process alive until the attempt resolves (bounded, never a repeat).
        const timer = setTimeout(
          () => resolveWait(null),
          deps.patchLatchWaitMs?.() ?? ZCODE_CATALOG_PATCH_LATCH_WAIT_MS
        )
        releaseWait = (replies) => {
          clearTimeout(timer)
          resolveWait(replies)
        }
      })
      latchRelease = (found) => releaseWait?.(found)
      const registry = await deps.connection
        .request(
          'provider/refreshRegistry',
          {},
          {
            timeoutMs: deps.requestTimeoutMs?.() ?? ZCODE_CATALOG_REFRESH_REQUEST_TIMEOUT_MS
          }
        )
        .then(() => 'answered' as const)
        .catch(
          (error: unknown) => `refused:${error instanceof Error ? error.message : String(error)}`
        )
      const latchedReplies = await latchWait
      releaseWait = null
      latchRelease = null
      if (deps.isClosing()) {
        return { trigger, ran: false, reason: 'closing-session', patchLatched: false, registry }
      }
      if (latchedReplies !== null && latchedReplies.length > 0) {
        return {
          trigger,
          ran: true,
          patchLatched: true,
          patchScopes: latchedReplies.map((reply) => reply.providerId),
          registry
        }
      }
      return runFallbackAttempt(trigger, registry)
    }
  }
  coordinator.register(arm, deps.log)
  return arm
}
