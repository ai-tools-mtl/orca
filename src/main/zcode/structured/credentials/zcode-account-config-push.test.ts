import { describe, expect, it } from 'vitest'
import {
  buildZcodeAccountConfigPayload,
  filterZcodeEntitledRules,
  readZcodeBuiltinAccountRules,
  zcodeMirroredPlanModels,
  type ZcodeBuiltinAccountRule
} from './zcode-account-config-push'
import type { ZcodeDesktopFamilyGate } from '../../desktop/zcode-desktop-entitlement'

// The account overlay's pure contract (the reference BuildAccount, zcode-acp hostsvc/snapshot.go):
// verbatim rules in, gate-omitted rules out, a strict multi-provider envelope out. The wire shape
// is what a headless runtime materializes its registry from — a wrong field silently drops plan
// models from every picker, so the shape is locked here.

const TABLE = {
  table: {
    revision: 43,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: 'account:zai-individual-coding-plan',
            config: {
              access: {
                type: 'zhipu-account',
                mode: 'individual-coding-plan',
                accountType: 'zai'
              },
              builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash']
            }
          },
          {
            providerId: 'account:bigmodel-start-plan',
            config: {
              access: { type: 'zhipu-account', mode: 'start-plan', accountType: 'bigmodel' },
              builtinModelIds: ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo']
            }
          },
          {
            providerId: 'account:zai-highspeed-card',
            config: {
              visibility: 'hidden',
              access: { type: 'zhipu-account', mode: 'highspeed', accountType: 'zai' },
              builtinModelIds: ['GLM-5.3']
            }
          },
          {
            providerId: 'zai-api',
            config: {
              access: { type: 'apiKey', mode: 'individual-coding-plan', accountType: 'zai' },
              builtinModelIds: ['GLM-5.3-Flash']
            }
          }
        ]
      }
    }
  },
  file: '/synthetic/resources/config/provider/zcode-builtin.json'
} as const

const GATE: ZcodeDesktopFamilyGate = {
  kindByFamily: { zai: 'individual-coding-plan', bigmodel: 'start-plan' },
  modesByFamily: { zai: 'oauth', bigmodel: 'oauth' },
  tokenFamilies: ['zai', 'bigmodel']
}

describe('readZcodeBuiltinAccountRules', () => {
  it('reads the visible zhipu-account rules verbatim and skips hidden and non-account rules', () => {
    expect(readZcodeBuiltinAccountRules(TABLE)).toEqual([
      {
        providerId: 'account:zai-individual-coding-plan',
        family: 'zai',
        mode: 'individual-coding-plan',
        accessType: 'zhipu-account',
        modelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
        fromTable: true
      },
      {
        providerId: 'account:bigmodel-start-plan',
        family: 'bigmodel',
        mode: 'start-plan',
        accessType: 'zhipu-account',
        modelIds: ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo'],
        fromTable: true
      }
    ])
  })
})

describe('filterZcodeEntitledRules', () => {
  it('entitles the gate-passing rules of every family', () => {
    expect(
      filterZcodeEntitledRules(readZcodeBuiltinAccountRules(TABLE), GATE, null).map(
        (rule) => rule.providerId
      )
    ).toEqual(['account:zai-individual-coding-plan', 'account:bigmodel-start-plan'])
  })

  it('omits a family whose selected kind differs from the rule mode, is apiKey, or lacks a login', () => {
    const noBigmodel: ZcodeDesktopFamilyGate = {
      kindByFamily: { zai: 'individual-coding-plan', bigmodel: 'individual-coding-plan' },
      modesByFamily: {},
      tokenFamilies: ['zai', 'bigmodel']
    }
    expect(
      filterZcodeEntitledRules(readZcodeBuiltinAccountRules(TABLE), noBigmodel, null).map(
        (rule) => rule.providerId
      )
    ).toEqual(['account:zai-individual-coding-plan'])
    const apiKeyFamily: ZcodeDesktopFamilyGate = { ...GATE, modesByFamily: { bigmodel: 'apiKey' } }
    expect(
      filterZcodeEntitledRules(readZcodeBuiltinAccountRules(TABLE), apiKeyFamily, null).map(
        (rule) => rule.providerId
      )
    ).toEqual(['account:zai-individual-coding-plan'])
    const noLogin: ZcodeDesktopFamilyGate = { ...GATE, tokenFamilies: ['zai'] }
    expect(
      filterZcodeEntitledRules(readZcodeBuiltinAccountRules(TABLE), noLogin, null).map(
        (rule) => rule.providerId
      )
    ).toEqual(['account:zai-individual-coding-plan'])
  })

  it('never treats a plain zai-api credential as the connected plan', () => {
    expect(
      filterZcodeEntitledRules(readZcodeBuiltinAccountRules(TABLE), GATE, 'zai-api').map(
        (rule) => rule.providerId
      )
    ).toEqual(['account:zai-individual-coding-plan', 'account:bigmodel-start-plan'])
  })

  it('keeps the connected plan even with no gate and no table rule for it', () => {
    const connected: readonly ZcodeBuiltinAccountRule[] = filterZcodeEntitledRules(
      [],
      null,
      'account:zai-individual-coding-plan'
    )
    expect(connected).toEqual([
      {
        providerId: 'account:zai-individual-coding-plan',
        family: '',
        mode: '',
        accessType: 'zhipu-account',
        modelIds: [],
        fromTable: false
      }
    ])
  })
})

describe('buildZcodeAccountConfigPayload', () => {
  it('builds the strict multi-provider envelope and the declared menu', () => {
    const { payload, declaredModels } = buildZcodeAccountConfigPayload(
      TABLE,
      filterZcodeEntitledRules(readZcodeBuiltinAccountRules(TABLE), GATE, null),
      'account:orca:1'
    )
    expect(payload).toEqual({
      revision: 'account:orca:1',
      basedOnZCodeBuiltinRevision: expect.stringMatching(/^zcode-builtin:43:[0-9a-f]{64}$/u),
      providers: {
        'account:zai-individual-coding-plan': {
          builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
          access: { type: 'zhipu-account', entitled: true }
        },
        'account:bigmodel-start-plan': {
          builtinModelIds: ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo'],
          access: { type: 'zhipu-account', entitled: true }
        }
      },
      states: {
        'account:zai-individual-coding-plan': {
          availability: 'available',
          entitled: true,
          current: true
        },
        'account:bigmodel-start-plan': {
          availability: 'available',
          entitled: true,
          current: true
        }
      }
    })
    expect(declaredModels).toEqual([
      { providerId: 'account:zai-individual-coding-plan', modelId: 'GLM-5.3' },
      { providerId: 'account:zai-individual-coding-plan', modelId: 'GLM-5.3-Flash' },
      { providerId: 'account:bigmodel-start-plan', modelId: 'GLM-5.3-Flash' },
      { providerId: 'account:bigmodel-start-plan', modelId: 'GLM-5.2' },
      { providerId: 'account:bigmodel-start-plan', modelId: 'GLM-5-Turbo' }
    ])
  })

  it('entitles a synthetic connected rule bare, without a builtinModelIds key', () => {
    const { payload } = buildZcodeAccountConfigPayload(
      TABLE,
      filterZcodeEntitledRules([], null, 'account:zai-individual-coding-plan'),
      'r'
    )
    expect(payload.providers).toEqual({
      'account:zai-individual-coding-plan': { access: { type: 'zhipu-account', entitled: true } }
    })
  })
})

describe('zcodeMirroredPlanModels', () => {
  // The start-screen picker's plan rows come from here when no host push ran (the Desktop-login
  // route); a silent empty here is what removed "Z.AI Individual Coding Plan" from the picker.
  it('mirrors the account catalog for a plain selection and nothing for an unknown id', () => {
    expect(zcodeMirroredPlanModels(TABLE, 'zai-api')).toEqual([
      { providerId: 'account:zai-individual-coding-plan', modelId: 'GLM-5.3' },
      { providerId: 'account:zai-individual-coding-plan', modelId: 'GLM-5.3-Flash' }
    ])
    expect(zcodeMirroredPlanModels(TABLE, 'account:zai-individual-coding-plan')).toEqual([])
    expect(zcodeMirroredPlanModels(TABLE, 'nonexistent-api')).toEqual([])
    expect(zcodeMirroredPlanModels(TABLE, null)).toEqual([])
  })
})
