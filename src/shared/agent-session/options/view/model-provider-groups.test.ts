import { describe, expect, it } from 'vitest'
import { MODEL_PROVIDER_GROUP_LABELS, modelProviderGroups } from './model-provider-groups'

const row = (id: string, group?: 'coding-plan' | 'api' | 'personal') => ({
  id,
  ...(group ? { providerGroup: group } : {})
})

describe('modelProviderGroups', () => {
  it('keeps one flat list when no row names a group (other agents)', () => {
    expect(modelProviderGroups([row('a'), row('b')])).toBeNull()
  })

  it('groups in plan → api → personal order and drops empty groups', () => {
    const groups = modelProviderGroups([
      row('p1', 'personal'),
      row('c1', 'coding-plan'),
      row('a1', 'api')
    ])
    expect(groups?.map((entry) => entry.group)).toEqual(['coding-plan', 'api', 'personal'])
    expect(groups?.map((entry) => entry.rows.map((r) => r.id))).toEqual([['c1'], ['a1'], ['p1']])
    expect(modelProviderGroups([row('c1', 'coding-plan')])?.map((entry) => entry.group)).toEqual([
      'coding-plan'
    ])
  })

  it('labels the three groups as the picker headers', () => {
    expect(MODEL_PROVIDER_GROUP_LABELS).toEqual({
      'coding-plan': 'Coding Plan',
      api: 'API',
      personal: 'Personal'
    })
  })
})
