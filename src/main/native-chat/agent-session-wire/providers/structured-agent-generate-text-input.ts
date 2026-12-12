import type { AgentSessionAccountHome } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { TextGenerationOperation } from '../../../text-generation/source-control-text-generation-types'

/** One text-task contract for chat naming and the generation lane's native dispatches. */
export type StructuredAgentGenerateTextInput = {
  agent: string
  /** The naming chat's account home; a generation dispatch (textTaskOperation present) runs home-free. */
  accountHome?: AgentSessionAccountHome
  prompt: string
  shouldExecute?: () => boolean
  /** The generation lane's operation when its zcode dispatch calls; absent for chat naming. */
  textTaskOperation?: TextGenerationOperation
  /** The dispatch's cancel token; chat naming keeps its own signal handling. */
  signal?: AbortSignal
}
