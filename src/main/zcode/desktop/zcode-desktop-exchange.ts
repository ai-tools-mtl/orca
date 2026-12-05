/** The Desktop-login exchange minter: one memory-only session keyed by sha256 of the stripped
 *  login token — single-flight issuance shared by all callers, the cached token served until
 *  refreshAt, transient failures served-or-coded, and every arm a coded outcome result object
 *  (the exchange never throws into a caller). Electron-free (tsx-importable); token material
 *  lives in main-process memory only and never reaches a log line, disk or an error message. */
// Ported from zcode-src (Apache-2.0) packages/shared/src/project-access-token.ts:126-237 (the
// cache: pending registered before the issuing microtask so joiners share one exchange, the
// conservative expiry, the refresh lead with SUBTRACTING jitter, the transient serve-and-defer
// arm, the rejected-fingerprint generation scoping) and project-access-token-client.ts:104-257
// (the session keyed by the stripped login token, the changed-fingerprint drop, the locate flow,
// the only-issue-404 location drop), plus zcode-acp (Apache-2.0) internal/hostsvc/patminter.go
// :157-196 (the coded project_token_* family) and :1115-1132 (the accountScope digest over the
// compact JSON array).
// Locked divergences: locate-only (D-01) — the key list is read and a missing key answers the
// coded key-missing outcome; the port source's key-creation arm is never ported. Memory-only key
// location — the first-party locationStore persistence is not ported (patminter's posture;
// nothing is ever written under ~/.zcode/v2).
// SC3's retry letter is ORCA'S OWN BOUNDED POLICY, recorded per 07-RESEARCH Pitfall P1 —
// "Retry-After honoured up to 1 s" exists in no on-disk port source, and neither port source
// inline-retries (the first-party client issues with a single attempt per pass; its only two
// attempts are the zai business-JWT 401 recovery, dead code on this route per A6). The reading
// was settled by 07-01's checkpoint decision (default option-letter): implement the roadmap
// letter verbatim as Orca's own bounded policy. The bounded policy: at most two exchange passes
// per ensure() call; a second pass runs ONLY on a transient class (network / timeout / 429 /
// 5xx) and only on the cold path — a transient on the refresh path serves the still-valid
// cached token and defers (the port's own posture, no retry); a Retry-After header on a 429/5xx
// reply is honoured only when it names at most 1 s (that delay bounds the second pass); longer
// values are not honoured and the reply falls into the deferred/coded posture. Every element is
// bounded: at most one extra pass, at most 1 s extra latency. The divergence from both port
// sources is deliberate and recorded here.
import { createHash } from 'node:crypto'
import type { ZcodePlanSite } from '../../../shared/agent-accounts/usage-credentials/zcode-plan-sites'
import {
  fetchZcodeCustomerInfo,
  issueZcodeAccessToken,
  listZcodeProjectApiKeys,
  pickPersonalPair,
  projectZcodeExchangeCode,
  selectZcodeApiKeyId,
  validateZcodeAccessTokenReply,
  type ZcodeExchangeFailure,
  type ZcodeExchangeFailureCode,
  type ZcodeExchangeHttpDeps,
  type ZcodeKeyLocation
} from './zcode-desktop-exchange-http'

export type ZcodeDesktopExchangeCode =
  | 'project_token_login_required'
  | 'project_token_project_unavailable'
  | 'project_token_key_missing'
  | 'project_token_disabled'
  | 'project_token_invalid_response'
  | 'project_token_scope_invalidated'
  | ZcodeExchangeFailureCode

export type ZcodeDesktopExchangeOutcome =
  | {
      status: 'ok'
      token: string
      apiKeyId: string
      expiresAt: number
      refreshAt: number
    }
  | { status: 'failed'; code: ZcodeDesktopExchangeCode }

export type ZcodeDesktopExchangeDeps = {
  fetchImpl: ZcodeExchangeHttpDeps['fetchImpl']
  /** D-03: the real resolved runtime version Orca actually launched — never Orca's own. */
  clientVersion: string
  origin?: string
  now?: () => number
  random?: () => number
  /** Fires once, on the first module-level session construction — 07-02's purity probe. */
  onConstruct?: () => void
}

type ZcodeIssuedToken = { token: string; apiKeyId: string; fingerprint: string; expiresAt: number }

type ZcodeExchangeSession = {
  loginFingerprint: string
  keyLocation: ZcodeKeyLocation | null
  value: ZcodeIssuedToken | null
  refreshAt: number | null
  pending: Promise<ZcodeDesktopExchangeOutcome> | null
}

const REFRESH_LEAD_MS = 120_000
const REFRESH_JITTER_MS = 60_000
const REFRESH_RETRY_BACKOFF_MS = 5_000
const RETRY_AFTER_HONOUR_MAX_MS = 1_000
const MAX_EXCHANGE_PASSES = 2

let exchangeDeps: ZcodeDesktopExchangeDeps | null = null
let exchangeSession: ZcodeExchangeSession | null = null
let exchangeConstructed = false

/** Production wiring calls this once at registration (07-02); proofs inject per case. */
export function configureZcodeDesktopExchange(deps: ZcodeDesktopExchangeDeps): void {
  exchangeDeps = deps
}

/** Explicit invalidation: the whole session dies (cached token, key location, pending join).
 *  The reason is a coded token ('logout', 'rejected', …) — never credential material. */
export function invalidateZcodeDesktopExchange(reason: string): void {
  console.warn('[zcode] desktop login exchange invalidated', { reason })
  exchangeSession = null
}

/** The single-flight entry keyed by sha256 of the stripped token. An optional rejected token
 *  fingerprint (an upstream rejection of a previously issued token) clears only the matching
 *  cached generation — the key location and any other generation survive. */
export function ensureZcodeDesktopExchangeToken(
  loginToken: string,
  rejectedTokenFingerprint?: string
): Promise<ZcodeDesktopExchangeOutcome> {
  const deps = exchangeDeps
  if (deps === null) {
    return Promise.resolve({ status: 'failed', code: 'project_token_request_failed' })
  }
  // The port re-strips defensively (project-access-token-client.ts:106) — idempotent for the
  // 06-01 seam's already-stripped value.
  const stripped = loginToken.trim().replace(/^Bearer\s+/i, '')
  if (stripped === '') {
    return Promise.resolve({ status: 'failed', code: 'project_token_login_required' })
  }
  const fingerprint = sha256Hex(stripped)
  const now = deps.now ?? Date.now
  const current = ensureSession(deps, fingerprint)
  // Only the rejected generation dies (project-access-token.ts:148-151).
  if (
    rejectedTokenFingerprint !== undefined &&
    current.value?.fingerprint === rejectedTokenFingerprint
  ) {
    current.value = null
    current.refreshAt = null
  }
  // Joiners share one exchange: the pending is registered before the issuing microtask, so even
  // a synchronous reentry joins instead of issuing again (project-access-token.ts:152, 163-166).
  if (current.pending !== null) {
    return current.pending
  }
  const cached = current.value
  if (
    cached !== null &&
    current.refreshAt !== null &&
    now() < Math.min(current.refreshAt, cached.expiresAt)
  ) {
    return Promise.resolve(servedOutcome(cached, current.refreshAt))
  }
  const startedAt = now()
  const pending = Promise.resolve()
    .then(async (): Promise<ZcodeDesktopExchangeOutcome> => {
      // A changed login fingerprint mid-flight invalidates the old exchange's scope — its
      // result can never be served (project-access-token.ts:167-170).
      if (exchangeSession !== current) {
        return { status: 'failed', code: 'project_token_scope_invalidated' }
      }
      return runExchange(deps, current, stripped, startedAt)
    })
    .catch((): ZcodeDesktopExchangeOutcome => ({
      status: 'failed',
      code: 'project_token_request_failed'
    }))
    .finally(() => {
      if (current.pending === pending) {
        current.pending = null
      }
    })
  current.pending = pending
  return pending
}

function ensureSession(deps: ZcodeDesktopExchangeDeps, fingerprint: string): ZcodeExchangeSession {
  if (exchangeSession !== null && exchangeSession.loginFingerprint === fingerprint) {
    return exchangeSession
  }
  // A changed login fingerprint drops every cached artifact up front (SC3's logout clause).
  const session: ZcodeExchangeSession = {
    loginFingerprint: fingerprint,
    keyLocation: null,
    value: null,
    refreshAt: null,
    pending: null
  }
  exchangeSession = session
  if (!exchangeConstructed) {
    exchangeConstructed = true
    deps.onConstruct?.()
  }
  return session
}

// SC3's bounded policy (see the module header): at most two passes, the second only on a
// transient class and only on the cold path; Retry-After honoured only at most 1 s.
async function runExchange(
  deps: ZcodeDesktopExchangeDeps,
  session: ZcodeExchangeSession,
  loginToken: string,
  startedAt: number
): Promise<ZcodeDesktopExchangeOutcome> {
  let attempts = 1
  const finish = (outcome: ZcodeDesktopExchangeOutcome): ZcodeDesktopExchangeOutcome => {
    logExchange(attempts, outcome.status === 'ok' ? 'ok' : outcome.code)
    return outcome
  }
  for (;;) {
    const result = await exchangeAttempt(deps, session, loginToken, startedAt)
    if (result.kind !== 'transient') {
      return finish(result.kind === 'ok' ? result.outcome : { status: 'failed', code: result.code })
    }
    const served = serveCachedOnTransient(deps, session)
    if (served !== null) {
      logExchange(attempts, 'project_token_refresh_deferred')
      return served
    }
    const code = projectZcodeExchangeCode(result.failure)
    if (attempts >= MAX_EXCHANGE_PASSES) {
      return finish({ status: 'failed', code })
    }
    const retryAfterMs =
      result.failure.transient && result.failure.kind === 'http'
        ? result.failure.retryAfterMs
        : null
    if (retryAfterMs !== null && retryAfterMs > RETRY_AFTER_HONOUR_MAX_MS) {
      return finish({ status: 'failed', code })
    }
    attempts += 1
    if (retryAfterMs !== null && retryAfterMs > 0) {
      await exchangeDelay(retryAfterMs)
    }
  }
}

// One log line per exchange: attempt count and code fields only — never credential material
// (SC3's attempt-count clause).
function logExchange(attempts: number, code: string): void {
  console.info('[zcode] desktop login exchange', { attempts, code })
}

type ZcodePassResult =
  | { kind: 'ok'; outcome: ZcodeDesktopExchangeOutcome }
  | { kind: 'coded'; code: ZcodeDesktopExchangeCode }
  | { kind: 'transient'; failure: ZcodeExchangeFailure }

// One exchange pass: locate (customer info → personal pick → key list) then issue. The cached
// key location skips the locate; only an issue 404 drops it.
async function exchangeAttempt(
  deps: ZcodeDesktopExchangeDeps,
  session: ZcodeExchangeSession,
  loginToken: string,
  startedAt: number
): Promise<ZcodePassResult> {
  let location = session.keyLocation
  if (location === null) {
    const located = await locateKeyLocation(deps, loginToken)
    if (located.status !== 'located') {
      return located.status === 'coded'
        ? { kind: 'coded', code: located.code }
        : { kind: 'transient', failure: located.failure }
    }
    location = located.location
    session.keyLocation = location
  }
  const issued = await issueZcodeAccessToken(deps, loginToken, location)
  if (issued.status === 'not-found') {
    // ONLY the issue 404 drops the cached key location (patminter.go:636-643, 956-962); the
    // next mint re-resolves it.
    session.keyLocation = null
    return { kind: 'coded', code: 'project_token_key_missing' }
  }
  if (issued.status === 'failed') {
    // Only a transient class (network / timeout / 429 / 5xx) may reach the bounded-retry path;
    // every fatal class is coded immediately (SC3's retry-classes clause).
    return issued.failure.transient
      ? { kind: 'transient', failure: issued.failure }
      : { kind: 'coded', code: projectZcodeExchangeCode(issued.failure) }
  }
  const now = deps.now ?? Date.now
  const validated = validateZcodeAccessTokenReply(issued.value, startedAt, now())
  if (!validated.ok) {
    const code = validated.disabled ? 'project_token_disabled' : 'project_token_invalid_response'
    return { kind: 'coded', code }
  }
  const jitter = Math.max(0, Math.min(1, (deps.random ?? Math.random)())) * REFRESH_JITTER_MS
  const refreshAt = validated.expiresAt - REFRESH_LEAD_MS - jitter
  session.value = {
    token: validated.token,
    apiKeyId: location.apiKeyId,
    // The issued token's fingerprint, stored for the rejected-fingerprint comparison.
    fingerprint: sha256Hex(validated.token),
    expiresAt: validated.expiresAt
  }
  session.refreshAt = refreshAt
  return { kind: 'ok', outcome: servedOutcome(session.value, refreshAt) }
}

async function locateKeyLocation(
  deps: ZcodeDesktopExchangeDeps,
  loginToken: string
): Promise<
  | { status: 'located'; location: ZcodeKeyLocation }
  | { status: 'coded'; code: ZcodeDesktopExchangeCode }
  | { status: 'transient'; failure: ZcodeExchangeFailure }
> {
  const customer = await fetchZcodeCustomerInfo(deps, loginToken)
  if (customer.status === 'not-found') {
    // A locate-side 404 never drops a cached key location — only the issue 404 does.
    return { status: 'coded', code: 'project_token_invalid_response' }
  }
  if (customer.status === 'failed') {
    return customer.failure.transient
      ? { status: 'transient', failure: customer.failure }
      : { status: 'coded', code: projectZcodeExchangeCode(customer.failure) }
  }
  const pair = pickPersonalPair(customer.value)
  if (pair === null) {
    return { status: 'coded', code: 'project_token_project_unavailable' }
  }
  const list = await listZcodeProjectApiKeys(deps, loginToken, pair)
  if (list.status === 'not-found') {
    return { status: 'coded', code: 'project_token_invalid_response' }
  }
  if (list.status === 'failed') {
    return list.failure.transient
      ? { status: 'transient', failure: list.failure }
      : { status: 'coded', code: projectZcodeExchangeCode(list.failure) }
  }
  const apiKeyId = selectZcodeApiKeyId(list.value)
  if (apiKeyId === null) {
    // D-01: a missing key is the coded key-missing outcome — never a create POST.
    return { status: 'coded', code: 'project_token_key_missing' }
  }
  return { status: 'located', location: { ...pair, apiKeyId } }
}

function serveCachedOnTransient(
  deps: ZcodeDesktopExchangeDeps,
  session: ZcodeExchangeSession
): ZcodeDesktopExchangeOutcome | null {
  const now = deps.now ?? Date.now
  const value = session.value
  if (value === null || now() >= value.expiresAt) {
    return null
  }
  // Defer the next refresh past the 5 s floor (project-access-token.ts:203-219).
  const refreshAt = Math.min(now() + REFRESH_RETRY_BACKOFF_MS, value.expiresAt)
  session.refreshAt = refreshAt
  return servedOutcome(value, refreshAt)
}

function servedOutcome(value: ZcodeIssuedToken, refreshAt: number): ZcodeDesktopExchangeOutcome {
  return {
    status: 'ok',
    token: value.token,
    apiKeyId: value.apiKeyId,
    expiresAt: value.expiresAt,
    refreshAt
  }
}

function exchangeDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

// patminter.go:1115-1132 — sha256 hex over the COMPACT JSON array; the JWT folds as null when
// absent. Computed only when a caller asks; held in memory only.
export function zcodeDesktopExchangeAccountScope(
  site: ZcodePlanSite,
  loginToken: string,
  zcodeJwt?: string
): string {
  const jwtSlot = zcodeJwt === undefined || zcodeJwt === '' ? null : zcodeJwt
  const payload = JSON.stringify([site, 'individual-coding-plan', null, loginToken, jwtSlot])
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}
