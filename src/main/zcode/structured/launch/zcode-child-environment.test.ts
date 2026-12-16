import { describe, expect, it } from 'vitest'
import { zcodeChildAllowlistedEnv } from './zcode-child-environment'

// The 2026-12-12 SubQ hang: the runtime reads its own ZCODE_HTTP_PROXY for model requests and
// ignores the standard trio, so the configured Orca proxy must be translated into the runtime's
// keys — and an unset proxy must stay unset (the ambient scrub is the D-15 contract).

const PROXY = 'http://127.0.0.1:8081'
const SETTINGS = { httpProxyUrl: PROXY, httpProxyBypassRules: 'localhost;127.0.0.1' }

const CONFIGURED_ENV: NodeJS.ProcessEnv = {
  PATH: '/usr/bin',
  HOME: '/home/u',
  HTTP_PROXY: PROXY,
  HTTPS_PROXY: PROXY,
  http_proxy: PROXY,
  https_proxy: PROXY,
  NO_PROXY: 'localhost;127.0.0.1',
  no_proxy: 'localhost;127.0.0.1',
  ZCODE_HTTP_PROXY: 'http://ambient:9',
  SOME_SECRET: 'nope'
}

describe('zcodeChildAllowlistedEnv', () => {
  it('translates the configured proxy into the runtime keys', () => {
    const env = zcodeChildAllowlistedEnv(CONFIGURED_ENV, 'linux', SETTINGS)
    expect(env.ZCODE_HTTP_PROXY).toBe(PROXY)
    expect(env.ZCODE_NO_PROXY).toBe('localhost,127.0.0.1')
    expect(env.HTTP_PROXY).toBe(PROXY)
    expect(env.SOME_SECRET).toBeUndefined()
    expect(env.PATH).toBe('/usr/bin')
  })

  it('keeps an unset proxy unset and scrubs every proxy-shaped name', () => {
    const env = zcodeChildAllowlistedEnv(CONFIGURED_ENV, 'linux', {})
    expect(env.ZCODE_HTTP_PROXY).toBeUndefined()
    expect(env.HTTP_PROXY).toBeUndefined()
    expect(env.NO_PROXY).toBeUndefined()
    expect(env.SOME_SECRET).toBeUndefined()
  })

  it('omits the bypass key when the setting carries no rules', () => {
    const noRules: NodeJS.ProcessEnv = { ...CONFIGURED_ENV, NO_PROXY: '', no_proxy: '' }
    const env = zcodeChildAllowlistedEnv(noRules, 'linux', { httpProxyUrl: PROXY })
    expect(env.ZCODE_HTTP_PROXY).toBe(PROXY)
    expect(env.ZCODE_NO_PROXY).toBeUndefined()
  })
})
