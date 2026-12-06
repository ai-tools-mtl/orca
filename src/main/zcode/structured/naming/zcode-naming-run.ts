import type { TextGenerationOperation } from '../../../text-generation/source-control-text-generation-types'
import type { ZcodeTextTaskDeps, ZcodeTextTaskKind } from './zcode-text-tasks'
import { ZcodeTextTasks } from './zcode-text-tasks'

// The chat-name consumer of the shared text-task engine (zcode-text-tasks.ts): one disposable
// backend, one ask table, one reply bound across the chat, branch and commit kinds.

const KIND_BY_OPERATION: Record<TextGenerationOperation, ZcodeTextTaskKind> = {
  'conversation-name': 'chatName',
  'branch-name': 'branchName',
  'commit-message': 'commitMessage',
  'pull-request-fields': 'commitMessage',
  'jira-issue-summary': 'commitMessage',
  'bot-suggestions': 'commitMessage',
  'dictation-cleanup': 'commitMessage'
}

export class ZcodeNamingRuns {
  private readonly tasks: ZcodeTextTasks

  constructor(deps: ZcodeTextTaskDeps) {
    this.tasks = new ZcodeTextTasks(deps)
  }

  /** Orca is closing shop: cancel every in-flight task kind. */
  stopAll(): void {
    this.tasks.stopAll()
  }

  /** Chat naming on the shared engine; null when credentials, the boot, or the turn failed. */
  generate(input: {
    prompt: string
    shouldExecute?: () => boolean
    signal?: AbortSignal
  }): Promise<string | null> {
    return this.tasks.generate({ kind: 'chatName', ...input })
  }

  /** The generation lane's dispatch — the lane's operation mapped onto the shared engine. */
  generateForOperation(input: {
    operation: TextGenerationOperation
    prompt: string
    shouldExecute?: () => boolean
    signal?: AbortSignal
  }): Promise<string | null> {
    return this.tasks.generate({ kind: KIND_BY_OPERATION[input.operation], ...input })
  }
}
