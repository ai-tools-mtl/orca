import type { AutomaticAccountSwitchProvider } from '../../../../shared/settings/host-owned-settings'
import type { AccountSwitchSettings } from '../../../providers/accounts/automatic-account-switch'
import { isWslGuestProcessAsync } from '../../../wsl/filesystem/wsl-guest-windows-drive-path'

/** A WSL guest is not an agy host; the probe settles that only once it answers. */
export function agyHostReadiness(): {
  isAgyHost: () => boolean
  isAgyHostReady: () => Promise<boolean>
} {
  const wslHost = process.env.WSL_DISTRO_NAME?.trim() || process.env.WSL_INTEROP?.trim()
  let agyHost = process.platform !== 'linux' || !wslHost
  const ready =
    process.platform === 'linux' && agyHost
      ? isWslGuestProcessAsync().then((wsl) => (agyHost = !wsl))
      : Promise.resolve(agyHost)
  return { isAgyHost: () => agyHost, isAgyHostReady: () => ready }
}

/** The witness a switch's idempotence rests on: account state plus the cooldowns still live. */
export function accountSwitchStateKey(
  accountSources: { accountWitness: (provider: AutomaticAccountSwitchProvider) => string },
  settings: () => AccountSwitchSettings
): (provider: AutomaticAccountSwitchProvider, now: number, extra?: string) => string {
  return (provider, now, extra = '') => {
    const activeCooldowns = Object.entries(settings().accountCooldowns?.[provider] ?? {})
      .filter(([, until]) => Number.isFinite(until) && until > now)
      .map(([key]) => key)
      .sort()
      .join(',')
    return `${accountSources.accountWitness(provider)}:${activeCooldowns}${extra}`
  }
}
