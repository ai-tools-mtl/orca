import type { AgentSessionModelOption } from '../../../../shared/agent-session/options/model-catalog/agent-session-model-option'

// The snapshot → catalog-row conversion: the backend's `model.available` names only the live
// selection, so the account push's declared ids join the rows to form the plan's real menu.

export type ZcodeCatalogModelRows = {
  declaredModels: readonly { providerId: string; modelId: string }[]
  /** The snapshot's own thought-level menu, covering declared models it carries no details for. */
  fallbackLevels: readonly { value: string; label: string }[]
  /** Friendly names from the personal provider config, shown before the bare provider ids. */
  providerNames?: ReadonlyMap<string, string>
}

/** The picker group a zcode provider belongs to: account rules, plain builtins, personal providers.
 *  A personal provider carries a friendly name in the personal config; the plain builtins don't. */
export function zcodeProviderGroup(
  providerId: string,
  providerNames?: ReadonlyMap<string, string>
): 'coding-plan' | 'api' | 'personal' {
  if (providerId.startsWith('account:')) {
    return 'coding-plan'
  }
  return providerNames?.has(providerId) ? 'personal' : 'api'
}

/** The listing rows a snapshot's `settings.model.available` carries, with the account default marked. */
export function readZcodeCatalogModelRows(
  available: unknown,
  current: unknown,
  declared: ZcodeCatalogModelRows
): AgentSessionModelOption[] {
  const entries = Array.isArray(available) ? available : []
  // `settings.model.current` carries providerId/modelId directly; only `available[].ref` wraps.
  const currentProvider = readString(readRecord(current)?.providerId)
  const currentModel = readString(readRecord(current)?.modelId)
  const rows = entries.flatMap((entry) => {
    const record = readRecord(entry)
    const ref = readRecord(record?.ref)
    const providerId = readString(ref?.providerId)
    const modelId = readString(ref?.modelId)
    if (!providerId || !modelId) {
      return []
    }
    const id = `${providerId}/${modelId}`
    const reasoning = readRecord(record?.reasoning)
    const providerLabel =
      readString(record?.providerLabel) ?? declared.providerNames?.get(providerId)
    const defaultLevel = readString(reasoning?.defaultLevel)
    const efforts = readZcodeLevelChoices(reasoning?.levels)
    return [
      {
        id,
        label: readString(record?.label) ?? modelId,
        ...(providerLabel ? { description: providerLabel } : {}),
        provider: providerLabel ?? providerId,
        providerGroup: zcodeProviderGroup(providerId, declared.providerNames),
        isDefault: providerId === currentProvider && modelId === currentModel,
        ...(defaultLevel ? { declaredDefaultEffort: defaultLevel } : {}),
        efforts
      }
    ]
  })
  const known = new Set(rows.map((row) => row.id))
  for (const declaredModel of declared.declaredModels) {
    const id = `${declaredModel.providerId}/${declaredModel.modelId}`
    if (known.has(id)) {
      continue
    }
    rows.push({
      id,
      label: declaredModel.modelId,
      provider: declared.providerNames?.get(declaredModel.providerId) ?? declaredModel.providerId,
      providerGroup: 'coding-plan',
      isDefault: false,
      efforts: [...declared.fallbackLevels]
    })
  }
  return rows
}

/**
 * The provider-scoped catalog merge (row 18, RESL-08; acpfront/catalogrefresh.go semantics):
 * a reply scoped to one provider merges by provider id — a still-valid entry keeps its place,
 * an entry it explicitly marks unavailable is removed, newly named ids join at the tail. Pure:
 * same inputs, same output; the inputs are never mutated.
 */
export function mergeZcodeCatalogModelRows(
  current: readonly { providerId: string; modelId: string }[],
  reply: { providerId: string; modelIds: readonly string[]; unavailableModelIds: readonly string[] }
): { providerId: string; modelId: string }[] {
  const unavailable = new Set(reply.unavailableModelIds)
  const kept = current.filter(
    (row) => row.providerId !== reply.providerId || !unavailable.has(row.modelId)
  )
  const known = new Set(kept.map((row) => `${row.providerId}/${row.modelId}`))
  const joined = reply.modelIds
    .filter((modelId) => !unavailable.has(modelId))
    .flatMap((modelId) =>
      known.has(`${reply.providerId}/${modelId}`) ? [] : [{ providerId: reply.providerId, modelId }]
    )
  return [...kept, ...joined]
}

/** The `{value, label}` effort menu a `reasoning.levels` or `thoughtLevel.available` block carries. */
export function readZcodeLevelChoices(levels: unknown): { value: string; label: string }[] {
  const rows = Array.isArray(levels) ? levels : []
  return rows.flatMap((level) => {
    const item = readRecord(level)
    const value = readString(item?.value)
    return value ? [{ value, label: readString(item?.label) ?? value }] : []
  })
}

export function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
      (value as Record<string, unknown>)
    : null
}

export function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}
