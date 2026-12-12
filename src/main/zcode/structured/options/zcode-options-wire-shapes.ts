import type { AgentSessionModelOption } from '../../../../shared/agent-session/options/model-catalog/agent-session-model-option'
import { formatZcodeModelOption } from '../launch/zcode-structured-launch-resolution'
import {
  readRecord,
  readString,
  readZcodeLevelChoices,
  zcodeProviderGroup
} from '../catalog/zcode-model-catalog-rows'
import type { ZcodeModelAvailability } from './zcode-structured-options'

/** Parse one `model.available` entry; rows without a resolvable id are skipped. */
export function readAvailabilityRow(
  entry: unknown,
  providerNames?: ReadonlyMap<string, string>
): ZcodeModelAvailability[] {
  const record = readRecord(entry)
  const ref = readRecord(record?.ref)
  const providerId = readString(ref?.providerId)
  const modelId = readString(ref?.modelId)
  if (!providerId || !modelId) {
    return []
  }
  const reasoning = readRecord(record?.reasoning)
  return [
    {
      id: formatZcodeModelOption({ providerId, modelId }),
      label: readString(record?.label) ?? modelId,
      // Every row names its provider: the backend's label, else the personal config's name,
      // else the provider id (the reference picker's modelProviderName fallback).
      provider: readString(record?.providerLabel) ?? providerNames?.get(providerId) ?? providerId,
      providerGroup: zcodeProviderGroup(providerId, providerNames),
      ...(typeof record?.contextWindow === 'number' ? { contextWindow: record.contextWindow } : {}),
      reasoningLevels: readZcodeLevelChoices(reasoning?.levels),
      ...(readString(reasoning?.defaultLevel)
        ? { defaultLevel: readString(reasoning?.defaultLevel)! }
        : {})
    }
  ]
}

/** The `contextUsage` wire shape a live-options answer carries, stamped at build time. */
export function contextUsageField(contextUsage: { used?: number; window?: number }) {
  const at = Date.now()
  return {
    current: {
      ...(typeof contextUsage.window === 'number'
        ? { window: { tokens: contextUsage.window, capturedAt: at } }
        : {}),
      ...(typeof contextUsage.used === 'number'
        ? {
            used: {
              kind: 'report' as const,
              model: '',
              usedTokens: contextUsage.used,
              windowTokens: contextUsage.window ?? 0,
              percentage:
                contextUsage.window && contextUsage.window > 0
                  ? (contextUsage.used / contextUsage.window) * 100
                  : 0,
              categories: [],
              capturedAt: at
            }
          }
        : {})
    }
  }
}

/** The rows a state push carries, keeping the reasoning facts a richer previous row listed (the
 *  SubQ Savant case: 'enabled' in the create reply, absent from the state push). */
export function adoptAvailabilityRows(
  previousRows: readonly ZcodeModelAvailability[],
  available: unknown,
  providerNames?: ReadonlyMap<string, string>
): ZcodeModelAvailability[] {
  const previous = new Map(previousRows.map((row) => [row.id, row]))
  const entries = Array.isArray(available) ? available : []
  return entries
    .flatMap((entry) => readAvailabilityRow(entry, providerNames))
    .map((row) => {
      const richer = previous.get(row.id)
      if (!richer || row.reasoningLevels.length > 0) {
        return row
      }
      return {
        ...row,
        reasoningLevels: richer.reasoningLevels,
        ...((row.defaultLevel ?? richer.defaultLevel)
          ? { defaultLevel: row.defaultLevel ?? richer.defaultLevel }
          : {})
      }
    })
}

/** The level a switch carries (the Desktop's completeNewModelSelection rule): an explicitly
 *  declared default, else a carried-over level the target lists, else the target's highest
 *  listed tier, else none at all. A global thought level is never carried onto a model that
 *  does not list it — the runtime refuses it (the SubQ Savant field case). */
export function zcodeLevelForSwitch(
  models: readonly ZcodeModelAvailability[],
  targetId: string,
  currentDefaultLevel: string | undefined
): string | undefined {
  const target = models.find((entry) => entry.id === targetId)
  const listed =
    currentDefaultLevel &&
    target?.reasoningLevels.some((entry) => entry.value === currentDefaultLevel)
      ? currentDefaultLevel
      : undefined
  return target?.defaultLevel ?? listed ?? target?.reasoningLevels.at(-1)?.value
}

/** The live options' model rows (the picker's inventory): exactly the row facts the renderer reads. */
export function zcodeLiveModelOptions(
  models: readonly ZcodeModelAvailability[]
): AgentSessionModelOption[] {
  return models.map((model) => ({
    id: model.id,
    label: model.label,
    provider: model.provider,
    ...(model.providerGroup ? { providerGroup: model.providerGroup } : {}),
    isDefault: false,
    ...(model.defaultLevel ? { defaultEffort: model.defaultLevel } : {}),
    efforts: model.reasoningLevels
  }))
}
