import { CommandGroup } from '@/components/ui/command'
import {
  MODEL_PROVIDER_GROUP_LABELS,
  modelProviderGroups
} from '../../../../shared/agent-session/options/view/model-provider-groups'
import { AgentPickerLegacyModelsToggle } from './AgentPickerLegacyModelsToggle'

/** One launch-picker model row, as the setup panel builds it. */
export type LaunchModelRow = {
  id: string
  label: string
  description?: string
  provider?: string
  providerGroup?: 'coding-plan' | 'api' | 'personal'
  legacy?: boolean
  unlisted?: true
}

/** The launch picker's model list: provider groups with headers (Coding Plan / API / Personal)
 *  when the rows name one, the flat list otherwise, the legacy rows and their toggle last. */
export function AgentLaunchModelGroups({
  rows,
  legacyRows,
  legacyCount,
  legacyExpanded,
  disabled,
  onToggleLegacy,
  renderModelRow
}: {
  rows: readonly LaunchModelRow[]
  legacyRows: readonly LaunchModelRow[]
  legacyCount: number
  legacyExpanded: boolean
  disabled?: boolean
  onToggleLegacy: () => void
  renderModelRow: (row: LaunchModelRow) => React.ReactNode
}): React.JSX.Element {
  const groups = modelProviderGroups(rows)
  return (
    <>
      {groups ? (
        groups.map((group) => (
          <CommandGroup key={group.group} heading={MODEL_PROVIDER_GROUP_LABELS[group.group]}>
            {group.rows.map(renderModelRow)}
          </CommandGroup>
        ))
      ) : (
        <CommandGroup>{rows.map(renderModelRow)}</CommandGroup>
      )}
      <CommandGroup>
        {legacyRows.map(renderModelRow)}
        <AgentPickerLegacyModelsToggle
          total={legacyCount}
          expanded={legacyExpanded}
          disabled={disabled}
          selection="palette"
          onToggle={onToggleLegacy}
        />
      </CommandGroup>
    </>
  )
}
