/** The ZCode Desktop credential-encryption key, read from the OS keyring without modifying it. */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { runProcess } from '@orca/process-host'
import type { ProcessResult, ProcessSpec } from '@orca/process-host/process-spec'
import { secretServiceProcessEnvironment } from '../../linux-secret-service/session-bus-environment'
import { loadWindowsSecurity } from '../../../shared/secure-storage/windows-security-addon'

// Ported from zcode-acp (Apache-2.0) internal/interact: cipherdecrypt_linux.go:14-15,49-52 (the
// Linux argv — attribute `username`, account = sha256 of the RESOLVED credentials path),
// keyring_windows.go:133-190 (the `<sha256(path.resolve)>`.`<service>` target and the UTF-16LE
// blob), and the macOS find-generic-password arm; the factory shape (platform/runner injection,
// `{ key } | { failure }` union, fail-closed timeout + output cap) from orcad-legacy-keyring-key.ts.
// Divergences, all from the port source: orcad's injected env param is dropped (the Linux arm's
// exec env is secretServiceProcessEnvironment(), which reads process.env itself, per
// native-linux-credentials.ts:34-56); exec errors wrap generic — child-process errors may embed
// credential-bearing output, so failure detail is a coded token, never error.message.
const SERVICE = 'ZCode Credential Encryption'
// Locked keychains must not hang the read chain (the orcad posture; the macOS arm keeps the
// in-repo 3s security bound — zcode-acp binds 15s).
const KEYRING_TIMEOUT_MS = 5_000
const MACOS_KEYRING_TIMEOUT_MS = 3_000
// loaderKeyLen (cipherdecrypt.go:82-84): 43 base64url chars on stdout, 32 bytes decoded.
const KEY_BYTES = 32
const WINDOWS_BLOB_MAX_BYTES = 2560

export type ZcodeDesktopKeyLookup = { key: Buffer } | { failure: string }
export type ZcodeDesktopKeyringKeyReader = (
  credentialsPath: string
) => Promise<ZcodeDesktopKeyLookup>

function keyOf(stdout: string): ZcodeDesktopKeyLookup {
  const key = Buffer.from(stdout.trim(), 'base64url')
  if (key.length !== KEY_BYTES) {
    return { failure: 'key-shape' }
  }
  return { key }
}

// The keyring account: sha256 over the REAL path on Linux/macOS (EvalSymlinks + Abs —
// cipherdecrypt_linux.go:38-43), path.resolve only on Windows (keyring_windows.go:137-146,
// "path.resolve does not resolve symlinks, so neither do we").
function accountDigest(credentialsPath: string, platform: NodeJS.Platform): string | null {
  try {
    const accountPath =
      platform === 'win32' ? resolve(credentialsPath) : realpathSync(credentialsPath)
    return createHash('sha256').update(accountPath).digest('hex')
  } catch {
    return null
  }
}

async function readLinuxKey(
  runner: (spec: ProcessSpec) => Promise<ProcessResult>,
  credentialsPath: string
): Promise<ZcodeDesktopKeyLookup> {
  const account = accountDigest(credentialsPath, 'linux')
  if (!account) {
    return { failure: 'credentials-path-unresolved' }
  }
  let result: ProcessResult
  try {
    result = await runner({
      program: 'secret-tool',
      args: ['lookup', 'service', SERVICE, 'username', account],
      env: await secretServiceProcessEnvironment(),
      timeoutMs: KEYRING_TIMEOUT_MS,
      maxOutputBytes: 4096
    })
  } catch {
    // Child-process errors may embed credential-bearing output.
    return { failure: 'unavailable' }
  }
  if (result.timedOut) {
    return { failure: 'timed-out' }
  }
  // secret-tool exits 1 silently when no item matches (native-linux-credentials.ts:149).
  if (result.code === 1 && !result.stdout.trim()) {
    return { failure: 'not-found' }
  }
  if (result.code !== 0) {
    return { failure: `exited ${result.code ?? 'no-exit'}` }
  }
  return keyOf(result.stdout)
}

async function readMacOSKey(
  runner: (spec: ProcessSpec) => Promise<ProcessResult>,
  credentialsPath: string
): Promise<ZcodeDesktopKeyLookup> {
  const account = accountDigest(credentialsPath, 'darwin')
  if (!account) {
    return { failure: 'credentials-path-unresolved' }
  }
  let result: ProcessResult
  try {
    result = await runner({
      program: '/usr/bin/security',
      args: ['find-generic-password', '-s', SERVICE, '-a', account, '-w'],
      timeoutMs: MACOS_KEYRING_TIMEOUT_MS,
      maxOutputBytes: 4096
    })
  } catch {
    // Child-process errors may embed credential-bearing output.
    return { failure: 'unavailable' }
  }
  if (result.timedOut) {
    return { failure: 'timed-out' }
  }
  // Exit 44 = item not found (native-macos-credentials.ts:68-69) — the honest absent arm.
  if (result.code === 44) {
    return { failure: 'not-found' }
  }
  if (result.code !== 0) {
    return { failure: `exited ${result.code ?? 'no-exit'}` }
  }
  return keyOf(result.stdout)
}

function readWindowsKey(credentialsPath: string): ZcodeDesktopKeyLookup {
  const account = accountDigest(credentialsPath, 'win32')
  if (!account) {
    return { failure: 'credentials-path-unresolved' }
  }
  const loaded = loadWindowsSecurity()
  if ('error' in loaded) {
    return { failure: 'unavailable' }
  }
  let bytes: Uint8Array | null
  try {
    bytes = loaded.addon.readGenericCredential(`${account}.${SERVICE}`)
  } catch (error) {
    if (
      error instanceof Error &&
      'syscall' in error &&
      error.syscall === 'CredReadW' &&
      'win32Code' in error &&
      typeof error.win32Code === 'number' &&
      Number.isInteger(error.win32Code) &&
      error.win32Code > 0
    ) {
      // ERROR_NOT_FOUND (win32 1168): the target does not exist.
      if (error.win32Code === 1168) {
        return { failure: 'not-found' }
      }
      return { failure: 'cred-read-failed' }
    }
    return { failure: 'cred-read-failed' }
  }
  if (bytes === null) {
    return { failure: 'not-found' }
  }
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength % 2 !== 0 ||
    bytes.byteLength > WINDOWS_BLOB_MAX_BYTES
  ) {
    return { failure: 'key-shape' }
  }
  // The zcode blob is UTF-16LE (keyring_windows.go:176-190) — NOT the antigravity utf-8 decode.
  return keyOf(new TextDecoder('utf-16le').decode(bytes))
}

export function resolveZcodeDesktopKeyringKeyReader(
  platform: NodeJS.Platform = process.platform,
  runner: (spec: ProcessSpec) => Promise<ProcessResult> = runProcess
): ZcodeDesktopKeyringKeyReader | null {
  if (platform === 'win32') {
    return async (credentialsPath) => readWindowsKey(credentialsPath)
  }
  if (platform === 'darwin') {
    return async (credentialsPath) => readMacOSKey(runner, credentialsPath)
  }
  if (platform === 'linux') {
    return async (credentialsPath) => readLinuxKey(runner, credentialsPath)
  }
  return null
}
