import type { StructuredAgentSessionProviderOpenResult } from '../../../native-chat/agent-session-wire/startup/structured-agent-session-provider-open-contract'
import { providerTimelineSink } from '../../../native-chat/agent-session-timeline/provider-timeline-plan'
import { readZcodeLevelChoices } from '../catalog/zcode-model-catalog-rows'
import { requestZcodeSkillCatalog } from '../catalog/zcode-skill-catalog'
import { ZcodeStructuredLane } from '../timeline/zcode-structured-lane'
import { installZcodeJournalSecretSieve } from '../../desktop/zcode-journal-secret-sieve'
import { ZcodeAppServerUnsupportedError } from '../../app-server/zcode-app-server-errors'
import {
  pushZcodeAccountConfig,
  readZcodeBuiltinProviderNames,
  readZcodeBuiltinTable
} from '../credentials/zcode-account-config-push'
import { readZcodePersonalProviderNames } from '../credentials/zcode-personal-provider-names'
import { createStructuredAgentSessionLogger } from '../../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { writeZcodeInstructions } from '../launch/zcode-structured-instructions'
import { zcodeReadOnlyToolAllowlist } from '../prompts/zcode-structured-read-only'
import type { ZcodeStructuredSession } from './zcode-structured-session'
import { pushRefusalSentence } from './zcode-structured-session-state'

// The open handshake: push the account snapshot, create or resume the provider session,
// subscribe to its event stream, then apply the launch's model choice to a new session.

const MODE_BY_PERMISSION: Record<string, string> = {
  ask: 'build',
  'accept-edits': 'edit',
  'full-access': 'yolo'
}

export async function openZcodeSession(
  session: ZcodeStructuredSession,
  signal: AbortSignal
): Promise<StructuredAgentSessionProviderOpenResult> {
  const sessionId = session.deps.acquire.identity.sessionId
  const timeout = session.deps.requestTimeoutMs
  const throwIfAborted = (): void => {
    signal.throwIfAborted()
  }
  throwIfAborted()
  // Written before ZCode builds this session's prompt from the folder.
  if (session.deps.launch.instructions !== null) {
    await writeZcodeInstructions(session.deps.launch.cwd, session.deps.launch.instructions)
    throwIfAborted()
  }
  const table = readZcodeBuiltinTable(
    session.deps.launch.providerEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? null
  )
  // The runtime's `model.available` omits `providerLabel` for personal providers; the config's
  // `providerName` rules keep those rows off bare ids ("new-provider").
  session.options.adoptProviderNames(
    new Map([
      ...(await readZcodePersonalProviderNames(
        session.deps.launch.providerEnv.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? null
      )),
      ...(table ? readZcodeBuiltinProviderNames(table) : new Map<string, string>())
    ])
  )
  const modelEfforts = await session.deps.resolveModelEfforts?.().catch(() => undefined)
  if (modelEfforts) {
    session.options.adoptCatalogEfforts(modelEfforts)
  }
  // The Desktop-login exchange's coded refusal joins the same pending capture (credentials
  // resolved null through the outcome form): one say-so row publishes once the lane exists,
  // reason names only — no credential material rides the capture, the log or the row.
  if (session.deps.credentials === null && session.deps.exchangeRefusal) {
    session.pendingPushRefusal = { reason: session.deps.exchangeRefusal, at: session.deps.now() }
  }
  if (!session.accountPushed) {
    const firstPush = await pushZcodeAccountConfig(
      session.connection,
      table,
      session.deps.credentials,
      session.deps.familyGate ?? null,
      (session.deps.providerCredentials ?? []).map((row) => row.providerId)
    )
    session.accountPushed = firstPush.pushed
    // A refused push's declared ids are not selectable on this runtime; only a landed push menus them.
    session.declareModels(firstPush.pushed ? firstPush.declaredModels : [])
    // The refusal rides the session as a coded reason; its status row publishes once the lane
    // exists (the lane's deps need the provider session id). Reason names only — no credential
    // material may ride the capture, the log or the row.
    if (firstPush.refusedStandaloneAccount) {
      session.pendingPushRefusal = { reason: 'standalone-account', at: session.deps.now() }
      session.deps.logger?.warn('zcode CLI refused the account push; its models stay unavailable', {
        scope: 'zcode-account-push',
        sessionId
      })
    } else if (firstPush.refusedUnsupported) {
      session.pendingPushRefusal = { reason: 'push-unsupported', at: session.deps.now() }
    } else if (!firstPush.pushed && firstPush.attempted) {
      // The module's transient arm (a real push attempt failed without a coded refusal), not its
      // quiet no-op for a missing builtin table or an account-less chat.
      session.pendingPushRefusal = { reason: 'push-failed', at: session.deps.now() }
    }
    throwIfAborted()
  }
  const mode =
    session.deps.launch.permissionMode === undefined
      ? undefined
      : MODE_BY_PERMISSION[session.deps.launch.permissionMode]
  let providerSessionId: string | null = null
  if (session.deps.resumeSessionId) {
    providerSessionId = await resumeSession(session, session.deps.resumeSessionId, signal)
  }
  const resumed = providerSessionId !== null
  if (!providerSessionId) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
    const created = (await session.connection.request(
      'session/create',
      {
        workspace: { ...workspaceParams(session) },
        ...(mode ? { mode } : {}),
        ...sessionTools(session)
      },
      { timeoutMs: timeout, onReply: throwIfAborted }
    )) as { session?: unknown; settings?: unknown } | null
    providerSessionId = readString(readRecord(readRecord(created)?.session)?.sessionId)
    // The create reply is the registry's full read-back surface (the reference's dialect §8
    // surface): its `model.available` lists every materialized provider's models — the plan's
    // account rows, the full plain catalog and the personal providers — while the subscribe
    // snapshot scopes to the live selection. Adopt it so the picker opens with the whole menu.
    session.options.adoptReplyModelInventory(created)
  }
  if (!providerSessionId) {
    throw new Error('zcode app-server opened no session id')
  }
  session.providerSessionId = providerSessionId
  // A resume keeps zcode's stored collaboration mode; the launch's permission choice outranks it
  // (a chat opened with `ask` must never silently run in a stored `yolo`). Failing open here is
  // deliberate — an unapplied broader mode is worse than a retried start.
  if (resumed && session.deps.launch.permissionMode !== undefined) {
    await session.options.write(
      session.connection,
      providerSessionId,
      'permissionMode',
      session.deps.launch.permissionMode,
      timeout
    )
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
  const subscription = (await session.connection.request(
    'session/subscribe',
    {
      sessionId: providerSessionId,
      deliveryKind: 'desktop-continuous',
      includeSnapshot: true,
      afterSeq: 0
    },
    { timeoutMs: timeout, onReply: throwIfAborted }
  )) as { snapshot?: unknown } | null
  throwIfAborted()
  const laneSink = providerTimelineSink(session.sink)
  if (!laneSink) {
    throw new Error('zcode chats need a journal sink that accepts transitions')
  }
  session.lane = new ZcodeStructuredLane({
    sink: laneSink,
    sessionId,
    agent: 'zcode',
    generation: session.deps.generation,
    providerSessionId,
    linkage: session.subagentLinkage,
    logger: session.deps.logger ?? createStructuredAgentSessionLogger(),
    now: session.deps.now,
    onInputAccepted: (clientMessageId, providerTurnId, providerMessageId) => {
      session.turns.accept(
        clientMessageId,
        providerTurnId,
        providerMessageId ?? session.lane?.translator.inputMessageIdOf(providerTurnId) ?? null
      )
      // The accepted-turn echo is the roster's re-read trigger (D-03); it never fails the turn.
      session.subagents.refresh('input-accepted').catch(() => undefined)
    },
    onFailed: (reason) =>
      session.deps.forceClose(
        sessionId,
        `Orca stopped ZCode after its chat journal refused a write (${reason})`
      )
  })
  installZcodeJournalSecretSieve(session.lane)
  // The lane's construction is the first publishable moment (its deps required the provider
  // session id), so a captured push refusal leaves here as exactly one coded status row.
  const lane = session.lane
  const pushRefusal = session.pendingPushRefusal
  if (lane && pushRefusal) {
    lane.apply([
      {
        type: 'item.open',
        item: `${providerSessionId}:push-refusal:${pushRefusal.at}`,
        body: { kind: 'status', text: pushRefusalSentence(pushRefusal.reason) }
      }
    ])
    session.pendingPushRefusal = null
  }
  // Couple journal backpressure to the provider reader: when the durable queue saturates it
  // pauses zcode's frames at the source instead of letting the lane's backlog grow unbounded.
  session.readingUnbind =
    session.sink.bindReadingControl?.({
      pauseReading: () => session.connection.pauseReading?.(),
      resumeReading: () => session.connection.resumeReading?.()
    }) ?? null
  adoptSnapshot(session, subscription?.snapshot)
  // Queued frames land before any live event can arrive during the model-write await.
  session.drainEarly()
  // The refused/no-op/omitted push's fallback (the runtime owns its account): arm the table
  // mirror so the picker keeps the runtime's own plan catalog once it names a current model.
  // A landed push already declared the plan rows — a stored plain key does not count as one.
  session.options.armBuiltinPlanMirror(table, session.accountPushed)
  // The person's saved model applies to new and resumed sessions alike: zcode's resumed
  // conversations keep their history but re-open on the backend's own last-used model.
  if (session.deps.launch.model) {
    const model = session.deps.launch.model
    await session.options
      .write(
        session.connection,
        providerSessionId,
        'model',
        `${model.providerId}/${model.modelId}`,
        timeout
      )
      .catch(() => undefined)
    if (model.reasoningLevel) {
      await session.options
        .write(session.connection, providerSessionId, 'effort', model.reasoningLevel, timeout)
        .catch(() => undefined)
    }
  }
  session.publishOptions()
  probeChildCommands(session)
  // The open-path roster refresh: fire-and-forget — the open must never fail because a read did.
  session.subagents.refresh('open').catch(() => undefined)
  return {
    link: {
      linkId: `zcode-${session.deps.acquire.fence}-${providerSessionId}`.slice(0, 128),
      handle: { transport: 'zcode-app-server', agent: 'zcode', nativeId: providerSessionId },
      // Continuing a rewind fork changes the chain's root: it is a fork of the head, not a resume.
      ...(session.deps.launch.forkedFromKey
        ? {
            origin: 'forked' as const,
            forkedFromKey: session.deps.launch.forkedFromKey
          }
        : { origin: session.deps.resumeSessionId ? ('resumed' as const) : ('created' as const) }),
      mintedAtFence: session.deps.acquire.fence,
      observedAt: session.deps.now()
    },
    reportedOptions: session.options.live(null).current
  }
}

async function resumeSession(
  session: ZcodeStructuredSession,
  resumeSessionId: string,
  signal: AbortSignal
): Promise<string | null> {
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
    const resumed = (await session.connection.request(
      'session/resume',
      {
        sessionId: resumeSessionId,
        workspace: { ...workspaceParams(session) },
        ...sessionTools(session)
      },
      { timeoutMs: session.deps.requestTimeoutMs, onReply: () => signal.throwIfAborted() }
    )) as { session?: unknown; settings?: unknown } | null
    // The resume reply carries the same full registry read-back as create (live probe 2026-12-14,
    // no state push follows): without adopting it a resumed session's inventory stays empty and
    // every model switch resolves no reasoning level — a bare setModel the runtime refuses.
    session.options.adoptReplyModelInventory(resumed)
    return readString(readRecord(readRecord(resumed)?.session)?.sessionId)
  } catch (error) {
    signal.throwIfAborted()
    const message = error instanceof Error ? error.message : String(error)
    // Only an unknown/ended session restarts the conversation fresh; a timeout or lost
    // connection must not silently replace the provider history.
    if (/Session is not active|not found|Unknown session/u.test(message)) {
      return null
    }
    throw error
  }
}

/** What a session takes as it opens, a new one or a resumed one: how it may only read, and a bot's own servers. */
function sessionTools(session: ZcodeStructuredSession): Record<string, unknown> {
  const { mcpServers, readOnly } = session.deps.launch
  return {
    ...(readOnly ? { toolAllowlist: zcodeReadOnlyToolAllowlist(readOnly) } : {}),
    ...(mcpServers.length > 0 ? { mcpServers } : {})
  }
}

function workspaceParams(session: ZcodeStructuredSession): {
  workspacePath: string
  workspaceKey: string
} {
  return { workspacePath: session.deps.launch.cwd, workspaceKey: session.deps.launch.cwd }
}

/** The open handshake's one catalog probe; an unsupported method keeps the client catalog. */
function probeChildCommands(session: ZcodeStructuredSession): void {
  const providerSessionId = session.providerSessionId
  if (session.commands !== undefined || !providerSessionId) {
    return
  }
  const workspace = {
    workspacePath: session.deps.launch.cwd,
    workspaceKey: session.deps.launch.cwd
  }
  void session.capabilities
    .runWithFallback(
      'skills/referenceCatalog',
      () =>
        requestZcodeSkillCatalog(
          session.connection,
          { workspace, sessionId: providerSessionId },
          session.deps.requestTimeoutMs
        ),
      async () => null,
      (error) => error instanceof ZcodeAppServerUnsupportedError
    )
    .then((commands) => {
      session.commands = commands ?? session.commands
    })
    .catch(() => undefined)
}

/** Replay the subscribe snapshot's projection facts; message rows come from live replays. */
function adoptSnapshot(session: ZcodeStructuredSession, snapshot: unknown): void {
  const record = readRecord(snapshot)
  const settings = readRecord(record?.settings)
  if (settings) {
    session.options.adoptProjectionSettings(settings)
    // The push's declared list plus the snapshot's own level menu keep every plan model
    // selectable; the backend's `model.available` names only the live selection.
    const thought = readRecord(settings?.thoughtLevel)
    const levels = readZcodeLevelChoices(thought?.available)
    session.adoptDeclaredModelLevels(levels.length > 0 ? levels : undefined)
  }
  const projection = readRecord(record?.projection)
  const window = typeof projection?.contextWindow === 'number' ? projection.contextWindow : null
  if (window !== null) {
    session.adoptSnapshotContextWindow(window)
  }
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
      (value as Record<string, unknown>)
    : null
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}
