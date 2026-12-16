import { describe, expect, it } from 'vitest'
import { adoptAvailabilityRows, zcodeLevelForSwitch } from './zcode-options-wire-shapes'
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

// State pushes scope to their subject (a `prompt_completed` patch lists only the live account's
// models): a replacing merge made the session forget the personal providers mid-chat, so the
// next model switch resolved no reasoning level and the runtime refused the bare setModel.
describe('adoptAvailabilityRows', () => {
  const patchRow = (providerId: string, modelId: string, reasoning?: unknown) => ({
    ref: { providerId, modelId },
    label: modelId,
    ...(reasoning ? { reasoning } : {})
  })

  it('keeps rows a scoped patch does not mention', () => {
    const previous = [
      row('zai-api/GLM-5.3-Flash', ['low', 'high', 'max'], 'max'),
      row('609df555-d9e4-492b-b14f-556c3f83afc0/deepseek-v4.1-flash', ['low', 'high', 'max'], 'max')
    ]
    const patch = [
      patchRow('account:zai-individual-coding-plan', 'GLM-5.4', {
        levels: [
          { value: 'low', label: 'low' },
          { value: 'high', label: 'high' },
          { value: 'max', label: 'max' }
        ]
      })
    ]
    const rows = adoptAvailabilityRows(previous, patch)
    const kept = '609df555-d9e4-492b-b14f-556c3f83afc0/deepseek-v4.1-flash'
    expect(rows.map((entry) => entry.id)).toContain(kept)
    expect(zcodeLevelForSwitch(rows, kept, undefined)).toBe('max')
  })

  it('keeps the richer reasoning facts a previous row listed', () => {
    const previous = [row('p/subq', ['enabled'], 'enabled')]
    const rows = adoptAvailabilityRows(previous, [patchRow('p', 'subq')])
    expect(rows[0]?.reasoningLevels.map((level) => level.value)).toEqual(['enabled'])
    expect(rows[0]?.defaultLevel).toBe('enabled')
  })

  it('keeps the whole inventory when the block is not an array', () => {
    const previous = [row('p/m', ['low'], 'low')]
    expect(adoptAvailabilityRows(previous, undefined)).toEqual(previous)
  })
})
