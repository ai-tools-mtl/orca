/** The zcode picker's provider groups: account plan rules, plain API providers, personal ones. */
export type ModelProviderGroup = 'coding-plan' | 'api' | 'personal'

export const MODEL_PROVIDER_GROUP_ORDER: readonly ModelProviderGroup[] = [
  'coding-plan',
  'api',
  'personal'
]

export const MODEL_PROVIDER_GROUP_LABELS: Readonly<Record<ModelProviderGroup, string>> = {
  'coding-plan': 'Coding Plan',
  api: 'API',
  personal: 'Personal'
}

/** The picker's provider groups (empty ones omitted, fixed order); null keeps one flat list when
 *  no row names a group (other agents' catalogs). */
export function modelProviderGroups<T extends { providerGroup?: ModelProviderGroup }>(
  rows: readonly T[]
): readonly { group: ModelProviderGroup; rows: T[] }[] | null {
  if (!rows.some((row) => row.providerGroup !== undefined)) {
    return null
  }
  const buckets = new Map<ModelProviderGroup, T[]>(
    MODEL_PROVIDER_GROUP_ORDER.map((group) => [group, []])
  )
  for (const row of rows) {
    buckets.get(row.providerGroup ?? 'api')?.push(row)
  }
  return MODEL_PROVIDER_GROUP_ORDER.flatMap((group) => {
    const grouped = buckets.get(group) ?? []
    return grouped.length > 0 ? [{ group, rows: grouped }] : []
  })
}
