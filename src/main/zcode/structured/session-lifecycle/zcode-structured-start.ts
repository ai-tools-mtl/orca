import type { StructuredAgentSessionEventSink } from '../../../native-chat/agent-session-wire/journal-ingress/structured-agent-session-event-sink'
import { providerSpawnedProcessIdentity } from '../../../provider-process/provider-spawned-process-identity'
import type { AgentSessionProcessIdentity } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import {
  createStructuredAgentSessionLogger,
  type StructuredAgentSessionLogger
} from '../../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { AgentSessionPreSpawnError } from '../../../native-chat/agent-session-wire/providers/structured-agent-session-adapter-errors'
import type { StructuredAgentSessionAcquireInput } from '../../../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import { providerTimelineSink } from '../../../native-chat/agent-session-timeline/provider-timeline-plan'
import { spawnZcodeAppServerConnection } from '../../app-server/zcode-app-server-connection'
import type { ZcodeAppServerConnection } from '../../app-server/zcode-app-server-connection-types'
import { agentSessionFailureFact } from '../../../../shared/agent-session/failures/agent-session-failure'
import {
  agentSessionStartFailure,
  type AgentSessionStartAnswer,
  type AgentSessionStartFailure
} from '../../../native-chat/agent-session-wire/startup/structured-agent-session-start-failure'
import { ZcodeAppServerRequestError } from '../../app-server/zcode-app-server-errors'
import {
  filterZcodeEntitledRules,
  pushZcodeAccountConfig,
  readZcodeBuiltinAccountRules,
  readZcodeBuiltinTable
} from '../credentials/zcode-account-config-push'
import { resolveZcodeProviderCredentials } from '../credentials/zcode-family-credentials'
import { resolveZcodeDesktopFamilyGate } from '../../desktop/zcode-desktop-entitlement'
import type { ZcodeProviderCredential } from '../credentials/zcode-family-credentials'
import type { ZcodeDesktopFamilyGate } from '../../desktop/zcode-desktop-entitlement'
import { ZcodeStructuredSession } from './zcode-structured-session'
import {
  awaitStorageReady,
  STORAGE_READY_ATTEMPT_TIMEOUT_MS
} from './zcode-structured-storage-ready'
import { bindZcodeLaunchModel } from '../launch/zcode-structured-launch-resolution'
import { readZcodeCrashRestartCoordinator } from './zcode-crash-restart'
import type { ZcodeSendSettlement } from '../turns/zcode-structured-turns'
import type { ZcodeChatCredentialOutcome } from '../credentials/zcode-chat-credentials'
import type {
  ZcodeStructuredLaunch,
  ZcodeStructuredSessionAdapterDeps
} from './zcode-structured-session-state'

// Start one zcode app-server child per acquisition, routed to its session from spawn time. The
// account push decides the chat's model inventory; a CLI that refuses it (standalone-account
// runtimes) starts anyway — bundle-first launches already prefer the runtime that accepts it.

export type ZcodeStartedChild = {
  session: ZcodeStructuredSession
  process: AgentProcessIdentity
  generation: string
}

export async function startZcodeStructuredSession(input: {
  acquire: StructuredAgentSessionAcquireInput
  deps: ZcodeStructuredSessionAdapterDeps
  launch: ZcodeStructuredLaunch
  generation: string
  events: StructuredAgentSessionEventSink | undefined
  forceClose: (sessionId: string, reason: string) => void
  /** A cleanup whose exit proof failed; release and shutdown keep reaping the retained child. */
  retainFailedStart: (sessionId: string, session: ZcodeStructuredSession) => void
  onSettled: (settlement: ZcodeSendSettlement) => void
  /** The adapter's start-failure registry, so a dead child's open answers with its verdict. */
  recordStartFailure: (failure: AgentSessionStartFailure) => void
}): Promise<ZcodeStartedChild> {
  const { acquire, deps, events } = input
  // The chat-open resolve rides the outcome form when wired: the coded exchange refusal threads
  // to the session beside the credentials, so its one say-so row publishes through the sieve.
  const chatOutcome = (await deps.resolveChatCredentialOutcome?.()) ?? {
    credentials: await deps.resolveChatCredentials(),
    exchangeRefusal: null
  }
  const chatCredentials = chatOutcome.credentials
  // The zai-api rebind (row 42, PLAN-06): the launch's model resolves through the binding here,
  // where the credential outcome and the launch are both in hand — before the child spawns, so
  // the session opens bound. Launch-time only; the stored selection is never rewritten.
  const launch = bindZcodeLaunchModel(input.launch, chatCredentials?.providerId ?? null)
  // The Desktop-login gate (familysel port) read once per start: its entitled rules join the
  // connected plan in the account push and scope the per-family runtime-header answers. The
  // builtin table rides the same launch the child will boot from, so one read serves both.
  const familyGate = await resolveZcodeDesktopFamilyGate()
  const table = readZcodeBuiltinTable(launch.providerEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? null)
  const entitledRules = filterZcodeEntitledRules(
    table ? readZcodeBuiltinAccountRules(table) : [],
    familyGate,
    chatCredentials?.providerId ?? null
  )
  const providerCredentials = await resolveZcodeProviderCredentials({
    credentials: chatCredentials,
    rules: entitledRules
  })
  const entitledProviderIds = entitledRules.map((rule) => rule.providerId)
  const logger = deps.logger ?? createStructuredAgentSessionLogger()
  const sink = events ? providerTimelineSink(events) : null
  if (!sink) {
    throw new AgentSessionPreSpawnError(new Error('zcode chats need a journal sink'))
  }
  const child = await spawnWiredChild(input, logger, launch, chatOutcome, {
    familyGate,
    providerCredentials,
    entitledProviderIds
  }).catch(async (error: unknown) => {
    // A spawn that never produced a child still owns the mount-at-launch it resolved.
    await launch.release?.().catch(() => undefined)
    throw error
  })
  // Whether this runtime accepts the host's account push decides its model inventory, so probe
  // it here while the start can still switch to the desktop runtime.
  // The child already exists before readiness settles: cancellation or a readiness failure
  // must close it here, while this function is still its only owner.
  const probe = await awaitStorageReady(
    child.connection,
    child.whenServerAsks,
    () =>
      pushZcodeAccountConfig(
        child.connection,
        table,
        chatCredentials,
        familyGate,
        providerCredentials.map((row) => row.providerId),
        STORAGE_READY_ATTEMPT_TIMEOUT_MS
      ),
    acquire.signal
  ).catch(async (error: unknown) => {
    // A close that cannot prove exit leaves the child alive: retain it so release and
    // shutdown can still reap it, instead of discarding an owned process.
    const proven = await child.connection.close().catch(() => false)
    if (!proven) {
      input.retainFailedStart(acquire.identity.sessionId, child.session)
    }
    throw error
  })
  // A refused push's declared ids are not selectable on this runtime; only a landed push menus them.
  child.session.declareModels(probe.pushed ? probe.declaredModels : [])
  child.session.accountPushed = probe.pushed
  // A rejected process identity (persist failure) must not orphan the running app-server: the
  // adapter owns nothing until sessions.set, so this function closes the child like the
  // readiness path does.
  const process = await child.process.catch(async (error: unknown) => {
    const proven = await child.connection.close().catch(() => false)
    if (!proven) {
      input.retainFailedStart(acquire.identity.sessionId, child.session)
    }
    throw error
  })
  return {
    session: child.session,
    process,
    generation: input.generation
  }
}

type WiredChild = {
  connection: ZcodeAppServerConnection
  session: ZcodeStructuredSession
  launch: ZcodeStructuredLaunch
  process: Promise<AgentProcessIdentity>
  /** Resolves on the backend's first server→client ask — its own readiness announcement. */
  whenServerAsks: Promise<void>
}

type AgentProcessIdentity = AgentSessionProcessIdentity

async function spawnWiredChild(
  input: {
    acquire: StructuredAgentSessionAcquireInput
    deps: ZcodeStructuredSessionAdapterDeps
    launch: ZcodeStructuredLaunch
    generation: string
    events: StructuredAgentSessionEventSink | undefined
    forceClose: (sessionId: string, reason: string) => void
    onSettled: (settlement: ZcodeSendSettlement) => void
    recordStartFailure: (failure: AgentSessionStartFailure) => void
  },
  logger: StructuredAgentSessionLogger,
  launch: ZcodeStructuredLaunch,
  chatOutcome: ZcodeChatCredentialOutcome,
  familyWiring: {
    familyGate: ZcodeDesktopFamilyGate | null
    providerCredentials: readonly ZcodeProviderCredential[]
    entitledProviderIds: readonly string[]
  }
): Promise<WiredChild> {
  const { acquire, deps, events } = input
  const identity = providerSpawnedProcessIdentity(
    acquire,
    'zcode app-server',
    deps.readProcessStartTime
  )
  // Frames can arrive before the session object exists; route them through this holder. The
  // backend's first ask still counts, so readiness detection covers the pre-session window.
  let announceServerAsk: (() => void) | null = null
  const whenServerAsks = new Promise<void>((resolve) => {
    announceServerAsk = resolve
  })
  // The reader starts before the session routes are installed: everything that lands in that
  // window is buffered here and replayed once the session can answer — a dropped bootstrap ask
  // would leave zcode waiting for a reply that never comes.
  const earlyNotifications: { method: string; params: unknown }[] = []
  const earlyServerRequests: { method: string; params: unknown; id: number | string }[] = []
  let routes: {
    notification: (method: string, params: unknown) => void
    serverRequest: (method: string, params: unknown, id: number | string) => void
  } = {
    notification: (method, params) => {
      earlyNotifications.push({ method, params })
    },
    serverRequest: (method, params, id) => {
      announceServerAsk?.()
      earlyServerRequests.push({ method, params, id })
    }
  }
  let child: WiredChild | null = null
  const connection = await spawnZcodeAppServerConnection(
    {
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      // The composed agent environment carries the seal and PATH; provider tables ride on top.
      env: { ...launch.env, ...launch.providerEnv },
      envToDelete: launch.envToDelete
    },
    {
      onNotification: (method, params) => routes.notification(method, params),
      onServerRequest: (request) =>
        routes.serverRequest(request.method, request.params, request.id),
      onUnhandledFrame: (kind, payload) => {
        logger.warn('zcode app-server sent an unreadable frame', {
          scope: 'zcode-frame-unhandled',
          kind,
          payload
        })
      },
      onSpawned: (pid) => identity.onSpawned(pid),
      onExit: (error) => {
        const session = child?.session
        session?.markEnded(deps.now?.() ?? Date.now())
        // The launch teardown's finally for a mount-at-launch: the mount lives as long as the
        // child, requested close and unexpected exit alike (the release itself is idempotent).
        void launch.release?.().catch(() => undefined)
        // A child that died on its own before open answers for the start with its verdict.
        if (!session?.closeRequested) {
          input.recordStartFailure(zcodeStartFailure(error))
        }
        // The coded ended event, the exact pre-port shape on every path (the crash-window's
        // exhaustion delivery included).
        const deliverEnded = (reason: string, cause: 'requested-close' | 'unexpected-exit') =>
          deps.onEvent?.({
            type: 'ended',
            sessionId: acquire.identity.sessionId,
            fence: acquire.fence,
            acquisitionGeneration: input.generation,
            reason,
            cause,
            failure: agentSessionFailureFact('providerExited'),
            observedAt: deps.now?.() ?? Date.now()
          })
        // The crash-window consult (D-16): only the unexpected-exit arm asks the window
        // machine — a requested close never restarts. Inside the window the coordinator owns
        // the aftermath (the back-off, the re-launch through the chat's own launch resolution
        // and the coded ended delivery if the window exhausts); outside it, without a
        // coordinator, or on a requested close the ended event is delivered exactly as before
        // the port, the interrupted turn's sends already settled through the existing path.
        const restartHandled =
          session !== undefined &&
          !session.closeRequested &&
          (readZcodeCrashRestartCoordinator(deps)?.onUnexpectedExit({
            sessionId: acquire.identity.sessionId,
            previousSession: session,
            error,
            deliverEnded: (reason) => deliverEnded(reason, 'unexpected-exit')
          }) ??
            false)
        if (restartHandled) {
          return
        }
        deliverEnded(error.message, session?.closeRequested ? 'requested-close' : 'unexpected-exit')
      }
    }
  )
  const modelEfforts = await deps.resolveModelEfforts?.(launch.cwd).catch(() => undefined)
  const session = new ZcodeStructuredSession(
    connection,
    {
      acquire,
      generation: input.generation,
      launch,
      ...(modelEfforts ? { modelEfforts } : {}),
      logger,
      now: deps.now ?? Date.now,
      requestTimeoutMs: deps.requestTimeoutMs ?? null,
      onEvent: (event) => deps.onEvent?.(event),
      resumeSessionId: launch.resumeSessionId,
      credentials: chatOutcome.credentials,
      familyGate: familyWiring.familyGate,
      providerCredentials: familyWiring.providerCredentials,
      entitledProviderIds: familyWiring.entitledProviderIds,
      exchangeRefusal: chatOutcome.exchangeRefusal,
      forceClose: input.forceClose,
      onSettled: input.onSettled,
      onChildWorkEvidence: deps.onChildWorkEvidence
    },
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
    events as StructuredAgentSessionEventSink
  )
  routes = {
    notification: (method, params) => session.onNotification(method, params),
    serverRequest: (method, params, id) => {
      announceServerAsk?.()
      session.onServerRequest(method, params, id)
    }
  }
  child = { connection, session, launch, process: identity.read(connection.pid), whenServerAsks }
  // Live frames route straight from here; anything buffered before this line replays in order.
  for (const frame of earlyNotifications.splice(0)) {
    routes.notification(frame.method, frame.params)
  }
  for (const request of earlyServerRequests.splice(0)) {
    routes.serverRequest(request.method, request.params, request.id)
  }
  return child
}

/** zcode's own request refusals are final answers; exits are reported separately. */
export const zcodeStartAnswer: AgentSessionStartAnswer = (cause) =>
  cause instanceof ZcodeAppServerRequestError ? 'final' : undefined

/**
 * The start's verdict: zcode's own request refusals are final, everything else stays retryable,
 * and a process exit words the start as the agent's failure to boot.
 */
export function zcodeStartFailure(error: unknown, exited = false): AgentSessionStartFailure {
  return agentSessionStartFailure(error, zcodeStartAnswer, exited)
}
