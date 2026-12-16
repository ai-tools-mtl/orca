import { describe, expect, it } from 'vitest'
import { zcodeProviderGroup } from './zcode-model-catalog-rows'

// The picker's groups (Coding Plan / API / Personal) come from this classification: account
// rules are the plan, a named personal-config provider is Personal, a bare plain id is API.
describe('zcodeProviderGroup', () => {
  const names = new Map([
    ['OpenCodeGo', 'OpenCodeGo'],
    ['account:zai-individual-coding-plan', 'Z.AI Individual Coding Plan']
  ])

  it('classifies account rules, named personal providers and bare plain ids', () => {
    expect(zcodeProviderGroup('account:zai-individual-coding-plan', names)).toBe('coding-plan')
    expect(zcodeProviderGroup('OpenCodeGo', names)).toBe('personal')
    expect(zcodeProviderGroup('zai-api', names)).toBe('api')
    expect(zcodeProviderGroup('zai-api')).toBe('api')
  })
})
