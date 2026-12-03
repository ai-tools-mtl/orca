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
