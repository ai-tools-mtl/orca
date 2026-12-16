import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  pickZcodeRuntimeHeadersApiKey,
  resolveZcodeProviderCredentials,
  type ZcodeProviderCredential
} from './zcode-family-credentials'
import type { ZcodeBuiltinAccountRule } from './zcode-account-config-push'
import type { ZcodeChatCredentials } from './zcode-chat-credentials'
import type { ZcodeCredentialHost } from '../../zcode-v2-plan-credentials'

// The ask-side credential boundary: an ask naming an entitled account provider is answered with
// that provider's OWN family key, and a family without one refuses — never another family's key.
// One wrong fallback here hands the zai plan key to a mainland bigmodel request (or the reverse).

const ZAI_RULE: ZcodeBuiltinAccountRule = {
  providerId: 'account:zai-individual-coding-plan',
  family: 'zai',
  mode: 'individual-coding-plan',
  accessType: 'zhipu-account',
  modelIds: ['GLM-5.3'],
  fromTable: true
}
const BIGMODEL_RULE: ZcodeBuiltinAccountRule = {
  providerId: 'account:bigmodel-start-plan',
  family: 'bigmodel',
  mode: 'start-plan',
  accessType: 'zhipu-account',
  modelIds: ['GLM-5.2'],
  fromTable: true
}

let dir: string
let host: ZcodeCredentialHost

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orca-zcode-family-creds-'))
  host = {
    home: dir,
    platform: 'linux',
    username: 'synthetic-user',
    env: { ZCODE_DATA_BASE_DIR: dir, ZCODE_CREDENTIAL_SECRET: 'synthetic-secret' }
  }
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function installV2Key(providerId: string, identity: string, apiKey: string): void {
  mkdirSync(join(dir, '.zcode', 'v2'), { recursive: true })
  writeFileSync(
    join(dir, '.zcode', 'v2', 'credentials.json'),
    JSON.stringify({
      [`account-provider:${providerId}:identity`]: identity,
      [`account-provider:coding-plan:${providerId}:account:${encodeURIComponent(identity)}:api-key`]:
        apiKey
    })
  )
}

describe('resolveZcodeProviderCredentials', () => {
  it('serves the connected plan with the session key and other families from the v2 store', async () => {
    installV2Key('account:bigmodel-start-plan', 'synthetic-identity', 'bigmodel-stored-key')
    const credentials: ZcodeChatCredentials = {
      site: 'zai',
      apiKey: 'session-zai-key',
      providerId: 'account:zai-individual-coding-plan'
    }
    await expect(
      resolveZcodeProviderCredentials({ credentials, rules: [ZAI_RULE, BIGMODEL_RULE], host })
    ).resolves.toEqual([
      { providerId: 'account:zai-individual-coding-plan', apiKey: 'session-zai-key' },
      { providerId: 'account:bigmodel-start-plan', apiKey: 'bigmodel-stored-key' }
    ])
  })

  it('omits a family with no session key and no provisioned v2 key', async () => {
    const credentials: ZcodeChatCredentials = {
      site: 'zai',
      apiKey: 'session-zai-key',
      providerId: 'account:zai-individual-coding-plan'
    }
    await expect(
      resolveZcodeProviderCredentials({ credentials, rules: [ZAI_RULE, BIGMODEL_RULE], host })
    ).resolves.toEqual([
      { providerId: 'account:zai-individual-coding-plan', apiKey: 'session-zai-key' }
    ])
  })
})

describe('pickZcodeRuntimeHeadersApiKey', () => {
  const providerCredentials: ZcodeProviderCredential[] = [
    { providerId: 'account:zai-individual-coding-plan', apiKey: 'zai-key' }
  ]
  const entitled = ['account:zai-individual-coding-plan', 'account:bigmodel-start-plan']
  const credentials: ZcodeChatCredentials = {
    site: 'zai',
    apiKey: 'session-key',
    providerId: 'account:zai-individual-coding-plan'
  }

  it('answers an entitled provider with its own family key', () => {
    expect(
      pickZcodeRuntimeHeadersApiKey({
        askProviderId: 'account:zai-individual-coding-plan',
        credentials,
        providerCredentials,
        entitledProviderIds: entitled
      })
    ).toBe('zai-key')
  })

  it('never lets a plain zai-api stored key satisfy an account rule', async () => {
    const plain: ZcodeChatCredentials = {
      site: 'zai',
      apiKey: 'stored-zai-api-key',
      providerId: 'zai-api'
    }
    await expect(
      resolveZcodeProviderCredentials({ credentials: plain, rules: [ZAI_RULE], host })
    ).resolves.toEqual([])
  })

  it('refuses an entitled provider whose family has no key instead of leaking another family key', () => {
    expect(
      pickZcodeRuntimeHeadersApiKey({
        askProviderId: 'account:bigmodel-start-plan',
        credentials,
        providerCredentials,
        entitledProviderIds: entitled
      })
    ).toBeNull()
  })

  it('keeps the session key answer for plain and unknown providers', () => {
    expect(
      pickZcodeRuntimeHeadersApiKey({
        askProviderId: 'zai-api',
        credentials,
        providerCredentials,
        entitledProviderIds: entitled
      })
    ).toBe('session-key')
    expect(
      pickZcodeRuntimeHeadersApiKey({
        askProviderId: null,
        credentials,
        providerCredentials,
        entitledProviderIds: entitled
      })
    ).toBe('session-key')
  })
})
