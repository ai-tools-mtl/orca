import type { ZcodePlanSite } from '../agent-accounts/usage-credentials/zcode-plan-sites'

/** ZCode coding-plan credentials: where the plan key is saved and how a Desktop-signed-in
 *  user's plan models resolve in Orca without a pasted key. Intersected into GlobalSettings.
 */
export type ZcodePlanSettings = {
  /** GLM Coding Plan site whose API key is saved in AI Provider Accounts; defaults to the international Z.AI console. */
  zcodePlanSite?: ZcodePlanSite
  /** Orca exchanges an existing `zcode-api-key` from the ZCode Desktop login for a short-lived
   *  signing token against api.z.ai, so a Desktop-signed-in user's coding-plan models work in
   *  Orca without a pasted key. Ships off: with this key absent the exchange never runs and
   *  nothing reaches api.z.ai. Risk (z.ai usage policy, docs.z.ai/devpack/usage-policy): the
   *  GLM Coding Plan may only be used within officially supported tools, and use in unsupported
   *  tools may result in restricted benefits — rate limiting or an account freeze. Enable only
   *  if you accept that exposure for your account. */
  zcodeDesktopLoginExchangeEnabled?: boolean
}
