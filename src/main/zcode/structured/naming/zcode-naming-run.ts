import type { TextGenerationOperation } from '../../../text-generation/source-control-text-generation-types'
import type { ZcodeTextTaskDeps } from './zcode-text-tasks'
import { ZcodeTextTasks, zcodeTextTaskKindOf } from './zcode-text-tasks'

// The chat-name consumer of the shared text-task engine (zcode-text-tasks.ts): one disposable
// backend, one ask table, one reply bound across the chat, branch and commit kinds.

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
    return this.tasks.generate({ kind: zcodeTextTaskKindOf(input.operation), ...input })
  }
}
