#!/usr/bin/env node
// Deterministic stubbed-keyring contract for the Desktop-login chain (06-CONTEXT D-01): imports
// the real chain modules, injects stub key loaders, and asserts decrypt-only behavior, the
// never-plaintext skip, the not-logged-in posture, the read-only guarantee and the journal sieve.
// Synthetic material only, inside a temp dir the script creates and removes — no keyring exec,
// no real store read, no network. Usage: pnpm exec tsx config/scripts/zcode/zcode-credential-contract.mjs [report.json]
// (plain Node type-stripping cannot resolve the chain's extensionless relative imports — the
// 06-05 stub-proof finding; tsx is the repo's established plain-node alternative)
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readZcodeDesktopCredentialEntries } from '../../../src/main/zcode/desktop/zcode-desktop-credential-store.ts'
import {
  ZCODE_CREDENTIAL_CIPHER_CODES,
  answerZcodeCredentialCipherAsk
} from '../../../src/main/zcode/desktop/zcode-credential-cipher-ask.ts'
import {
  ZCODE_JOURNAL_REDACTION_MARKER,
  redactZcodeJournalSecrets
} from '../../../src/main/zcode/desktop/zcode-journal-secret-sieve.ts'
import {
  configureZcodeDesktopExchange,
  ensureZcodeDesktopExchangeToken,
  invalidateZcodeDesktopExchange
} from '../../../src/main/zcode/desktop/zcode-desktop-exchange.ts'
import {
  decodeZcodeBizEnvelope,
  pickPersonalPair,
  selectZcodeApiKeyId,
  validateZcodeAccessTokenReply,
  ZCODE_EXCHANGE_ORIGIN
} from '../../../src/main/zcode/desktop/zcode-desktop-exchange-http.ts'

const reportPath = process.argv[2]
const results = []
function check(family, ok, detail) {
  results.push({ family, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${family}\n     ${detail}`)
}

// Deterministic stub keyring: the same synthetic 32-byte key on every run, never a real one.
const STUB_KEY = createHash('sha256').update('zcode-credential-contract-stub-key').digest()
const stubLoader = async () => ({ key: STUB_KEY })
const HOST = {
  home: '/synthetic-contract-home',
  platform: 'linux',
  username: 'synthetic-user',
  env: {}
}
const LOGIN_VALUE = 'synthetic-desktop-login-value'

// The enc:v2:os layout (cipherdecrypt.go:279-299): enc:v2:os:<kid>:<iv>.<tag>.<ct>, sealed ct‖tag
// mirrored through Node's setAuthTag + update(ct) exactly like the store's decrypt arm.
function encryptV2Os(key, value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()
  const kid = createHash('sha256').update(key).digest('hex').slice(0, 24)
  return `enc:v2:os:${kid}:${iv.toString('base64url')}.${authTag.toString('base64url')}.${ciphertext.toString('base64url')}`
}

function noWriteSnapshot(path) {
  return {
    bytes: readFileSync(path).toString('utf8'),
    mtimeNs: statSync(path, { bigint: true }).mtimeNs.toString()
  }
}

const fixtureDir = mkdtempSync(join(tmpdir(), 'orca-zcode-credential-contract-'))
try {
  const credentialsPath = join(fixtureDir, 'credentials.json')
  const secretBlob = encryptV2Os(STUB_KEY, LOGIN_VALUE)
  writeFileSync(
    credentialsPath,
    JSON.stringify({
      'oauth:zai:access_token': secretBlob,
      'unknown:layout': 'enc:v9:synthetic-unknown-enc-value'
    })
  )
  const before = noWriteSnapshot(credentialsPath)

  // (1) the synthetic v2:os blob decrypts through the store ladder and the cipher handler
  const read = await readZcodeDesktopCredentialEntries({
    credentialsPath,
    loadKey: stubLoader,
    host: HOST
  })
  const answered = await answerZcodeCredentialCipherAsk(
    { requestId: 'r-success', operation: 'decrypt', value: secretBlob },
    { loadKey: stubLoader }
  )
  check(
    'decrypt-round-trip',
    read.status === 'ok' &&
      read.entries['oauth:zai:access_token'] === LOGIN_VALUE &&
      read.counts.v2osOk === 1 &&
      answered.result.ok === true &&
      answered.result.value === LOGIN_VALUE,
    `store status ${read.status}, v2osOk ${read.counts?.v2osOk}, handler ok ${answered.result.ok === true}`
  )

  // (2) a kid-mismatch blob declines key-mismatch through the cipher handler
  const mismatchBlob = encryptV2Os(
    createHash('sha256').update('other-synthetic-key').digest(),
    LOGIN_VALUE
  )
  const mismatch = await answerZcodeCredentialCipherAsk(
    { requestId: 'r-mismatch', operation: 'decrypt', value: mismatchBlob },
    { loadKey: stubLoader }
  )
  check(
    'kid-mismatch-declines',
    mismatch.result.ok === false &&
      mismatch.result.error.code === ZCODE_CREDENTIAL_CIPHER_CODES.keyMismatch,
    `code ${mismatch.result.ok === false ? mismatch.result.error.code : 'unexpected success'}`
  )

  // (3) encrypt declines unsupported-operation; malformed params decline invalid-value
  const encrypt = await answerZcodeCredentialCipherAsk(
    { requestId: 'r-encrypt', operation: 'encrypt', value: 'synthetic' },
    { loadKey: stubLoader }
  )
  const malformedNoValue = await answerZcodeCredentialCipherAsk(
    { requestId: 'r-malformed-1', operation: 'decrypt' },
    { loadKey: stubLoader }
  )
  const malformedExtraKey = await answerZcodeCredentialCipherAsk(
    { requestId: 'r-malformed-2', operation: 'decrypt', value: secretBlob, hostile: true },
    { loadKey: stubLoader }
  )
  check(
    'encrypt-and-malformed-decline',
    encrypt.result.ok === false &&
      encrypt.result.error.code === ZCODE_CREDENTIAL_CIPHER_CODES.unsupportedOperation &&
      malformedNoValue.result.ok === false &&
      malformedNoValue.result.error.code === ZCODE_CREDENTIAL_CIPHER_CODES.invalidValue &&
      malformedExtraKey.result.ok === false &&
      malformedExtraKey.result.error.code === ZCODE_CREDENTIAL_CIPHER_CODES.invalidValue,
    `encrypt ${encrypt.result.ok === false ? encrypt.result.error.code : 'unexpected success'}, malformed ${malformedNoValue.result.ok === false && malformedExtraKey.result.ok === false ? ZCODE_CREDENTIAL_CIPHER_CODES.invalidValue : 'unexpected'}`
  )

  // (4) a loader that fails declines key-unavailable; the failure detail never rides the reply
  const locked = await answerZcodeCredentialCipherAsk(
    { requestId: 'r-locked', operation: 'decrypt', value: secretBlob },
    { loadKey: async () => ({ failure: 'synthetic-keyring-locked' }) }
  )
  check(
    'key-unavailable-declines',
    locked.result.ok === false &&
      locked.result.error.code === ZCODE_CREDENTIAL_CIPHER_CODES.keyUnavailable &&
      !JSON.stringify(locked).includes('synthetic-keyring-locked'),
    `code ${locked.result.ok === false ? locked.result.error.code : 'unexpected success'}, detail echo ${JSON.stringify(locked).includes('synthetic-keyring-locked')}`
  )

  // (5) an unknown enc: prefix is SKIPPED, never surfaced as plaintext (the never-plaintext rule)
  check(
    'unknown-enc-skipped',
    read.status === 'ok' &&
      read.counts.unknownEncSkipped === 1 &&
      !('unknown:layout' in read.entries) &&
      !JSON.stringify(read.entries).includes('enc:v9'),
    `unknownEncSkipped ${read.status === 'ok' ? read.counts.unknownEncSkipped : 'n/a'}`
  )

  // (6) a missing store file resolves to the not-logged-in posture, not an error
  const absent = await readZcodeDesktopCredentialEntries({
    credentialsPath: join(fixtureDir, 'missing.json'),
    loadKey: stubLoader,
    host: HOST
  })
  check('missing-store-absent', absent.status === 'absent', `status ${absent.status}`)

  // (7) the no-write assertion: the synthetic store's bytes and mtime are unchanged throughout
  const after = noWriteSnapshot(credentialsPath)
  check(
    'no-write',
    after.bytes === before.bytes && after.mtimeNs === before.mtimeNs,
    `bytes equal ${after.bytes === before.bytes}, mtimeNs equal ${after.mtimeNs === before.mtimeNs}`
  )

  // (8) the sieve assertion: a synthetic token-bearing event maps to the redaction marker,
  // and a clean event passes unchanged
  const TOKEN = 'synthetic-journal-token-0123456789abcdef'
  const events = [
    { type: 'activity', text: `Bearer ${TOKEN}` },
    { type: 'activity', text: 'clean synthetic row' }
  ]
  const redacted = redactZcodeJournalSecrets(events)
  check(
    'sieve-redacts',
    redacted[0].text === `Bearer ${ZCODE_JOURNAL_REDACTION_MARKER}` &&
      redacted[1].text === 'clean synthetic row' &&
      !JSON.stringify(redacted).includes(TOKEN),
    `redacted ${redacted[0].text === `Bearer ${ZCODE_JOURNAL_REDACTION_MARKER}`}, clean untouched ${redacted[1].text === 'clean synthetic row'}`
  )

  // ---- (9)-(15) the Desktop-login exchange families (07-01): the REAL minter + transport over
  // an injected stub fetch — no socket is ever opened, so the exchange cannot reach any network
  // (SC4: the only automated exercise of the exchange is stubbed and network-free). Synthetic
  // material only; the module-level session is reset per family by distinct synthetic tokens.
  const EX_CLIENT_VERSION = '4.1.2-contract'
  const EX_BASE = 1_700_000_000_000
  const EX_ISSUE_DATA = {
    accessToken: 'synthetic-contract-issued-token-0123456789abcdef',
    tokenType: 'Bearer',
    expiresIn: 3600,
    expiresAt: EX_BASE / 1000 + 7200
  }
  const EX_CUSTOMER = {
    organizations: [
      {
        organizationId: 'org-c1',
        organizationName: '默认机构',
        projects: [
          { projectId: 'proj-team-c', projectType: '2' },
          { projectId: 'proj-c1', projectName: '默认项目', projectType: '1' }
        ]
      }
    ]
  }
  const EX_KEYS = [
    { name: 'other-key', apiKey: 'x1' },
    { name: 'zcode-api-key', apiKey: 'key-id-c7' }
  ]
  const EX_BODY = `{"clientType":"zcode","clientVersion":${JSON.stringify(EX_CLIENT_VERSION)}}`
  let exScript = []
  const exRequests = []
  let exNow = EX_BASE
  const stubExchangeFetch = async (url, init) => {
    exRequests.push({
      method: init.method,
      url,
      authorization: init.headers.Authorization,
      body: typeof init.body === 'string' ? init.body : ''
    })
    const respond = exScript.shift()
    if (respond === undefined) {
      return new Response(JSON.stringify({ code: 599, data: { marker: 'unscripted' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      })
    }
    return respond()
  }
  const exEnvelope = (code, data) => () =>
    new Response(JSON.stringify({ code, data }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  const exStatus =
    (status, headers = {}) =>
    () =>
      new Response(JSON.stringify({ code: status, data: { marker: `upstream-${status}` } }), {
        status,
        headers: { 'content-type': 'application/json', ...headers }
      })
  const exHappy = (data) => {
    exScript.push(exEnvelope(200, EX_CUSTOMER))
    exScript.push(exEnvelope('0', EX_KEYS))
    exScript.push(exEnvelope(200, data))
  }
  const exReset = () => {
    exScript = []
    exRequests.length = 0
    exNow = EX_BASE
  }
  configureZcodeDesktopExchange({
    fetchImpl: stubExchangeFetch,
    clientVersion: EX_CLIENT_VERSION,
    origin: 'https://stub.exchange.invalid',
    now: () => exNow,
    random: () => 0.25
  })
  const outcomeCode = (outcome) => (outcome.status === 'failed' ? outcome.code : 'unexpected-ok')

  // (9) the three calls carried the pinned auth forms, paths and byte-exact body; the key list
  // answered with the STRING success form '0' (the envelope's string arm)
  exReset()
  exHappy(EX_ISSUE_DATA)
  const exT1 = await ensureZcodeDesktopExchangeToken('ex-login-token-1')
  const [c1, c2, c3] = exRequests
  check(
    'exchange-auth-form-split',
    exT1.status === 'ok' &&
      exRequests.length === 3 &&
      c1.method === 'GET' &&
      c1.url === 'https://stub.exchange.invalid/api/biz/customer/getCustomerInfo' &&
      c1.authorization === 'ex-login-token-1' &&
      c2.url ===
        'https://stub.exchange.invalid/api/biz/v1/organization/org-c1/projects/proj-c1/api_keys' &&
      c2.authorization === 'Bearer ex-login-token-1' &&
      c3.method === 'POST' &&
      c3.url ===
        'https://stub.exchange.invalid/api/biz/v1/organization/org-c1/projects/proj-c1/api_keys/key-id-c7/access_tokens' &&
      c3.authorization === 'Bearer ex-login-token-1' &&
      c3.body === EX_BODY,
    `ok ${exT1.status === 'ok'}, raw ${c1.authorization === 'ex-login-token-1'}, bearer ${c2.authorization === 'Bearer ex-login-token-1'}, issue ${c3.authorization === 'Bearer ex-login-token-1' && c3.body === EX_BODY}`
  )

  // (10) the envelope decode: success 200|0|"200"|"0" numeric-or-string, strict numeric 404,
  // everything else refused
  check(
    'exchange-envelope-forms',
    decodeZcodeBizEnvelope({ code: 200, data: 1 }).status === 'ok' &&
      decodeZcodeBizEnvelope({ code: 0, data: 1 }).status === 'ok' &&
      decodeZcodeBizEnvelope({ code: '200', data: 1 }).status === 'ok' &&
      decodeZcodeBizEnvelope({ code: '0', data: 1 }).status === 'ok' &&
      decodeZcodeBizEnvelope({ code: 404, data: null }).status === 'not-found' &&
      decodeZcodeBizEnvelope({ code: '404', data: null }).status === 'refused' &&
      decodeZcodeBizEnvelope({ code: 12345, data: null }).status === 'refused' &&
      decodeZcodeBizEnvelope(42).status === 'refused' &&
      ZCODE_EXCHANGE_ORIGIN === 'https://api.z.ai',
    `forms ${['200', 0, '200', '0'].every((code) => decodeZcodeBizEnvelope({ code, data: 1 }).status === 'ok')}, 404 ${decodeZcodeBizEnvelope({ code: 404 }).status === 'not-found'}, refused ${decodeZcodeBizEnvelope({ code: 9999 }).status === 'refused'}, origin ${ZCODE_EXCHANGE_ORIGIN}`
  )

  // (11) the reply-validation guards, the conservative expiry, and the locate helpers
  const goodReply = { accessToken: ' tok ', tokenType: 'Bearer', expiresIn: 100, expiresAt: 200 }
  check(
    'exchange-validation-guards',
    validateZcodeAccessTokenReply(goodReply, 100, 100).ok === true &&
      validateZcodeAccessTokenReply(goodReply, 100, 100).token === 'tok' &&
      validateZcodeAccessTokenReply(goodReply, 100, 100).expiresAt === 100_100 &&
      validateZcodeAccessTokenReply({ ...goodReply, tokenType: 'bearer' }, 100, 100).ok === false &&
      validateZcodeAccessTokenReply({ ...goodReply, expiresIn: 0 }, 100, 100).ok === false &&
      validateZcodeAccessTokenReply({ ...goodReply, expiresAt: 10 }, 100, 100).expiresAt ===
        10_000 &&
      validateZcodeAccessTokenReply({ ...goodReply, enable: false }, 100, 100).disabled === true &&
      validateZcodeAccessTokenReply({ ...goodReply, accessToken: '   ' }, 100, 100).ok === false &&
      selectZcodeApiKeyId(EX_KEYS) === 'key-id-c7' &&
      selectZcodeApiKeyId([{ name: 'other', apiKey: 'x' }]) === null &&
      pickPersonalPair(EX_CUSTOMER)?.projectId === 'proj-c1' &&
      pickPersonalPair({ organizations: [] }) === null,
    `happy ${validateZcodeAccessTokenReply(goodReply, 100, 100).ok === true}, wrong-type ${validateZcodeAccessTokenReply({ ...goodReply, tokenType: 'bearer' }, 100, 100).ok === false}, disabled ${validateZcodeAccessTokenReply({ ...goodReply, enable: false }, 100, 100).disabled === true}, select ${selectZcodeApiKeyId(EX_KEYS) === 'key-id-c7'}, pick ${pickPersonalPair(EX_CUSTOMER)?.projectId === 'proj-c1'}`
  )

  // (12) single flight (two concurrent callers, exactly one issue request) and the exact
  // refresh-lead math on a fixed clock + fixed random (jitter 0.25*60s subtracts)
  invalidateZcodeDesktopExchange('contract-family')
  exReset()
  exHappy(EX_ISSUE_DATA)
  const beforeFlight = exRequests.length
  const [j1, j2] = await Promise.all([
    ensureZcodeDesktopExchangeToken('ex-login-token-2'),
    ensureZcodeDesktopExchangeToken('ex-login-token-2')
  ])
  const expectedRefreshAt = EX_BASE + 3_600_000 - 120_000 - 0.25 * 60_000
  check(
    'exchange-single-flight-refresh',
    j1.status === 'ok' &&
      j2.status === 'ok' &&
      j1.token === j2.token &&
      exRequests.length - beforeFlight === 3 &&
      j1.expiresAt === EX_BASE + 3_600_000 &&
      j1.refreshAt === expectedRefreshAt,
    `joined ${j1.token === j2.token}, requests ${exRequests.length - beforeFlight} (want 3), expiresAt ${j1.expiresAt === EX_BASE + 3_600_000}, refreshAt ${j1.refreshAt} (want ${expectedRefreshAt})`
  )

  // (13) the cached token serves with zero requests; past refreshAt (EX_BASE+3_465_000) the
  // pass re-issues and the cached key location skips the locate
  const beforeCached = exRequests.length
  const cached = await ensureZcodeDesktopExchangeToken('ex-login-token-2')
  const afterCached = exRequests.length
  exNow = EX_BASE + 3_470_000
  exScript.push(exEnvelope(200, EX_ISSUE_DATA))
  const refreshed = await ensureZcodeDesktopExchangeToken('ex-login-token-2')
  check(
    'exchange-cached-and-refresh',
    cached.status === 'ok' &&
      afterCached === beforeCached &&
      refreshed.status === 'ok' &&
      exRequests.length - afterCached === 1 &&
      exRequests.at(-1).url.endsWith('/access_tokens'),
    `cached ${afterCached === beforeCached}, refresh requests ${exRequests.length - afterCached} (want 1, issue only)`
  )

  // (14) ONLY an issue 404 drops the cached key location; a locate 404 is coded invalid_response
  exReset()
  exHappy(EX_ISSUE_DATA)
  await ensureZcodeDesktopExchangeToken('ex-login-token-3')
  const afterLocate = exRequests.length
  exNow = EX_BASE + 3_470_000
  exScript.push(exStatus(404))
  const dropped = await ensureZcodeDesktopExchangeToken('ex-login-token-3')
  exHappy({ ...EX_ISSUE_DATA, accessToken: 'ex-tok-3b' })
  const relocated = await ensureZcodeDesktopExchangeToken('ex-login-token-3')
  const relocatedCount = exRequests.length
  exReset()
  exScript.push(exStatus(404))
  const locate404 = await ensureZcodeDesktopExchangeToken('ex-login-token-4')
  check(
    'exchange-404-location-rule',
    dropped.status === 'failed' &&
      dropped.code === 'project_token_key_missing' &&
      relocated.status === 'ok' &&
      relocatedCount - afterLocate === 4 &&
      locate404.status === 'failed' &&
      locate404.code === 'project_token_invalid_response',
    `issue404 ${outcomeCode(dropped)}, relocated ${relocated.status === 'ok'} (+${relocatedCount - afterLocate} requests), locate404 ${outcomeCode(locate404)}`
  )

  // (15) SC3's bounded policy: a transient 429 on the cold path gets exactly one second pass
  // (Retry-After 0.2 s honoured as the delay); a 5 s hint is NOT honoured (immediate coded
  // outcome, no second pass, no multiplied traffic)
  exReset()
  exScript.push(exStatus(429, { 'retry-after': '0.2' }))
  exHappy(EX_ISSUE_DATA)
  const retryStart = performance.now()
  const retried = await ensureZcodeDesktopExchangeToken('ex-login-token-5')
  const retriedElapsed = performance.now() - retryStart
  const retriedRequests = exRequests.length
  exReset()
  exScript.push(exStatus(429, { 'retry-after': '5' }))
  const clamped = await ensureZcodeDesktopExchangeToken('ex-login-token-6')
  check(
    'exchange-retry-policy',
    retried.status === 'ok' &&
      retriedRequests === 4 &&
      retriedElapsed >= 190 &&
      clamped.status === 'failed' &&
      clamped.code === 'project_token_http_429' &&
      exRequests.length === 1,
    `retried ok ${retried.status === 'ok'} with ${retriedRequests} requests in ${Math.round(retriedElapsed)}ms (want 4, >=190), clamp ${outcomeCode(clamped)} with ${exRequests.length} request (want 1)`
  )

  // (16) the never-create posture over the module SOURCES and every recorded request: the
  // create-arm body field exists nowhere, the transport has exactly one POST shape, and no
  // POST ever targeted the api_keys collection URL
  exReset()
  exHappy(EX_ISSUE_DATA)
  await ensureZcodeDesktopExchangeToken('ex-login-token-7')
  const exSourceUrl = new URL(
    '../../../src/main/zcode/desktop/zcode-desktop-exchange.ts',
    import.meta.url
  )
  const exHttpSourceUrl = new URL(
    '../../../src/main/zcode/desktop/zcode-desktop-exchange-http.ts',
    import.meta.url
  )
  const exSource = readFileSync(exSourceUrl, 'utf8')
  const exHttpSource = readFileSync(exHttpSourceUrl, 'utf8')
  const exPosts = exRequests.filter((record) => record.method === 'POST')
  check(
    'exchange-never-create',
    !exSource.includes('usageScene') &&
      !exHttpSource.includes('usageScene') &&
      (exHttpSource.match(/method: 'POST'/g) ?? []).length === 1 &&
      exPosts.length > 0 &&
      exPosts.every((record) => record.url.endsWith('/access_tokens')),
    `body field absent ${!exSource.includes('usageScene') && !exHttpSource.includes('usageScene')}, one POST shape ${(exHttpSource.match(/method: 'POST'/g) ?? []).length === 1}, POSTs ${exPosts.length} all access_tokens ${exPosts.every((record) => record.url.endsWith('/access_tokens'))}`
  )
} finally {
  rmSync(fixtureDir, { recursive: true, force: true })
}

const failed = results.filter((result) => !result.ok)
console.log(`${results.length - failed.length}/${results.length} contract families pass`)
if (reportPath) {
  writeFileSync(
    reportPath,
    `${JSON.stringify({ checkedAt: new Date().toISOString(), results }, null, 2)}\n`
  )
}
process.exitCode = failed.length > 0 ? 1 : 0
