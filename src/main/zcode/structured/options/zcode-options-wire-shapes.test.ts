import { describe, expect, it } from 'vitest'
import { zcodeLevelForSwitch } from './zcode-options-wire-shapes'
import type { ZcodeModelAvailability } from './zcode-structured-options'

const row = (
  id: string,
  levels: readonly string[],
  defaultLevel?: string
): ZcodeModelAvailability => ({
  id,
  label: id,
  provider: id,
  reasoningLevels: levels.map((value) => ({ value, label: value })),
  ...(defaultLevel ? { defaultLevel } : {})
})

// The Desktop's completeNewModelSelection rule (packages/provider/src/model-selection-config.ts):
// an active pick gets the model's LAST listed tier; a carried-over level must be one the target
// lists; a foreign thought level is never sent (the SubQ Savant field refusal).
describe('zcodeLevelForSwitch', () => {
  it('picks the highest listed tier for an active model pick', () => {
    const models = [row('zai-api/GLM-5.3-Flash', ['low', 'high', 'max'])]
    expect(zcodeLevelForSwitch(models, 'zai-api/GLM-5.3-Flash', undefined)).toBe('max')
  })

  it('keeps a declared default over the tier order', () => {
    const models = [row('p/m', ['low', 'high', 'max'], 'high')]
    expect(zcodeLevelForSwitch(models, 'p/m', undefined)).toBe('high')
  })

  it('keeps a carried-over level only when the target lists it', () => {
    const models = [row('p/m', ['low', 'high', 'max'])]
    expect(zcodeLevelForSwitch(models, 'p/m', 'low')).toBe('low')
    expect(zcodeLevelForSwitch(models, 'p/m', 'xhigh')).toBe('max')
  })

  it('carries the single named level (SubQ Savant enabled) and nothing for an unknown model', () => {
    const models = [row('new-provider/subq-savant-latest', ['enabled'])]
    expect(zcodeLevelForSwitch(models, 'new-provider/subq-savant-latest', 'max')).toBe('enabled')
    expect(zcodeLevelForSwitch(models, 'p/unknown', 'max')).toBeUndefined()
  })
})
