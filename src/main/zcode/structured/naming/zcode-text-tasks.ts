import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isHighSurrogate,
  isLowSurrogate,
  sliceAtCodeUnitLimit
} from '../../../../shared/text/surrogate-safe-text-slice'
import type { StructuredAgentCommandSettings } from '../../../native-chat/agent-launch/structured-agent-command-resolution'
import { spawnZcodeAppServerConnection } from '../../../zcode/app-server/zcode-app-server-connection'
import type {
  ZcodeAppServerConnection,
  ZcodeAppServerServerRequest
} from '../../../zcode/app-server/zcode-app-server-connection-types'
import { zcodeHeadlessLaunch } from '../launch/zcode-headless-launch'
import { zcodeDesktopEnvKeys } from '../launch/zcode-structured-launch-resolution'
import {
  filterZcodeEntitledRules,
  pushZcodeAccountConfig,
  readZcodeBuiltinAccountRules,
  readZcodeBuiltinTable
} from '../credentials/zcode-account-config-push'
import {
  resolveZcodeProviderCredentials,
  type ZcodeFamilyAskAnswers
} from '../credentials/zcode-family-credentials'
import { answerZcodeBootAsk } from '../zcode-boot-ask-answer'
import { resolveZcodeDesktopFamilyGate } from '../../desktop/zcode-desktop-entitlement'
import type { ZcodeChatCredentials } from '../credentials/zcode-chat-credentials'
import { readRecord, readString } from '../catalog/zcode-model-catalog-rows'
import type { TextGenerationOperation } from '../../../text-generation/source-control-text-generation-types'

// One disposable-backend engine for every zcode text task — chat name, branch name, commit
// message — so the three kinds share one ask table, one wall-clock budget and one reply cap.
// A throwaway ZCODE_HOME keeps the task's session out of the user's history; the account push
// supplies the credentials; the reply accumulates from `text_delta` events until the turn settles.

const TEXT_TASK_RUN_TIMEOUT_MS = 90_000

/** Recorded accumulation ceiling (UTF-16 code units) applied through the surrogate-safe slice. */
export const ZCODE_TEXT_TASK_REPLY_MAX_CODE_UNITS = 20_000

export type ZcodeTextTaskKind = 'chatName' | 'branchName' | 'commitMessage'

/** The generation lane's operations mapped onto the shared engine's three task kinds. */
const KIND_BY_OPERATION: Record<TextGenerationOperation, ZcodeTextTaskKind> = {
  'conversation-name': 'chatName',
  'branch-name': 'branchName',
  'commit-message': 'commitMessage',
  'pull-request-fields': 'commitMessage',
  'jira-issue-summary': 'commitMessage',
  'bot-suggestions': 'commitMessage',
  'dictation-cleanup': 'commitMessage'
}

/** The engine kind a lane operation runs as. */
export function zcodeTextTaskKindOf(operation: TextGenerationOperation): ZcodeTextTaskKind {
  return KIND_BY_OPERATION[operation]
}

/** Bounded wire facts of one run (model selection, send shape, reply bound) — never credentials. */
export type ZcodeTextTaskWireEvent =
  | { stage: 'launch'; command: string; argsCount: number }
  | { stage: 'session-create'; modelSelection: unknown }
  | { stage: 'session-send'; paramsKeys: string[]; accepted: boolean }
  | {
      stage: 'reply-bound'
      kind: ZcodeTextTaskKind
      capCodeUnits: number
      replyLengthCodeUnits: number
      capReached: boolean
    }

export type ZcodeTextTaskDeps = {
  resolveEnvironment: () => Promise<NodeJS.ProcessEnv>
  resolveCommandSettings?: () => StructuredAgentCommandSettings
  resolveChatCredentials: () => Promise<ZcodeChatCredentials | null>
  /** Run-of-record observation; production wires nothing and the events stay credential-free. */
  observe?: (event: ZcodeTextTaskWireEvent) => void
}

export class ZcodeTextTasks {
  private readonly inFlight = new Set<AbortController>()

  constructor(private readonly deps: ZcodeTextTaskDeps) {}

  /** Orca is closing shop: cancel every in-flight task kind so none outlives the host. */
  stopAll(): void {
    for (const attempt of this.inFlight) {
      attempt.abort(new Error('text task stopped'))
    }
    this.inFlight.clear()
  }

  /** Fresh independent text task; null when credentials, the boot, or the turn failed. */
  async generate(input: {
    kind: ZcodeTextTaskKind
    prompt: string
    shouldExecute?: () => boolean
    signal?: AbortSignal
  }): Promise<string | null> {
    const attempt = new AbortController()
    const abortFromSignal = (): void => attempt.abort(new Error('text task cancelled'))
    // An already-cancelled caller must not spawn anything, even before the listener lands.
    if (input.signal?.aborted) {
      return null
    }
    input.signal?.addEventListener('abort', abortFromSignal, { once: true })
    this.inFlight.add(attempt)
    let home: string | null = null
    try {
      const chatCredentials = await this.deps.resolveChatCredentials()
      if (!chatCredentials) {
        return null
      }
      if (attempt.signal.aborted || input.shouldExecute?.() === false) {
        return null
      }
      home = await mkdtemp(join(tmpdir(), 'orca-zcode-naming-'))
      return await this.run({ ...input, attempt, home, chatCredentials })
    } catch {
      return null
    } finally {
      input.signal?.removeEventListener('abort', abortFromSignal)
      this.inFlight.delete(attempt)
      if (home !== null) {
        await rm(home, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }

  private async run(input: {
    kind: ZcodeTextTaskKind
    prompt: string
    shouldExecute?: () => boolean
    attempt: AbortController
    home: string
    chatCredentials: ZcodeChatCredentials | null
  }): Promise<string | null> {
    const { attempt, home, chatCredentials } = input
    const environment = await this.deps.resolveEnvironment()
    if (attempt.signal.aborted) {
      return null
    }
    // The throwaway home keeps the task session out of the user's history; keeping the seal
    // lets the push's stored credentials decrypt as they would in the real one.
    const launch = await zcodeHeadlessLaunch(
      { ...environment, ZCODE_HOME: home },
      { commandSettings: this.deps.resolveCommandSettings?.() }
    )
    this.deps.observe?.({ stage: 'launch', command: launch.command, argsCount: launch.args.length })
    // The same gate-and-family wiring a chat session starts with: the push declares every
    // entitled provider, and each family's ask is answered with its own key.
    const familyGate = await resolveZcodeDesktopFamilyGate()
    const taskTable = readZcodeBuiltinTable(launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? null)
    const entitledRules = filterZcodeEntitledRules(
      taskTable ? readZcodeBuiltinAccountRules(taskTable) : [],
      familyGate,
      chatCredentials?.providerId ?? null
    )
    const familyAnswers = {
      providerCredentials: await resolveZcodeProviderCredentials({
        credentials: chatCredentials,
        rules: entitledRules
      }),
      entitledProviderIds: entitledRules.map((rule) => rule.providerId)
    }
    let reply = ''
    let replyTruncated = false
    /** The last cap cut dropped a trailing high surrogate — its low half opens the next delta. */
    let pendingHighCut = false
    let turnSettled: ((outcome: 'completed' | 'failed') => void) | null = null
    const turnOver = new Promise<'completed' | 'failed'>((resolve) => {
      turnSettled = resolve
    })
    // Asks can land before the awaited spawn resolves, while `connection` is still unset;
    // the reader treats the handler's throw as fatal — hold and replay them in order.
    const asksBeforeSpawn: ZcodeAppServerServerRequest[] = []
    let connection: Awaited<ReturnType<typeof spawnZcodeAppServerConnection>> | null = null
    const handle = await spawnZcodeAppServerConnection(
      {
        command: launch.command,
        args: launch.args,
        cwd: home,
        env: launch.env,
        // Desktop-inherited ZCODE_* keys leak through the spawn's process-env base.
        envToDelete: zcodeDesktopEnvKeys(environment, launch.env)
      },
      {
        onServerRequest: (request) =>
          connection
            ? this.answerAsk(connection, request, chatCredentials, familyAnswers)
            : asksBeforeSpawn.push(request),
        onNotification: (method, params) => {
          if (method !== 'session/event') {
            return
          }
          const record = readRecord(params)
          const type = readString(record?.type)
          if (type === 'model.streaming') {
            const payload = readRecord(record?.payload)
            if (readString(payload?.kind) === 'text_delta') {
              const delta = readString(payload?.delta) ?? ''
              const room = Math.max(0, ZCODE_TEXT_TASK_REPLY_MAX_CODE_UNITS - reply.length)
              if (delta.length > room) {
                replyTruncated = true
              }
              let chunk = sliceAtCodeUnitLimit(delta, room)
              // The previous cut dropped a trailing high surrogate whose low half opens this
              // delta — drop it too instead of stranding a lone surrogate at the reply's end.
              if (pendingHighCut && isLowSurrogate(chunk.charCodeAt(0))) {
                chunk = chunk.slice(1)
              }
              pendingHighCut = delta.length > room && isHighSurrogate(delta.charCodeAt(room - 1))
              reply += chunk
            }
            return
          }
          if (type === 'turn.completed') {
            turnSettled?.('completed')
          } else if (type === 'turn.failed') {
            turnSettled?.('failed')
          }
        }
      }
    ).catch(async (error: unknown) => {
      // A spawn that never produced a child still owns the mount-at-launch it resolved.
      await launch.release?.().catch(() => undefined)
      throw error
    })
    connection = handle
    for (const request of asksBeforeSpawn.splice(0)) {
      this.answerAsk(connection, request, chatCredentials, familyAnswers)
    }
    try {
      const deadline = Date.now() + TEXT_TASK_RUN_TIMEOUT_MS
      const budget = (): { timeoutMs: number; onReply: () => void } => ({
        timeoutMs: Math.max(1, deadline - Date.now()),
        onReply: () => attempt.signal.throwIfAborted()
      })
      const push = await pushZcodeAccountConfig(
        connection,
        taskTable,
        chatCredentials,
        familyGate,
        familyAnswers.providerCredentials.map((row) => row.providerId)
      )
      if (!push.pushed) {
        return null
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
      const created = (await connection.request(
        'session/create',
        { workspace: { workspacePath: home, workspaceKey: home } },
        budget()
      )) as { session?: unknown; settings?: unknown } | null
      const providerSessionId = readString(readRecord(readRecord(created)?.session)?.sessionId)
      if (!providerSessionId) {
        return null
      }
      this.deps.observe?.({
        stage: 'session-create',
        modelSelection: readRecord(readRecord(created)?.settings)?.model ?? null
      })
      await connection.request(
        'session/subscribe',
        {
          sessionId: providerSessionId,
          deliveryKind: 'desktop-continuous',
          includeSnapshot: false,
          afterSeq: 0
        },
        budget()
      )
      attempt.signal.throwIfAborted()
      if (input.shouldExecute?.() === false) {
        return null
      }
      const sendParams = { sessionId: providerSessionId, content: input.prompt }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: zcode app-server frames and provider responses own these payload shapes.
      const sent = (await connection.request('session/send', sendParams, budget())) as {
        accepted?: unknown
      } | null
      const accepted = sent?.accepted === true
      this.deps.observe?.({
        stage: 'session-send',
        paramsKeys: Object.keys(sendParams),
        accepted
      })
      if (!accepted) {
        return null
      }
      // Abort ends the wait at once: the finally below closes the connection instead of leaving
      // the task's child running for the rest of its budget.
      const outcome = await Promise.race([
        turnOver,
        new Promise<'timeout'>((resolve) => {
          const timer = setTimeout(() => resolve('timeout'), Math.max(1, deadline - Date.now()))
          timer.unref()
        }),
        new Promise<'aborted'>((resolve) => {
          attempt.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
        })
      ])
      attempt.signal.throwIfAborted()
      this.deps.observe?.({
        stage: 'reply-bound',
        kind: input.kind,
        capCodeUnits: ZCODE_TEXT_TASK_REPLY_MAX_CODE_UNITS,
        replyLengthCodeUnits: reply.length,
        capReached: replyTruncated
      })
      return outcome === 'completed' && reply.trim().length > 0 ? reply : null
    } finally {
      await connection.close().catch(() => undefined)
      await launch.release?.().catch(() => undefined)
    }
  }

  /** The asks a booting backend sends before it can answer a prompt. */
  private answerAsk(
    connection: ZcodeAppServerConnection,
    request: { method: string; id: number | string; params?: unknown },
    chatCredentials: ZcodeChatCredentials | null,
    familyAnswers?: ZcodeFamilyAskAnswers
  ): void {
    answerZcodeBootAsk(connection, request, chatCredentials, familyAnswers)
  }
}
