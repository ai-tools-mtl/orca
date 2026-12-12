import type { SessionOptionSelectChoice } from '../native-chat-session-options'

/** One picker row's secondary text: its provider, or the id when only a name collision needs separating. */
export function nativeChatModelRowDetails(
  rows: readonly SessionOptionSelectChoice[],
  name: (choice: SessionOptionSelectChoice) => string
): ReadonlyMap<string, string> {
  const counts = new Map<string, number>()
  for (const row of rows) {
    const key = name(row)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const details = new Map<string, string>()
  for (const row of rows) {
    const provider = row.provider?.trim()
    if (provider) {
      details.set(row.value, provider)
    } else if ((counts.get(name(row)) ?? 0) > 1) {
      details.set(row.value, row.description?.trim() || row.value)
    }
  }
  return details
}
