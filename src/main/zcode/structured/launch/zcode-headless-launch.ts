import {
  resolveStructuredAgentCommand,
  type StructuredAgentCommandSettings
} from '../../../native-chat/agent-launch/structured-agent-command-resolution'
import { hasExplicitTuiLaunchCommand } from '../../../../shared/agent-launch/startup/tui-agent-launch-command-override'
import {
  readBundledZcodeAppVersion,
  zcodeBundledLaunch,
  zcodeProviderEnv
} from './zcode-runtime-resolution'
import { ZCODE_APP_SERVER_ARGS } from './zcode-structured-launch-resolution'
import { zcodeChildAllowlistedEnv } from './zcode-child-environment'
import { zcodeStructuredLaunchArgs } from './zcode-structured-launch-args'

// The zcode launch a headless operation (catalog probe, conversation fork) runs: the same
// precedence a chat session uses, without a chat child of its own.

export type ZcodeHeadlessLaunch = {
  command: string
  args: string[]
  env: Record<string, string>
  /** A packed-AppImage mount-at-launch's release; consumers invoke it in their teardown finally. */
  release?: () => Promise<boolean>
}

export async function zcodeHeadlessLaunch(
  environment: NodeJS.ProcessEnv,
  overrides?: {
    commandSettings?: StructuredAgentCommandSettings
    launchArgs?: string[]
  }
): Promise<ZcodeHeadlessLaunch> {
  const pathEnv = environment.PATH ?? environment.Path ?? null
  // An explicit command override outranks the bundle, matching the chat launch's precedence;
  // the bundle stays the no-config default so a WSL host without the CLI still reaches it.
  const bundled = hasExplicitTuiLaunchCommand(overrides?.commandSettings ?? {}, 'zcode')
    ? null
    : await zcodeBundledLaunch(pathEnv)
  const resolved = bundled
    ? null
    : resolveStructuredAgentCommand('zcode', overrides?.commandSettings ?? {}, {
        pathEnv,
        ...(environment.HOME ? { homePath: environment.HOME } : {})
      })
  const configuredArgs = zcodeStructuredLaunchArgs(overrides?.launchArgs ?? [])
  const runtime = bundled ? (bundled.args[0] ?? resolved?.command) : (resolved?.command ?? 'zcode')
  const providerEnv = zcodeProviderEnv(runtime)
  if (providerEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE === undefined) {
    const version = readBundledZcodeAppVersion(runtime)
    if (version) {
      providerEnv.ZCODE_APP_VERSION = version
    }
  }
  // The closed allowlist matches the chat launch's keep set: ambient parent secrets and proxy
  // state scrub by construction; the settings-derived proxy overlay and the launch-provided
  // names (the throwaway ZCODE_HOME a disposable backend pins) pass.
  const env = zcodeChildAllowlistedEnv(environment)
  return {
    command: bundled?.command ?? resolved!.command,
    args: [
      ...(bundled ? [...bundled.prefixArgs, ...bundled.args] : [...resolved!.prefixArgs]),
      ...configuredArgs,
      ...ZCODE_APP_SERVER_ARGS
    ],
    env: { ...env, ...bundled?.env, ...providerEnv },
    ...(bundled?.release ? { release: bundled.release } : {})
  }
}
