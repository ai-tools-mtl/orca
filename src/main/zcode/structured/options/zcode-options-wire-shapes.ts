import type { AgentSessionModelOption } from '../../../../shared/agent-session/options/model-catalog/agent-session-model-option'
import type { ZcodeAppServerConnection } from '../../../zcode/app-server/zcode-app-server-connection-types'
import {
  ZCODE_PLAN_PLAIN_PROVIDER_BY_ACCOUNT_ID,
  zcodeAccountProviderOfPlain
} from '../credentials/zcode-chat-credentials'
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

/** The rows a state push carries, updating its own rows in place: a patch scopes to its subject
 *  (a `prompt_completed` push lists only the live account's models), so rows it does not mention
 *  keep the registry the session already knows — a replacing merge made the picker forget the
 *  personal providers mid-chat and model switches went out bare (runtime-refused "Reasoning
 *  level is required"). Each row keeps the reasoning facts a richer previous row listed (the
 *  SubQ Savant case: 'enabled' in the create reply, absent from the state push). */
export function adoptAvailabilityRows(
  previousRows: readonly ZcodeModelAvailability[],
  available: unknown,
  providerNames?: ReadonlyMap<string, string>
): ZcodeModelAvailability[] {
  const merged = new Map(previousRows.map((row) => [row.id, row]))
  // A non-array block (an absent or malformed reply field) keeps the previous inventory: only a
  // real registry read-back replaces it.
  if (!Array.isArray(available)) {
    return [...merged.values()]
  }
  for (const entry of available) {
    for (const row of readAvailabilityRow(entry, providerNames)) {
      const richer = merged.get(row.id)
      if (!richer) {
        merged.set(row.id, row)
        continue
      }
      merged.set(row.id, {
        ...row,
        reasoningLevels:
          row.reasoningLevels.length > 0 ? row.reasoningLevels : richer.reasoningLevels,
        ...((row.defaultLevel ?? richer.defaultLevel)
          ? { defaultLevel: row.defaultLevel ?? richer.defaultLevel }
          : {})
      })
    }
  }
  return [...merged.values()]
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

/**
 * One `session/setModel` of a selection, retried once through the selection's alternate spelling
 * when the runtime answers its coded model-not-found: the account-spelled models of a
 * desktop-synced plan register lazily in a fresh child (the 4.2.0 handler answers such a
 * selection with `中不存在 Model: [object Object]`), while the plain binding routes the same
 * model. Returns the accepted spelling — callers store it, so a follow-up effort write binds
 * against the spelling the runtime actually took.
 */
export async function zcodeWriteModelBinding(
  connection: Pick<ZcodeAppServerConnection, 'request'>,
  providerSessionId: string,
  selection: { providerId: string; modelId: string },
  level: string | undefined,
  timeoutMs: number | null
): Promise<{ providerId: string; modelId: string }> {
  const attempt = (target: { providerId: string; modelId: string }) =>
    connection.request(
      'session/setModel',
      {
        sessionId: providerSessionId,
        model: {
          providerId: target.providerId,
          modelId: target.modelId,
          // Models whose menu demands a level (GLM-5.3-Flash) refuse a bare switch; the
          // follow-up effort write carries the person's real pick. A model that lists no
          // levels gets the bare switch — never a global thought level it would refuse.
          ...(level ? { options: { reasoningLevel: level } } : {})
        },
        persistAsWorkspaceLastUsed: false
      },
      { timeoutMs }
    )
  try {
    await attempt(selection)
    return selection
  } catch (error) {
    const alternate =
      ZCODE_PLAN_PLAIN_PROVIDER_BY_ACCOUNT_ID[selection.providerId] ??
      zcodeAccountProviderOfPlain(selection.providerId)
    if (
      alternate === undefined ||
      !(error instanceof Error) ||
      error.name !== 'ZcodeAppServerRequestError' ||
      !/Provider Registry 中不存在 Model:/u.test(error.message)
    ) {
      throw error
    }
    await attempt({ providerId: alternate, modelId: selection.modelId })
    return { providerId: alternate, modelId: selection.modelId }
  }
}
