import { describe, expect, it } from 'vitest'
import { ZcodeStructuredOptions } from './zcode-structured-options'

const savantRow = {
  ref: { providerId: 'new-provider', modelId: 'subq-savant-latest' },
  label: 'subq-savant-latest',
  reasoning: { levels: [] }
}

type Sent = { method: string; params: unknown }

function recordingConnection(sent: Sent[]) {
  return {
    request: async (method: string, params: unknown): Promise<Record<string, unknown>> => {
      sent.push({ method, params })
      return {}
    }
  }
}

// The switch path the Desktop's completeNewModelSelection rule governs: the model's own
// reasoning tiers come from the picker catalog when the live availability row omits them, and
// a foreign thought level is never sent (the SubQ Savant field refusals).
describe('ZcodeStructuredOptions model switch', () => {
  it("sends the target's own catalog level (SubQ Savant 'enabled')", async () => {
    const options = new ZcodeStructuredOptions()
    options.adoptAvailability([savantRow], { providerId: 'zai-api', modelId: 'GLM-5.3-Flash' })
    options.adoptCatalogEfforts(
      new Map([['new-provider/subq-savant-latest', [{ value: 'enabled', label: 'enabled' }]]])
    )
    const sent: Sent[] = []
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the options write reads only request(); the recording connection answers every request.
    const connection = recordingConnection(sent) as never
    await options.write(connection, 'sess', 'model', 'new-provider/subq-savant-latest', null)
    const setModel = sent.find((entry) => entry.method === 'session/setModel')
    expect(setModel?.params).toMatchObject({
      model: {
        providerId: 'new-provider',
        modelId: 'subq-savant-latest',
        options: { reasoningLevel: 'enabled' }
      }
    })
  })

  it('sends a bare switch when neither the row nor the catalog lists a level', async () => {
    const options = new ZcodeStructuredOptions()
    options.adoptAvailability([savantRow], {
      providerId: 'new-provider',
      modelId: 'subq-savant-latest'
    })
    const sent: Sent[] = []
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: same recording connection as above.
    const connection = recordingConnection(sent) as never
    await options.write(connection, 'sess', 'model', 'new-provider/subq-savant-latest', null)
    const setModel = sent.find((entry) => entry.method === 'session/setModel')
    if (!setModel) {
      throw new Error('the switch sent no setModel')
    }
    expect(setModel.params).toMatchObject({
      model: { providerId: 'new-provider', modelId: 'subq-savant-latest' }
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the recorded wire params are this test's own JSON shape.
    const params = setModel.params as { model?: { options?: unknown } }
    expect(params.model?.options).toBeUndefined()
  })
})
