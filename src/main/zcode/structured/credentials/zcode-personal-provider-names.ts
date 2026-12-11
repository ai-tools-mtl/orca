import { readNodeFileWithinLimit } from '../../../../shared/file-content/node-bounded-file-reader'
import { readRecord, readString } from '../catalog/zcode-model-catalog-rows'

/** The bundled personal provider config is a small JSON document; bound the read. */
const MAX_PERSONAL_PROVIDER_CONFIG_BYTES = 8 * 1024 * 1024

/**
 * providerId → friendly name from the personal provider config's `providerName` rules. The
 * backend's `model.available` omits `providerLabel` for personal providers, so this is what
 * keeps their rows off bare ids ("new-provider"). Tolerant: any unreadable shape yields no names.
 */
export async function readZcodePersonalProviderNames(
  file: string | null
): Promise<ReadonlyMap<string, string>> {
  const path = file?.trim() ? file.trim() : null
  if (!path) {
    return new Map()
  }
  let parsed: unknown
  try {
    const { buffer } = await readNodeFileWithinLimit(path, MAX_PERSONAL_PROVIDER_CONFIG_BYTES, {
      regularFileOnly: true
    })
    parsed = JSON.parse(buffer.toString('utf8'))
  } catch {
    return new Map()
  }
  const rules = readRecord(
    readRecord(readRecord(parsed)?.config)?.providerConfigRules
  )?.providerRules
  const names = new Map<string, string>()
  for (const rule of Array.isArray(rules) ? rules : []) {
    const record = readRecord(rule)
    const providerId = readString(record?.providerId)
    const providerName = readString(record?.providerName)?.trim()
    if (providerId && providerName && providerName !== providerId) {
      names.set(providerId, providerName)
    }
  }
  return names
}
