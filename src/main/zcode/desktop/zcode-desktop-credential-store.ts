/** Read-only dispatch ladder over the ZCode Desktop credentials.json — decrypt in memory, never write. */
import { createDecipheriv, createHash } from 'node:crypto'
import { homedir, platform, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { readNodeFileSyncWithinLimit } from '../../../shared/file-content/node-bounded-file-reader'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { ZcodeDesktopKeyLookup } from './zcode-desktop-keyring-key'

// Ported from zcode-acp (Apache-2.0) internal/interact/credstore.go:134-215 (the dispatch
// ladder: absent store = not-logged-in, v2:os/v1 decrypt, unknown enc: prefix SKIPPED — never
// plaintext — plaintext passes, per-entry isolation) and internal/interact/cipherdecrypt.go:279-299
// (the enc:v2:os blob layout, kidFor). The bounded read, zod record schema, host DI and typed
// outcome union follow zcode-v2-plan-credentials.ts (whose :52-76 enc:v1 arm is copied verbatim).
// Recorded conscious exception (06-01 plan, D-11): main-process sync fs through the shipped
// bounded reader — this module copies the zcode-v2-plan-credentials.ts precedent rather than
// inventing a parallel async reader; the 4 MiB cap and regularFileOnly guard are the untrusted-
// file constraint's intent.
const ENC_V2_OS_PREFIX = 'enc:v2:os:'
const ENC_V1_PREFIX = 'enc:v1:'
const ENC_PREFIX = 'enc:'
const KID_HEX_LENGTH = 24
const SEGMENT_COUNT = 3
const IV_BYTES = 12
const AUTH_TAG_BYTES = 16
const MAX_DESKTOP_FILE_BYTES = 4 * 1024 * 1024

const credentialSchema = lazyZodSchema(() => z.record(z.string(), z.string()))

export type ZcodeDesktopHost = {
  home: string
  platform: string
  username: string
  env: NodeJS.ProcessEnv
}

export function localZcodeDesktopHost(): ZcodeDesktopHost {
  let username = 'unknown'
  try {
    username = userInfo().username
  } catch {
    // Upstream uses the same fallback in sandboxed hosts.
  }
  return { home: homedir(), platform: platform(), username, env: process.env }
}

// zcode-v2-plan-credentials.ts:44-49 userPath — the Desktop owns the same v2 data dir.
function userPath(value: string, home: string): string {
  if (value === '~') {
    return home
  }
  return value.startsWith('~/') ? join(home, value.slice(2)) : resolve(value)
}

function zcodeDesktopV2Dir(host: ZcodeDesktopHost): string {
  const base = userPath(host.env.ZCODE_DATA_BASE_DIR ?? host.home, host.home)
  return join(base, '.zcode', 'v2')
}

export function zcodeDesktopCredentialsPath(
  host: ZcodeDesktopHost = localZcodeDesktopHost()
): string {
  return join(zcodeDesktopV2Dir(host), 'credentials.json')
}

export function zcodeDesktopSettingPath(host: ZcodeDesktopHost = localZcodeDesktopHost()): string {
  return join(zcodeDesktopV2Dir(host), 'setting.json')
}

export type ZcodeDesktopKeyLoader = () => Promise<ZcodeDesktopKeyLookup>

export type ZcodeDesktopCredentialCounts = {
  total: number
  v2osOk: number
  v2osSkipped: number
  v1Ok: number
  v1Skipped: number
  unknownEncSkipped: number
  plaintextPassed: number
}

export type ZcodeDesktopCredentialRead =
  | { status: 'absent' | 'unavailable' | 'error' }
  | { status: 'ok'; entries: Record<string, string>; counts: ZcodeDesktopCredentialCounts }

// The enc:v2:os blob (cipherdecrypt.go:279-299): enc:v2:os:<kid>:<iv>.<tag>.<ct> — kid
// colon-separated, then exactly three dot-separated base64url segments, iv 12B, GCM tag 16B;
// kid = first 24 hex of sha256(key), verified BEFORE decrypt; sealed = ct‖tag, which Node
// mirrors through setAuthTag + update(ct) like the in-repo v1 arm.
function decryptV2Os(value: string, key: Buffer): string {
  const body = value.slice(ENC_V2_OS_PREFIX.length)
  const kidEnd = body.indexOf(':')
  if (kidEnd === -1) {
    throw new Error('Invalid credential')
  }
  const kid = body.slice(0, kidEnd)
  const segments = body.slice(kidEnd + 1).split('.')
  const [ivSegment, tagSegment, ciphertextSegment] = segments
  if (segments.length !== SEGMENT_COUNT || !ivSegment || !tagSegment || !ciphertextSegment) {
    throw new Error('Invalid credential')
  }
  const iv = Buffer.from(ivSegment, 'base64url')
  const authTag = Buffer.from(tagSegment, 'base64url')
  const ciphertext = Buffer.from(ciphertextSegment, 'base64url')
  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES || ciphertext.length === 0) {
    throw new Error('Invalid credential')
  }
  const expectedKid = createHash('sha256').update(key).digest('hex').slice(0, KID_HEX_LENGTH)
  if (kid !== expectedKid) {
    throw new Error('Invalid credential')
  }
  const cipher = createDecipheriv('aes-256-gcm', key, iv)
  cipher.setAuthTag(authTag)
  return Buffer.concat([cipher.update(ciphertext), cipher.final()]).toString('utf8')
}

// Read-only enc:v1 compatibility with ZCode 29628c9 credential-cipher.ts
// (zcode-v2-plan-credentials.ts:52-76, copied verbatim over the desktop host).
function decryptV1(value: string, host: ZcodeDesktopHost): string {
  if (!value.startsWith(ENC_V1_PREFIX)) {
    throw new Error('Invalid credential')
  }
  const parts = value.slice(ENC_V1_PREFIX.length).split('.')
  const [nonce, tag, ciphertext] = parts
  if (parts.length !== 3 || !nonce || !tag || !ciphertext) {
    throw new Error('Invalid credential')
  }
  const iv = Buffer.from(nonce, 'base64url')
  const authTag = Buffer.from(tag, 'base64url')
  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new Error('Invalid credential')
  }
  const secret =
    host.env.ZCODE_CREDENTIAL_SECRET?.trim() ||
    `zcode-credential-fallback:${host.platform}:${host.home}:${host.username}`
  const key = createHash('sha256').update(secret).digest()
  const cipher = createDecipheriv('aes-256-gcm', key, iv)
  cipher.setAuthTag(authTag)
  return Buffer.concat([
    cipher.update(Buffer.from(ciphertext, 'base64url')),
    cipher.final()
  ]).toString('utf8')
}

export async function readZcodeDesktopCredentialEntries(options: {
  credentialsPath?: string
  loadKey: ZcodeDesktopKeyLoader
  host?: ZcodeDesktopHost
}): Promise<ZcodeDesktopCredentialRead> {
  const host = options.host ?? localZcodeDesktopHost()
  const credentialsPath = options.credentialsPath ?? zcodeDesktopCredentialsPath(host)
  let raw: string
  try {
    raw = readNodeFileSyncWithinLimit(credentialsPath, MAX_DESKTOP_FILE_BYTES, {
      regularFileOnly: true
    }).buffer.toString('utf8')
  } catch (error) {
    // A fresh machine is simply not logged in — the honest empty posture, never an error
    // (credstore.go:139-146); every other read failure is a coded status, never a throw.
    return {
      status:
        error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'absent' : 'error'
    }
  }
  let store: Record<string, string>
  try {
    store = credentialSchema.parse(JSON.parse(raw))
  } catch {
    return { status: 'unavailable' }
  }

  // The keyring key is loaded lazily — only a v2:os entry ever needs it; one lookup serves all.
  let keyringKey: Buffer | null = null
  let keyringFailure: string | null = null
  const loadKeyOnce = async (): Promise<Buffer | null> => {
    if (keyringKey === null && keyringFailure === null) {
      const lookup = await options.loadKey()
      if ('key' in lookup) {
        keyringKey = lookup.key
      } else {
        keyringFailure = lookup.failure
      }
    }
    return keyringKey
  }

  const entries: Record<string, string> = {}
  const counts: ZcodeDesktopCredentialCounts = {
    total: 0,
    v2osOk: 0,
    v2osSkipped: 0,
    v1Ok: 0,
    v1Skipped: 0,
    unknownEncSkipped: 0,
    plaintextPassed: 0
  }
  for (const [name, value] of Object.entries(store)) {
    counts.total += 1
    const isV2Os = value.startsWith(ENC_V2_OS_PREFIX)
    const isV1 = !isV2Os && value.startsWith(ENC_V1_PREFIX)
    const isUnknownEnc = !isV2Os && !isV1 && value.startsWith(ENC_PREFIX)
    try {
      if (isV2Os) {
        const key = await loadKeyOnce()
        if (key === null) {
          // A failed keyring lookup skips the v2:os entries — it never blocks the chain.
          counts.v2osSkipped += 1
        } else {
          entries[name] = decryptV2Os(value, key)
          counts.v2osOk += 1
        }
      } else if (isV1) {
        entries[name] = decryptV1(value, host)
        counts.v1Ok += 1
      } else if (isUnknownEnc) {
        // The never-plaintext rule: an unknown enc: layout must never degrade to plaintext
        // (credstore.go:183-188) — the entry is skipped.
        counts.unknownEncSkipped += 1
      } else {
        entries[name] = value
        counts.plaintextPassed += 1
      }
    } catch {
      // Per-entry isolation: one broken entry never sinks the rest (credstore.go:150-191).
      if (isV2Os) {
        counts.v2osSkipped += 1
      } else if (isV1) {
        counts.v1Skipped += 1
      }
    }
  }
  return { status: 'ok', entries, counts }
}
