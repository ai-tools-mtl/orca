/** The decrypt-only answer to the zcode runtime's `interaction/requestCredentialCipher` ask. */
import { createDecipheriv, createHash } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  localZcodeDesktopHost,
  zcodeDesktopCredentialsPath,
  type ZcodeDesktopHost,
  type ZcodeDesktopKeyLoader
} from './zcode-desktop-credential-store'
import { resolveZcodeDesktopKeyringKeyReader } from './zcode-desktop-keyring-key'
import { readRecord, readString } from '../structured/catalog/zcode-model-catalog-rows'

// Ported from zcode-acp (Apache-2.0) internal/interact/cipherdecrypt.go — the two operations and
// five decline codes (:51-68), the handler arms (:149-196), decryptOne (:204-277), the enc:v2:os
// blob parse (:279-299), kidFor (:295-299) and the reply union (:305-324). The body's requestId
// echoes params.requestId (responder.go:71-77 digs it out of params); the wire id echo is
// connection.respond's own job. Divergences, all recorded: the KeyLoader seam is Orca's 06-01
// injectable ZcodeDesktopKeyLoader — a coded `{ key } | { failure }` union, never a thrown
// error, so loader detail cannot reach a reply; params parse through a zod strict schema (the
// runtime dictates operation and value; a hostile ask declines coded — Go's unmarshal is lenient
// about unknown keys, this port declines them invalid-value per the phase's V5 mitigation).
// Every arm answers inside the reply union — a decline IS the answer and an unanswered ask
// stalls a 3.18+ turn mid-flight. Decline messages are the port's generic texts: keyring, exec
// and crypto failure detail never rides a reply or a log line, and the plaintext exists only
// inside this call's reply-construction scope (no module state, no logging of values).

const ENC_V2_OS_PREFIX = 'enc:v2:os:'
const KID_HEX_LENGTH = 24
const SEGMENT_COUNT = 3
const KEY_BYTES = 32

export const ZCODE_CREDENTIAL_CIPHER_CODES = {
  opDecrypt: 'decrypt',
  opEncrypt: 'encrypt',
  unsupportedOperation: 'unsupported-operation',
  invalidValue: 'invalid-value',
  keyUnavailable: 'key-unavailable',
  keyMismatch: 'key-mismatch',
  decryptFailed: 'decrypt-failed'
} as const

export type ZcodeCredentialCipherDeclineCode = (typeof ZCODE_CREDENTIAL_CIPHER_CODES)[
  | 'unsupportedOperation'
  | 'invalidValue'
  | 'keyUnavailable'
  | 'keyMismatch'
  | 'decryptFailed']

export type ZcodeCredentialCipherAskAnswer =
  | { requestId: string; result: { ok: true; value: string } }
  | {
      requestId: string
      result: { ok: false; error: { code: ZcodeCredentialCipherDeclineCode; message: string } }
    }

export type ZcodeCredentialCipherAskDeps = {
  loadKey: ZcodeDesktopKeyLoader
}

// The ask params are exactly { requestId, operation, value } (app-server-dialect.md:86) — the
// runtime dictates them, so the strict schema is the input-validation boundary.
const askSchema = lazyZodSchema(() =>
  z
    .object({
      requestId: z.string(),
      operation: z.string(),
      value: z.string()
    })
    .strict()
)

/** The production loader: the 06-01 keyring reader over the real credentials path. */
export function localZcodeCredentialCipherAskDeps(
  host: ZcodeDesktopHost = localZcodeDesktopHost()
): ZcodeCredentialCipherAskDeps {
  const reader = resolveZcodeDesktopKeyringKeyReader()
  if (reader === null) {
    return { loadKey: async () => ({ failure: 'unavailable' }) }
  }
  return { loadKey: () => reader(zcodeDesktopCredentialsPath(host)) }
}

function decline(
  requestId: string,
  code: ZcodeCredentialCipherDeclineCode,
  message: string
): ZcodeCredentialCipherAskAnswer {
  return { requestId, result: { ok: false, error: { code, message } } }
}

// cipherFailure (cipherdecrypt.go:113-119): one decline arm's coded payload — the stable code
// plus a generic message; failure detail never rides the reply.
type CipherFailure = { code: ZcodeCredentialCipherDeclineCode; message: string }

// parseEncV2Os (cipherdecrypt.go:279-299): the enc:v2:os prefix, the kid segment
// (colon-separated), then exactly three dot-separated base64url segments. A malformed shape
// declines invalid-value — never a throw into the chat path.
function parseEncV2Os(
  value: string
): { kid: string; iv: Buffer; authTag: Buffer; ciphertext: Buffer } | CipherFailure {
  const invalid = (message: string): CipherFailure => ({
    code: ZCODE_CREDENTIAL_CIPHER_CODES.invalidValue,
    message
  })
  if (!value.startsWith(ENC_V2_OS_PREFIX)) {
    return invalid('credential value is not an enc:v2:os blob')
  }
  const body = value.slice(ENC_V2_OS_PREFIX.length)
  const kidEnd = body.indexOf(':')
  if (kidEnd === -1 || body.slice(0, kidEnd) === '') {
    return invalid('credential blob carries no kid segment')
  }
  const kid = body.slice(0, kidEnd)
  const segments = body.slice(kidEnd + 1).split('.')
  if (segments.length !== SEGMENT_COUNT) {
    return invalid('credential blob layout is malformed (want iv.tag.ct)')
  }
  const [ivSegment, tagSegment, ciphertextSegment] = segments
  if (ivSegment === '' || tagSegment === '' || ciphertextSegment === '') {
    return invalid('credential blob segments are not base64url')
  }
  try {
    const iv = Buffer.from(ivSegment, 'base64url')
    const authTag = Buffer.from(tagSegment, 'base64url')
    const ciphertext = Buffer.from(ciphertextSegment, 'base64url')
    return { kid, iv, authTag, ciphertext }
  } catch {
    return invalid('credential blob segments are not base64url')
  }
}

/**
 * Answers one `interaction/requestCredentialCipher` ask — decrypt-only (cipherdecrypt.go:149-196).
 * Every arm, success included, answers inside the field-verified reply union; the handler never
 * throws (a decline IS the answer, never a transport failure).
 */
export async function answerZcodeCredentialCipherAsk(
  params: unknown,
  deps: ZcodeCredentialCipherAskDeps = localZcodeCredentialCipherAskDeps()
): Promise<ZcodeCredentialCipherAskAnswer> {
  // The echo dig-out is independent of the params validation (responder.go:71-77 digs
  // params.requestId out once, before Handle runs) — even a malformed-params decline echoes the
  // string requestId when one is present, '' otherwise.
  const malformedEcho = readString(readRecord(params)?.requestId) ?? ''
  const parsed = askSchema.safeParse(params)
  if (!parsed.success) {
    return decline(
      malformedEcho,
      ZCODE_CREDENTIAL_CIPHER_CODES.invalidValue,
      'credential cipher params are malformed'
    )
  }
  const { requestId, operation, value } = parsed.data
  if (operation === ZCODE_CREDENTIAL_CIPHER_CODES.opEncrypt) {
    return decline(
      requestId,
      ZCODE_CREDENTIAL_CIPHER_CODES.unsupportedOperation,
      'operation "encrypt" is not supported: the wrapper decrypts the desktop\'s credential blobs but never encrypts'
    )
  }
  if (operation !== ZCODE_CREDENTIAL_CIPHER_CODES.opDecrypt) {
    return decline(
      requestId,
      ZCODE_CREDENTIAL_CIPHER_CODES.invalidValue,
      'credential cipher operation must be decrypt or encrypt'
    )
  }

  // decryptOne (cipherdecrypt.go:204-277): layout parse → key load → kid verification →
  // AES-256-GCM open. The plaintext is born here and dies in the reply.
  const blob = parseEncV2Os(value)
  if ('code' in blob) {
    return decline(requestId, blob.code, blob.message)
  }
  const lookup = await deps.loadKey()
  if ('failure' in lookup) {
    // The loader's failure detail (exec noise, keyring state) never rides the reply — the
    // generic coded message is the honest degradation arm.
    return decline(
      requestId,
      ZCODE_CREDENTIAL_CIPHER_CODES.keyUnavailable,
      'the credential key is unavailable (keyring locked or missing)'
    )
  }
  const key = lookup.key
  if (key.length !== KEY_BYTES) {
    return decline(
      requestId,
      ZCODE_CREDENTIAL_CIPHER_CODES.keyUnavailable,
      'the credential key has the wrong length'
    )
  }
  // kidFor (cipherdecrypt.go:295-299): the first 24 hex chars of sha256(key), verified BEFORE
  // decrypt — the same derivation the desktop uses to bind a blob to its keyring key.
  const expectedKid = createHash('sha256').update(key).digest('hex').slice(0, KID_HEX_LENGTH)
  if (blob.kid !== expectedKid) {
    return decline(
      requestId,
      ZCODE_CREDENTIAL_CIPHER_CODES.keyMismatch,
      'credential blob kid does not match the keyring key'
    )
  }
  try {
    // Sealed = ct‖tag (the store arm's shape): Node mirrors it through setAuthTag + update(ct).
    const cipher = createDecipheriv('aes-256-gcm', key, blob.iv)
    cipher.setAuthTag(blob.authTag)
    const plaintext = Buffer.concat([cipher.update(blob.ciphertext), cipher.final()]).toString(
      'utf8'
    )
    return { requestId, result: { ok: true, value: plaintext } }
  } catch {
    // The crypto error text is generic, but the decline never echoes it — the auth-failure arm
    // is the coded generic message (hygiene).
    return decline(
      requestId,
      ZCODE_CREDENTIAL_CIPHER_CODES.decryptFailed,
      'credential blob failed AES-256-GCM authentication'
    )
  }
}

// The seam's defensive arm: the handler above never throws, so this only answers an unexpected
// fault — still inside the reply union, still generic, so an ask is never left unanswered.
export const ZCODE_CREDENTIAL_CIPHER_ASK_DEGRADED: ZcodeCredentialCipherAskAnswer = decline(
  '',
  ZCODE_CREDENTIAL_CIPHER_CODES.decryptFailed,
  'credential cipher could not be answered'
)
