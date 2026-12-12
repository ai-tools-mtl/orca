import type {
  StructuredAgentAdapterContext,
  StructuredAgentRuntimeAdapter
} from '../../../runtime/agent-session/installation/structured-agent-runtime-registration-types'
import {
  composeStructuredLaunch,
  structuredAgentLaunchSources
} from '../../../runtime/agent-session/launch/structured-agent-launch-composition'
import { ZcodeStructuredSessionAdapter } from './zcode-structured-session-adapter'
import { ZcodeAtRestCommandCatalog } from '../catalog/zcode-at-rest-commands'
import { ZcodeNamingRuns } from '../naming/zcode-naming-run'
import { zcodeStructuredLaunchPart } from '../launch/zcode-structured-launch-resolution'
import { ZCODE_STRUCTURED_AGENT } from '../launch/zcode-structured-agent-definition'
import {
  resolveZcodeChatCredentialOutcome,
  resolveZcodeChatCredentials
} from '../credentials/zcode-chat-credentials'

/** The runtime registration's zcode adapter: one app-server child per chat, PR-owned wiring. */
export function createZcodeAdapter(
  context: StructuredAgentAdapterContext
): StructuredAgentRuntimeAdapter {
  const { deps, host } = context
  return new ZcodeStructuredSessionAdapter({
    resolveCommandSettings: deps.resolveAgentCommandSettings,
    // Disposable fork/rewind backends need the same per-agent overlay a live chat launch gets.
    resolveEnvironment: () => context.environment.resolveAgentEnvironment('zcode'),
    atRestCommands: new ZcodeAtRestCommandCatalog({
      resolveEnvironment: () => context.environment.resolveAgentEnvironment('zcode'),
      resolveCommandSettings: deps.resolveAgentCommandSettings,
      resolveWorkspacePath: deps.resolveWorkspacePath
    }),
    namingRuns: new ZcodeNamingRuns({
      resolveEnvironment: () => context.environment.resolveAgentEnvironment('zcode'),
      resolveCommandSettings: deps.resolveAgentCommandSettings,
      resolveChatCredentials: () =>
        resolveZcodeChatCredentials({
          site: deps.resolveZcodeChatPlanSite?.(),
          exchangeEnabled: deps.resolveZcodeDesktopLoginExchangeEnabled?.() === true
        }),
      ...(deps.observeZcodeTextTaskWire ? { observe: deps.observeZcodeTextTaskWire } : {})
    }),
    resolveLaunch: composeStructuredLaunch(
      ZCODE_STRUCTURED_AGENT,
      structuredAgentLaunchSources(context),
      zcodeStructuredLaunchPart({
        resolveLaunchArgs: () => deps.resolveLaunchArgs('zcode')
      })
    ),
    resolveChatCredentials: () =>
      resolveZcodeChatCredentials({
        site: deps.resolveZcodeChatPlanSite?.(),
        exchangeEnabled: deps.resolveZcodeDesktopLoginExchangeEnabled?.() === true
      }),
    // The runtime host owns the picker catalog (the same listing the picker reads); its entries
    // carry the per-model effort menus the live registry facts can omit (SubQ Savant's 'enabled').
    resolveModelEfforts: async (workspacePath) => {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the runtime host's own catalog service (runtime-structured-agent-host.ts) is not part of the narrow host interface.
      const runtimeHost = host() as unknown as {
        structuredAgentModelCatalog?: () => Promise<{
          read: (input: {
            agent: string
            workspacePath: string
            waitForListing: boolean
            progress: boolean
          }) => Promise<{
            models?: readonly {
              id: string
              efforts?: readonly { value: string; label: string }[]
            }[]
          }>
        } | null>
      } | null
      const catalog = await runtimeHost?.structuredAgentModelCatalog?.()
      if (!catalog) {
        return new Map()
      }
      const listing = await catalog.read({
        agent: 'zcode',
        workspacePath,
        waitForListing: false,
        progress: false
      })
      return new Map((listing.models ?? []).map((model) => [model.id, model.efforts ?? []]))
    },
    // The chat-open resolve rides the outcome form so a coded exchange refusal threads to the
    // session's one say-so row; naming and forks keep the silent wrapper above.
    resolveChatCredentialOutcome: () =>
      resolveZcodeChatCredentialOutcome({
        site: deps.resolveZcodeChatPlanSite?.(),
        exchangeEnabled: deps.resolveZcodeDesktopLoginExchangeEnabled?.() === true
      }),
    logger: deps.logger,
    onEvent: (event) => {
      // The lifecycle arms carry the fence; the translator's plain `ended` is diagnostics only.
      if ('fence' in event) {
        context.deliverLifecycle(event)
      }
    },
    onChildWorkEvidence: (sessionId, evidence, producer) =>
      host()?.publishChildWorkEvidence(sessionId, evidence, producer),
    onDispatchSettledLate: (settlement) => context.followUps.onDispatchSettledLate(settlement)
  })
}
