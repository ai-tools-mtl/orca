import { agentSessionProviderHandleChainHead } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { agentSessionProviderHandleKey } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { pendingAgentSessionRewindFork } from '../../../../shared/agent-session/lifecycle/rewind/agent-session-rewind'
import { hasExplicitTuiLaunchCommand } from '../../../../shared/agent-launch/startup/tui-agent-launch-command-override'
import {
  resolveStructuredAgentCommand,
  type StructuredAgentCommand
} from '../../../native-chat/agent-launch/structured-agent-command-resolution'
import type { StructuredAgentLaunchPartResolver } from '../../../runtime/agent-session/launch/structured-agent-launch-composition'
import {
  LEGACY_NATIVE_CHAT_VISUALS_DIR_ENV,
  NATIVE_CHAT_SCRATCH_DIR_ENV
} from '../../../native-chat/conversation-files/native-chat-visuals-delivery'
import { linkedSkillsSection } from '../../../native-chat/native-chat-skill-roots'
import { withSessionMcpToolsEnv } from '../../../mcp-servers/session-mcp-tools'
import { zcodeBotMcpServers } from '../../../bots/bot-tools-zcode'
import { zcodeStructuredLaunchArgs } from './zcode-structured-launch-args'
import { zcodeDesktopEnvKeys } from './zcode-child-environment'
import {
  readBundledZcodeAppVersion,
  zcodeBundledLaunch,
  zcodeProviderEnv
} from './zcode-runtime-resolution'
import type {
  ZcodeLaunchModel,
  ZcodeStructuredLaunch
} from '../session-lifecycle/zcode-structured-session-state'
import {
  ZCODE_PLAN_PLAIN_PROVIDER_IDS,
  ZCODE_PLAN_PROVIDER_IDS
} from '../credentials/zcode-chat-credentials'
import type { ZcodePlanSite } from '../../../../shared/agent-accounts/usage-credentials/zcode-plan-sites'

export const ZCODE_APP_SERVER_ARGS = ['app-server', '--stdio'] as const

export type ZcodeStructuredLaunchPartDeps = {
  resolveLaunchArgs: () => Promise<string[]> | string[]
  resolveCommand?: (options?: {
    pathEnv?: string | null
    homePath?: string
  }) => StructuredAgentCommand
}

/**
 * Parse a model option value (`providerId/modelId`) back into a session/create selection.
 * Values without the separator are not zcode selections and launch with zcode's own default.
 */
export function parseZcodeModelOption(value: string): ZcodeLaunchModel | null {
  const separator = value.indexOf('/')
  if (separator <= 0 || separator === value.length - 1) {
    return null
  }
  const providerId = value.slice(0, separator)
  const modelId = value.slice(separator + 1)
  return /^[a-z0-9:_-]+$/i.test(providerId) && /^[A-Za-z0-9._-]+$/.test(modelId)
    ? { providerId, modelId }
    : null
}

export function formatZcodeModelOption(model: { providerId: string; modelId: string }): string {
  return `${model.providerId}/${model.modelId}`
}

/**
 * The zai-api → account binding (row 42, PLAN-06; the reference front.go:1401-1404 semantics,
 * ported): while plan credentials are in use, a saved selection whose provider is the
 * credentials' family's plain-provider shape (`zai-api`) binds as the account provider, with
 * the saved model id and effort untouched. Exact-string family match (A-R8-3): a
 * bigmodel-plan credential never captures a zai-api selection. The saved parse's contract
 * stands (A-R8-2) — a selection the parser rejected never reaches this function, and an
 * account-provider selection is not the plain shape, so both pass through unchanged. Pure:
 * a launch-time binding computed from the stored value and the resolved credentials — the
 * stored selection is never rewritten.
 *
 * THE TEXT-TASK MIRROR, RECORDED AS A CONTRACT (the reference's texttask/auth.go:53-59
 * semantics, recorded where the binding lives): the text-task arm runs the runtime's own
 * default selection and carries no explicit-model parameter, so there is nothing to bind
 * today; an explicit-model text-task path, if one ever exists, resolves through this same
 * pure function.
 */
export function bindZcodeSavedModelToAccountProvider(
  saved: ZcodeLaunchModel,
  accountProviderId: string | null
): ZcodeLaunchModel {
  const site = (Object.keys(ZCODE_PLAN_PROVIDER_IDS) as ZcodePlanSite[]).find(
    (candidate) => ZCODE_PLAN_PROVIDER_IDS[candidate] === accountProviderId
  )
  const accountProvider = site ? ZCODE_PLAN_PROVIDER_IDS[site] : undefined
  const plainProviderId = site ? ZCODE_PLAN_PLAIN_PROVIDER_IDS[site] : undefined
  if (!accountProvider || !plainProviderId || saved.providerId !== plainProviderId) {
    return saved
  }
  return {
    providerId: accountProvider,
    modelId: saved.modelId,
    ...(saved.reasoningLevel ? { reasoningLevel: saved.reasoningLevel } : {})
  }
}

/** The launch's model field resolved through the account binding (row 42) — launch-time only. */
export function bindZcodeLaunchModel(
  launch: ZcodeStructuredLaunch,
  accountProviderId: string | null
): ZcodeStructuredLaunch {
  return launch.model && accountProviderId
    ? { ...launch, model: bindZcodeSavedModelToAccountProvider(launch.model, accountProviderId) }
    : launch
}

// The inherited-delete list and the keep set live in the closed child-environment allowlist
// module (D-15): the four headless consumers keep their call shapes through this re-export.
export {
  ZCODE_CHILD_LAUNCH_PROVIDED_ENV_KEYS,
  ZCODE_CHILD_PROXY_ENV_KEYS,
  zcodeChildAllowlistedEnv,
  zcodeChildEnvKeepSet,
  zcodeChildPlatformEnvKeys,
  zcodeConfiguredProxyEnvNames,
  zcodeDesktopEnvKeys
} from './zcode-child-environment'

/** Derive resume identity from the durable record; zcode pins its own account home. */
export function zcodeStructuredLaunchPart(
  deps: ZcodeStructuredLaunchPartDeps
): StructuredAgentLaunchPartResolver<ZcodeStructuredLaunch> {
  return async (basis) => {
    const { record } = basis
    const environment = await basis.environment()
    const args = [
      ...zcodeStructuredLaunchArgs(await deps.resolveLaunchArgs()),
      ...ZCODE_APP_SERVER_ARGS
    ]
    const head = agentSessionProviderHandleChainHead(record.providerHandleChain)
    // An explicitly configured command outranks automatic discovery: the user pinned the
    // runtime they want, so the bundle must not silently shadow it. The bundle remains the
    // discovery default without a config — a WSL host can lack the CLI while the bundle still
    // works, and CLI resolution throws cliMissing there.
    const bundled = hasExplicitTuiLaunchCommand(basis.commandSettings(), 'zcode')
      ? null
      : await zcodeBundledLaunch(environment.PATH ?? environment.Path)
    const resolved = bundled
      ? null
      : deps.resolveCommand
        ? deps.resolveCommand({
            pathEnv: environment.PATH ?? environment.Path ?? null,
            ...(environment.HOME ? { homePath: environment.HOME } : {})
          })
        : resolveStructuredAgentCommand('zcode', basis.commandSettings(), {
            pathEnv: environment.PATH ?? environment.Path ?? null,
            ...(environment.HOME ? { homePath: environment.HOME } : {})
          })
    // The provider tables follow the runtime that actually boots: the bundle's own table for a
    // bundled launch, the CLI's for a CLI launch. The bundle's env (its app version) merges in
    // first so a bundled chat keeps the gateway's User-Agent even when a builtin table exists.
    const providerEnv = {
      ...bundled?.env,
      ...zcodeProviderEnv(
        bundled ? (bundled.args[0] ?? resolved?.command ?? 'zcode') : (resolved?.command ?? 'zcode')
      )
    }
    if (providerEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE === undefined) {
      // A .cjs runtime without a builtin table next to it still needs an app version for the
      // gateway's User-Agent check; the entry name itself is the identity here.
      const version = readBundledZcodeAppVersion(
        bundled ? (bundled.args[0] ?? resolved?.command) : (resolved?.command ?? 'zcode')
      )
      if (version) {
        providerEnv.ZCODE_APP_VERSION = version
      }
    }
    // ZCode loads no linked skills folder, so every linked project's skills reach it as a list.
    const linkedSkills = await basis.linkedSkills()
    const instructions = await basis.instructions(
      linkedSkillsSection(linkedSkills.projects, linkedSkills.projects)
    )
    const tools = await basis.toolServers()
    const model = parseZcodeModelOption(record.options?.model ?? '')
    // The session tools' additions (relay token, loopback NO_PROXY) are launch-provided: the
    // inherited-delete list is computed over the final launch env so their names stay off it.
    const finalEnv = withSessionMcpToolsEnv({ ...environment }, tools)
    const desktopEnvKeys = zcodeDesktopEnvKeys(environment, { ...providerEnv, ...finalEnv })
    const env = { ...finalEnv }
    for (const key of desktopEnvKeys) {
      delete env[key]
    }
    const command = bundled
      ? {
          command: bundled.command,
          prefixArgs: bundled.prefixArgs,
          args: [...bundled.args, ...args]
        }
      : {
          command: resolved!.command,
          prefixArgs: resolved!.prefixArgs,
          args: [...resolved!.prefixArgs, ...args]
        }
    return {
      launch: {
        command: command.command,
        prefixArgs: command.prefixArgs,
        args: command.args,
        ...(basis.permissionMode === 'own'
          ? {}
          : { permissionMode: basis.permissionMode ?? 'ask' }),
        model: model ? withSavedEffort(model, record.options?.effort) : null,
        // An owed rewind fork outranks the head: the chat continues in the fork zcode built, and
        // the open must report that continuation as a fork of the head the chain still holds.
        resumeSessionId:
          pendingAgentSessionRewindFork(record.rewind, head?.handle.nativeId)?.sessionId ??
          head?.handle.nativeId ??
          null,
        ...(head && pendingAgentSessionRewindFork(record.rewind, head.handle.nativeId)
          ? { forkedFromKey: agentSessionProviderHandleKey(head.handle) }
          : {}),
        // A packed-AppImage mount-at-launch releases with the child (the teardown's finally).
        ...(bundled?.release ? { release: bundled.release } : {}),
        providerEnv,
        instructions,
        mcpServers: zcodeBotMcpServers(tools),
        readOnly: basis.readOnly
      },
      env,
      // Clear the enclosing desktop's runtime env plus inherited scratch paths.
      inheritedEnvToDelete: [
        ...desktopEnvKeys,
        NATIVE_CHAT_SCRATCH_DIR_ENV,
        LEGACY_NATIVE_CHAT_VISUALS_DIR_ENV
      ],
      cliRuntimeCommand: resolved?.command
    }
  }
}

function withSavedEffort(model: ZcodeLaunchModel, effort: string | undefined): ZcodeLaunchModel {
  return effort ? { ...model, reasoningLevel: effort } : model
}
