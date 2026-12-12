import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import type { ZcodeAppServerConnection } from '../../app-server/zcode-app-server-connection-types'
import { ZcodeAppServerUnsupportedError } from '../../app-server/zcode-app-server-errors'
import {
  zcodeAccountProviderOfPlain,
  zcodePlanProviderId,
  type ZcodeChatCredentials
} from './zcode-chat-credentials'
import type { ZcodeDesktopFamilyGate } from '../../desktop/zcode-desktop-entitlement'

// Headless app-servers build their provider registry from the bundled builtin table, the personal
// provider config, and an ACCOUNT snapshot their host pushes over `provider/updateAccountConfig`.
// Without the push every `account:*` plan model is missing from `settings.model.available` and
// `session/setModel` fails with "Provider Registry 中不存在 Model". The snapshot must carry the
// exact `basedOnZCodeBuiltinRevision` the runtime derived from ITS OWN builtin table path; the
// hash covers the resolved path, not the bytes.
//
// The overlay mirrors the reference BuildAccount (zcode-acp hostsvc/snapshot.go): one entry per
// visible `zhipu-account` rule the desktop gate entitles, plus the plan Orca itself connected to —
// the push never needs Orca-owned credentials, so the Desktop-login route declares the same set.

type BuiltinProviderRule = {
  providerId?: string
  /** The table's own friendly provider name (the picker label). */
  providerName?: string
  config?: {
    visibility?: string
    access?: { type?: string; mode?: string; accountType?: string }
    builtinModelIds?: readonly string[]
  }
}

type BuiltinProviderTable = {
  revision?: number
  config?: {
    providerConfigRules?: {
      providerRules?: readonly BuiltinProviderRule[]
    }
  }
}

export type ZcodeBuiltinTableRead = { table: BuiltinProviderTable; file: string }

type ReadTable = ZcodeBuiltinTableRead

let tableCache: { key: string; found: ReadTable | null } | null = null

/** The builtin table the spawned runtime actually booted from, memoized by stat key. */
export function readZcodeBuiltinTable(builtinEnvPath: string | null): ReadTable | null {
  const file = builtinEnvPath?.trim() ? builtinEnvPath : null
  if (!file || !existsSync(file)) {
    return null
  }
  try {
    const { ino, size, mtimeMs, ctimeMs } = statSync(file)
    const key = `${file}\u0000${ino}:${size}:${mtimeMs}:${ctimeMs}`
    if (tableCache?.key !== key) {
      tableCache = { key, found: { table: JSON.parse(readFileSync(file, 'utf8')), file } }
    }
    return tableCache.found
  } catch {
    return null
  }
}

export function zcodeBuiltinRevision(found: ReadTable): string {
  const hash = createHash('sha256').update(resolvePath(found.file)).digest('hex')
  return `zcode-builtin:${found.table.revision ?? 0}:${hash}`
}

/** `zcode-builtin` marker of the standalone-account refusal, so starts can retry on a bundle. */
const STANDALONE_ACCOUNT_MARKER = /Standalone Account|本进程管理/u

export function isZcodeStandaloneAccountRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ZcodeAppServerRequestError' &&
    STANDALONE_ACCOUNT_MARKER.test(error.message)
  )
}

/** One account-provider rule of the builtin table, read verbatim (snapshot.go builtinProviderRule). */
export type ZcodeBuiltinAccountRule = {
  providerId: string
  /** The entitlement family the gate keys on (`access.accountType`): `zai` | `bigmodel`. */
  family: string
  /** The connection kind the desktop selection must equal (`access.mode`). */
  mode: string
  accessType: string
  modelIds: readonly string[]
  /** False only for the synthetic connected-plan entry (the table carries no rule for it). */
  fromTable: boolean
}

/** The visible `zhipu-account` rules; hidden rules and other access types stay out (desktop parity). */
export function readZcodeBuiltinAccountRules(found: ReadTable): readonly ZcodeBuiltinAccountRule[] {
  const rules = found.table.config?.providerConfigRules?.providerRules ?? []
  return rules.flatMap((rule) => {
    const providerId = readString(rule?.providerId)
    const access = rule?.config?.access
    const accessType = readString(access?.type)
    if (!providerId || accessType !== 'zhipu-account' || rule?.config?.visibility === 'hidden') {
      return []
    }
    return [
      {
        providerId,
        family: readString(access?.accountType) ?? '',
        mode: readString(access?.mode) ?? '',
        accessType,
        modelIds: rule?.config?.builtinModelIds ?? [],
        fromTable: true
      }
    ]
  })
}

/** providerId → the builtin table's own `providerName` (the friendly picker label of an account
 *  provider the host did not push); empty names and entries equal to the id are skipped. */
export function readZcodeBuiltinProviderNames(found: ReadTable): ReadonlyMap<string, string> {
  const rules = found.table.config?.providerConfigRules?.providerRules ?? []
  const names = new Map<string, string>()
  for (const rule of rules) {
    const providerId = readString(rule?.providerId)
    const providerName = readString(rule?.providerName)?.trim()
    if (providerId && providerName && providerName !== providerId) {
      names.set(providerId, providerName)
    }
  }
  return names
}

/** The models the builtin table declares for `providerId`; absent means the push omits them.
 *  The mirror's single-provider fallback (a refused push's runtime-owned catalog) reads through it. */
export function zcodeBuiltinModelIds(found: ReadTable, providerId: string): readonly string[] {
  return readZcodeBuiltinAccountRules(found)
    .filter((rule) => rule.providerId === providerId)
    .flatMap((rule) => rule.modelIds)
}

/** The account spelling of a plain selection's plan catalog: the builtin table's model ids for
 *  the account provider the plain id binds through (the reference front.go binding). Empty for
 *  an id with no recorded pair — the picker then keeps its plain rows only. */
export function zcodeMirroredPlanModels(
  found: ReadTable,
  plainProviderId: string | null
): readonly { providerId: string; modelId: string }[] {
  const accountProviderId = plainProviderId ? zcodeAccountProviderOfPlain(plainProviderId) : null
  return accountProviderId === null
    ? []
    : zcodeBuiltinModelIds(found, accountProviderId).map((modelId) => ({
        providerId: accountProviderId,
        modelId
      }))
}

/**
 * The entitled rules the account overlay declares (BuildAccount parity): the plan Orca connected
 * to always joins, and a table rule joins when the desktop gate passes — the selected connection
 * kind equals the rule's mode, the family is not apiKey-mode, and its oauth login is present.
 * The gate may only omit (family, mode) pairs, never edit entries (T-06-09).
 */
export function filterZcodeEntitledRules(
  rules: readonly ZcodeBuiltinAccountRule[],
  gate: ZcodeDesktopFamilyGate | null,
  connectedProviderId: string | null
): readonly ZcodeBuiltinAccountRule[] {
  // Only a plan-typed (account) credential binds the connected plan; a plain zai-api key never
  // synthesizes or entitles an account rule.
  const connectedAccountProviderId =
    connectedProviderId !== null && connectedProviderId.startsWith('account:')
      ? connectedProviderId
      : null
  const entitled = rules.filter(
    (rule) => rule.providerId === connectedAccountProviderId || zcodeDesktopGatePasses(rule, gate)
  )
  if (
    connectedAccountProviderId !== null &&
    !entitled.some((rule) => rule.providerId === connectedAccountProviderId)
  ) {
    // The connected plan's rule is missing from this table: entitle it bare, exactly as the
    // single-provider push did (access only, no builtinModelIds).
    entitled.push({
      providerId: connectedAccountProviderId,
      family: '',
      mode: '',
      accessType: 'zhipu-account',
      modelIds: [],
      fromTable: false
    })
  }
  return entitled
}

function zcodeDesktopGatePasses(
  rule: ZcodeBuiltinAccountRule,
  gate: ZcodeDesktopFamilyGate | null
): boolean {
  if (gate === null || !rule.fromTable) {
    return false
  }
  // kind_ok: the selected connection kind equals the rule's mode exactly (familysel.go:84-85);
  // an absent mode decodes as empty and never matches a selected kind.
  if (gate.kindByFamily[rule.family] !== rule.mode) {
    return false
  }
  // mode_ok: strict inequality against the explicit apiKey value — an absent entry passes
  // (familysel.go:88-89).
  if (gate.modesByFamily[rule.family] === 'apiKey') {
    return false
  }
  return gate.tokenFamilies.includes(rule.family)
}

/**
 * The strict envelope one push carries, built pure: `providers`/`states` per entitled rule
 * (builtinModelIds verbatim from the table), the revision echo fields over the same table read.
 * `declaredModels` is the picker menu the push makes selectable.
 */
export function buildZcodeAccountConfigPayload(
  table: ReadTable,
  entitledRules: readonly ZcodeBuiltinAccountRule[],
  revision: string
): {
  payload: Record<string, unknown>
  declaredModels: readonly { providerId: string; modelId: string }[]
} {
  const providers: Record<string, unknown> = {}
  const states: Record<string, unknown> = {}
  for (const rule of entitledRules) {
    providers[rule.providerId] = {
      ...(rule.fromTable ? { builtinModelIds: [...rule.modelIds] } : {}),
      access: { type: rule.accessType, entitled: true }
    }
    states[rule.providerId] = { availability: 'available', entitled: true, current: true }
  }
  return {
    payload: {
      revision,
      basedOnZCodeBuiltinRevision: zcodeBuiltinRevision(table),
      providers,
      states
    },
    declaredModels: entitledRules.flatMap((rule) =>
      rule.modelIds.map((modelId) => ({ providerId: rule.providerId, modelId }))
    )
  }
}

const NO_PUSH: {
  pushed: false
  refusedStandaloneAccount: false
  refusedUnsupported: false
  attempted: false
  declaredModels: readonly { providerId: string; modelId: string }[]
} = {
  pushed: false,
  refusedStandaloneAccount: false,
  refusedUnsupported: false,
  attempted: false,
  declaredModels: []
}

/**
 * Push the account snapshot so the session's model registry carries every entitled plan's models.
 * Best effort: a refusal leaves third-party models only; an unknown method is a quiet no-op. The
 * declared model ids ride along: the backend's own `model.available` lists only the selection, so
 * the push's list is what a chat's picker builds its menu from. Runs with desktop-gate rules
 * alone — Orca-owned credentials widen, never gate, the set.
 */
export async function pushZcodeAccountConfig(
  connection: ZcodeAppServerConnection,
  table: ReadTable | null,
  credentials: ZcodeChatCredentials | null,
  gate: ZcodeDesktopFamilyGate | null = null,
  servableProviderIds?: readonly string[],
  timeoutMs = 10_000
): Promise<{
  pushed: boolean
  refusedStandaloneAccount: boolean
  refusedUnsupported: boolean
  /** The request reached the wire; false means there was nothing to push (no table/rules/key). */
  attempted: boolean
  declaredModels: readonly { providerId: string; modelId: string }[]
}> {
  if (!table) {
    return NO_PUSH
  }
  const gateEntitled = filterZcodeEntitledRules(
    readZcodeBuiltinAccountRules(table),
    gate,
    credentials ? zcodePlanProviderId(credentials.site) : null
  )
  // A rule this host can serve no key for is omitted: declaring it would arm runtime-header asks
  // the host cannot answer, and the runtime's own Desktop login already owns that provider.
  const entitledRules = servableProviderIds
    ? gateEntitled.filter((rule) => servableProviderIds.includes(rule.providerId))
    : gateEntitled
  if (entitledRules.length === 0) {
    return NO_PUSH
  }
  const { payload, declaredModels } = buildZcodeAccountConfigPayload(
    table,
    entitledRules,
    `account:orca:${Date.now()}`
  )
  try {
    await connection.request('provider/updateAccountConfig', payload, { timeoutMs })
    return {
      pushed: true,
      refusedStandaloneAccount: false,
      refusedUnsupported: false,
      attempted: true,
      declaredModels
    }
  } catch (error) {
    if (isZcodeStandaloneAccountRefusal(error)) {
      return {
        pushed: false,
        refusedStandaloneAccount: true,
        refusedUnsupported: false,
        attempted: true,
        declaredModels
      }
    }
    if (error instanceof ZcodeAppServerUnsupportedError) {
      return {
        pushed: false,
        refusedStandaloneAccount: false,
        refusedUnsupported: true,
        attempted: true,
        declaredModels
      }
    }
    // Transient failures never block the chat; callers decide whether to retry.
    return {
      pushed: false,
      refusedStandaloneAccount: false,
      refusedUnsupported: false,
      attempted: true,
      declaredModels
    }
  }
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}
