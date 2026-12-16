/** The Desktop-login exchange transport: the three api.z.ai calls, the {code,data} envelope
 *  decode, the short-lived-token reply validation and the fixed-code failure classification.
 *  Electron-free (tsx-importable); the injectable fetch keeps the origin and the proxy stack at
 *  the wiring site. Upstream replies are untrusted input — statuses, fixed codes and one bounded
 *  timing hint are the only surfaces; an upstream message, URL or body text never propagates. */
// Ported from zcode-src (Apache-2.0) packages/shared/src/project-access-token-client.ts:214-224
// (the access-tokens POST and its byte-exact body), :259-356 (the locate calls and the
// raw-vs-Bearer auth split), :238-253 with project-access-token.ts:100-113 (the fixed-code
// projection), and project-access-token.ts:10-37, 176-201 (the reply guards, conservative
// expiry), plus zcode-acp (Apache-2.0) internal/hostsvc/patminter.go:148-150 (paths), :17-19
// (the RAW Authorization on getCustomerInfo — a Bearer there is misjudged as login-invalid),
// :1059-1063, 1176-1202 (the pseudo-envelope 404, the envelope success set, the strict numeric
// 404 check) and :983-1031 (the reply guards).
// Locate-only (D-01): the key list is read; the port source's key-creation arm is never ported —
// a missing key is the coded key-missing outcome. The Retry-After parse on 429/5xx replies has
// no on-disk port source (SC3's letter, 07-RESEARCH Pitfall P1) — Orca's own bounded policy.
import { readRecord, readString } from '../structured/catalog/zcode-model-catalog-rows'

export const ZCODE_EXCHANGE_ORIGIN = 'https://api.z.ai'

const CUSTOMER_INFO_PATH = '/api/biz/customer/getCustomerInfo'
const KEY_LIST_PATH = '/api/biz/v1/organization'
const ACCESS_TOKENS_SUFFIX = '/access_tokens'
const REQUEST_TIMEOUT_MS = 15_000
const ZCODE_API_KEY_NAME = 'zcode-api-key'

export type ZcodeExchangeFetch = (url: string, init: RequestInit) => Promise<Response>

export type ZcodeExchangeHttpDeps = {
  /** Production wiring injects Electron net.fetch (proxy-aware); probes inject a stub. */
  fetchImpl: ZcodeExchangeFetch
  /** Defaults to ZCODE_EXCHANGE_ORIGIN; proofs point this at a local stub origin. */
  origin?: string
  /** D-03: the real resolved runtime version Orca actually launched — never Orca's own. */
  clientVersion: string
}

export type ZcodeKeyLocationPair = { organizationId: string; projectId: string }
export type ZcodeKeyLocation = ZcodeKeyLocationPair & { apiKeyId: string }

// Transient = network / timeout / 429 / 5xx; everything else is fatal. Only the fixed-code
// projection below may surface a failure (project-access-token-client.ts:238-239 — upstream
// error bodies may carry credentials).
export type ZcodeExchangeFailure =
  | { readonly transient: true; readonly kind: 'network' }
  | { readonly transient: true; readonly kind: 'timeout' }
  | {
      readonly transient: true
      readonly kind: 'http'
      readonly status: number
      readonly retryAfterMs: number | null
    }
  | { readonly transient: false; readonly kind: 'http'; readonly status: number }
  | { readonly transient: false; readonly kind: 'refused' }

export type ZcodeExchangeFailureCode =
  | 'project_token_invalid_response'
  | 'project_token_network_error'
  | 'project_token_timeout'
  | 'project_token_request_failed'
  | `project_token_http_${number}`

export type ZcodeExchangeCall<T> =
  | { status: 'ok'; value: T }
  | { status: 'not-found' }
  | { status: 'failed'; failure: ZcodeExchangeFailure }

export type ZcodeBizEnvelopeDecode =
  | { status: 'ok'; data: unknown }
  | { status: 'not-found' }
  | { status: 'refused' }

// The {code,data} envelope: success is 200|0|"200"|"0" (numeric or string), an HTTP 404 arrives
// pre-rendered as the pseudo envelope {code: 404} and decodes as the strict numeric 404, and any
// other envelope (including a non-success business code) is refused.
export function decodeZcodeBizEnvelope(raw: unknown): ZcodeBizEnvelopeDecode {
  const envelope = readRecord(raw)
  if (envelope === null || !('code' in envelope)) {
    return { status: 'refused' }
  }
  const code = envelope.code
  if (code === 200 || code === 0 || code === '200' || code === '0') {
    return { status: 'ok', data: envelope.data }
  }
  if (code === 404) {
    return { status: 'not-found' }
  }
  return { status: 'refused' }
}

// Statuses are not credentials; an out-of-range value falls back to the uncategorized code
// (project-access-token.ts:100-113).
export function projectZcodeExchangeCode(failure: ZcodeExchangeFailure): ZcodeExchangeFailureCode {
  if (failure.kind === 'network') {
    return 'project_token_network_error'
  }
  if (failure.kind === 'timeout') {
    return 'project_token_timeout'
  }
  if (failure.kind === 'refused') {
    return 'project_token_invalid_response'
  }
  if (Number.isInteger(failure.status) && failure.status >= 100 && failure.status <= 599) {
    return `project_token_http_${failure.status}`
  }
  return 'project_token_request_failed'
}

type ZcodeExchangeReply =
  | { ok: true; envelope: unknown; retryAfterMs: number | null }
  | { ok: false; failure: ZcodeExchangeFailure }

// A Retry-After in seconds is parsed for the 429/5xx arms only; a non-numeric (HTTP-date) or
// negative value answers null. The minter honours the hint only when it names at most 1 s.
function parseRetryAfterMs(response: Response): number | null {
  const header = response.headers.get('retry-after')
  const seconds = header === null ? Number.NaN : Number(header.trim())
  if (!Number.isFinite(seconds) || seconds < 0) {
    return null
  }
  return Math.round(seconds * 1000)
}

// Request-security posture on every call (STACK.md:125 first-party posture): no redirect
// following (a hostile endpoint must not collect the credential), no cross-origin ride-along,
// one 15 s bound per call.
async function exchangeFetch(
  deps: ZcodeExchangeHttpDeps,
  url: string,
  init: { method: 'GET' | 'POST'; body?: string },
  authorization: string
): Promise<ZcodeExchangeReply> {
  let response: Response
  try {
    response = await deps.fetchImpl(url, {
      method: init.method,
      headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(init.body !== undefined ? { body: init.body } : {})
    })
  } catch (error) {
    const name = error instanceof Error ? error.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { ok: false, failure: { transient: true, kind: 'timeout' } }
    }
    return { ok: false, failure: { transient: true, kind: 'network' } }
  }
  if (response.status === 429 || (response.status >= 500 && response.status < 600)) {
    return {
      ok: false,
      failure: {
        transient: true,
        kind: 'http',
        status: response.status,
        retryAfterMs: parseRetryAfterMs(response)
      }
    }
  }
  if (response.status === 404) {
    // HTTP 404 renders as the pseudo envelope {code: 404} so one decode covers both forms
    // (patminter.go:1059-1063).
    return { ok: true, envelope: { code: 404 }, retryAfterMs: null }
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, failure: { transient: false, kind: 'http', status: response.status } }
  }
  let envelope: unknown
  try {
    envelope = await response.json()
  } catch {
    return { ok: false, failure: { transient: false, kind: 'refused' } }
  }
  return { ok: true, envelope, retryAfterMs: null }
}

function exchangeOrigin(deps: ZcodeExchangeHttpDeps): string {
  return deps.origin ?? ZCODE_EXCHANGE_ORIGIN
}

export function zcodeKeyListUrl(origin: string, location: ZcodeKeyLocationPair): string {
  return `${origin}${KEY_LIST_PATH}/${encodeURIComponent(location.organizationId)}/projects/${encodeURIComponent(location.projectId)}/api_keys`
}

function decodeCallReply<T>(
  reply: ZcodeExchangeReply,
  readValue: (data: unknown) => T | null
): ZcodeExchangeCall<T> {
  if (!reply.ok) {
    return { status: 'failed', failure: reply.failure }
  }
  const decoded = decodeZcodeBizEnvelope(reply.envelope)
  if (decoded.status === 'not-found') {
    return { status: 'not-found' }
  }
  if (decoded.status === 'refused') {
    return { status: 'failed', failure: { transient: false, kind: 'refused' } }
  }
  const value = readValue(decoded.data)
  if (value === null) {
    return { status: 'failed', failure: { transient: false, kind: 'refused' } }
  }
  return { status: 'ok', value }
}

// getCustomerInfo carries the RAW login token in Authorization — NO Bearer (patminter.go:17-19:
// a Bearer here is misjudged as login-invalid). The split is load-bearing.
export async function fetchZcodeCustomerInfo(
  deps: ZcodeExchangeHttpDeps,
  loginToken: string
): Promise<ZcodeExchangeCall<unknown>> {
  const reply = await exchangeFetch(
    deps,
    `${exchangeOrigin(deps)}${CUSTOMER_INFO_PATH}`,
    { method: 'GET' },
    loginToken
  )
  return decodeCallReply(reply, (data) => (readRecord(data) === null ? null : data))
}

export async function listZcodeProjectApiKeys(
  deps: ZcodeExchangeHttpDeps,
  loginToken: string,
  location: ZcodeKeyLocationPair
): Promise<ZcodeExchangeCall<unknown[]>> {
  const reply = await exchangeFetch(
    deps,
    zcodeKeyListUrl(exchangeOrigin(deps), location),
    { method: 'GET' },
    `Bearer ${loginToken}`
  )
  return decodeCallReply(reply, (data) => (Array.isArray(data) ? data : null))
}

export async function issueZcodeAccessToken(
  deps: ZcodeExchangeHttpDeps,
  loginToken: string,
  location: ZcodeKeyLocation
): Promise<ZcodeExchangeCall<unknown>> {
  const url = `${zcodeKeyListUrl(exchangeOrigin(deps), location)}/${encodeURIComponent(location.apiKeyId)}${ACCESS_TOKENS_SUFFIX}`
  // patminter.go:947 — the body is byte-exact with clientType first, clientVersion second.
  const body = `{"clientType":"zcode","clientVersion":${JSON.stringify(deps.clientVersion)}}`
  const reply = await exchangeFetch(deps, url, { method: 'POST', body }, `Bearer ${loginToken}`)
  return decodeCallReply(reply, (data) => (readRecord(data) === null ? null : data))
}

export type ZcodeAccessTokenValidation =
  | { ok: true; token: string; expiresAt: number }
  | { ok: false; disabled: boolean }

// The reply guards (patminter.go:983-1031 + project-access-token.ts:10-37, 176-201): non-empty
// trimmed accessToken, tokenType exactly Bearer, finite positive expiresIn/expiresAt,
// enable !== false (absent = enabled); conservative expiry min(expiresAtSec*1000,
// startedAt+expiresIn*1000) — network time never extends validity; a dead expiry is the
// invalid-response arm, never a partial serve.
export function validateZcodeAccessTokenReply(
  data: unknown,
  startedAtMs: number,
  nowMs: number
): ZcodeAccessTokenValidation {
  const invalid = (): ZcodeAccessTokenValidation => ({ ok: false, disabled: false })
  const reply = readRecord(data)
  if (reply === null) {
    return invalid()
  }
  if (reply.enable === false) {
    return { ok: false, disabled: true }
  }
  const accessToken = typeof reply.accessToken === 'string' ? reply.accessToken.trim() : ''
  if (accessToken === '') {
    return invalid()
  }
  if (reply.tokenType !== 'Bearer') {
    return invalid()
  }
  const expiresIn = readPositiveNumber(reply.expiresIn)
  const expiresAtSec = readPositiveNumber(reply.expiresAt)
  if (expiresIn === null || expiresAtSec === null) {
    return invalid()
  }
  const expiresAt = Math.min(expiresAtSec * 1000, startedAtMs + expiresIn * 1000)
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
    return invalid()
  }
  return { ok: true, token: accessToken, expiresAt }
}

function readPositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

// Key selection by exact name (patminter.go:64, 888-897); the id field is `apiKey`.
export function selectZcodeApiKeyId(listData: unknown[]): string | null {
  for (const entry of listData) {
    const record = readRecord(entry)
    if (record?.name !== ZCODE_API_KEY_NAME) {
      continue
    }
    const apiKey = typeof record.apiKey === 'string' ? record.apiKey.trim() : ''
    return apiKey === '' ? null : apiKey
  }
  return null
}

const DEFAULT_ORGANIZATION_NAME = '默认机构'
const DEFAULT_PROJECT_NAME = '默认项目'
const TEAM_PROJECT_TYPE = '2'

// Personal pick (patminter.go:713-840): personal orgs have a non-empty organizationId; team-typed
// projects (String(projectType ?? '').trim() === '2') are excluded; orgs left with no projects
// are skipped; preference 默认机构 then first, 默认项目 then first; no candidates is the coded
// unavailable outcome.
export function pickPersonalPair(customerData: unknown): ZcodeKeyLocationPair | null {
  const data = readRecord(customerData)
  const rawOrganizations = Array.isArray(data?.organizations) ? data.organizations : []
  const personal: {
    organizationId: string
    organizationName: string | null
    projects: { projectId: string; projectName: string | null }[]
  }[] = []
  for (const rawOrg of rawOrganizations) {
    const org = readRecord(rawOrg)
    const organizationId = readString(org?.organizationId)?.trim() ?? null
    if (organizationId === null) {
      continue
    }
    const rawProjects = Array.isArray(org?.projects) ? org.projects : []
    const projects: { projectId: string; projectName: string | null }[] = []
    for (const rawProject of rawProjects) {
      const project = readRecord(rawProject)
      const projectId = readString(project?.projectId)?.trim() ?? null
      if (projectId === null) {
        continue
      }
      if (String(project?.projectType ?? '').trim() === TEAM_PROJECT_TYPE) {
        continue
      }
      projects.push({ projectId, projectName: readString(project?.projectName) })
    }
    if (projects.length > 0) {
      personal.push({
        organizationId,
        organizationName: readString(org?.organizationName),
        projects
      })
    }
  }
  const preferred = personal.find((candidate) =>
    candidate.organizationName?.includes(DEFAULT_ORGANIZATION_NAME)
  )
  const org = preferred ?? personal[0]
  if (org === undefined) {
    return null
  }
  const preferredProject = org.projects.find((candidate) =>
    candidate.projectName?.includes(DEFAULT_PROJECT_NAME)
  )
  const project = preferredProject ?? org.projects[0]
  if (project === undefined) {
    return null
  }
  if (preferred === undefined && personal.length > 1) {
    // One warn listing ids only (patminter.go:823-840 posture) — never names or values.
    console.warn('[zcode] desktop login exchange: no default-org match', {
      candidates: personal.length,
      organizationId: org.organizationId,
      projectId: project.projectId
    })
  }
  return { organizationId: org.organizationId, projectId: project.projectId }
}
