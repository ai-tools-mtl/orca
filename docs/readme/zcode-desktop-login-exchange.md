# ZCode Desktop login exchange

## What it is

Orca can serve a ZCode coding plan to its zcode chats from a ZCode Desktop sign-in instead of a
pasted API key. With the Desktop login recognized on this machine, Orca looks up the account's
existing `zcode-api-key` (it never creates one), exchanges it at `api.z.ai` for a short-lived
signing token, and answers the zcode runtime's credential asks with that token. The token lives
in Orca's main-process memory only and is refreshed before it expires.

## It ships off

The capability is gated by one optional settings key, `zcodeDesktopLoginExchangeEnabled`
(`GlobalSettings`). It is absent by default, and **absent means off**: with the key unset the
exchange code is never wired and never constructed, and no request reaches `api.z.ai` — the chat
behaves exactly as it does without this feature. There is no environment-variable override; the
settings key is the only way to turn the exchange on.

## Desktop login versus a saved plan key

With the switch off (the default), a recognized Desktop login owns the signing: the runtime signs
turns with its own ZCode sign-in and Orca serves no chat credential. A plan key saved for the
status-bar usage meters stays exactly that — a usage key; it is not served as the chat's signing
credential. (This matters because a valid z.ai API key can query usage yet cannot sign
coding-plan requests — serving it answered turns with "[1113] insufficient balance or no
resource package".) A stored key is a plain `zai-api` credential: it may serve plain zai-api
models, but it never signs coding-plan requests — the plan needs the runtime's own Desktop login,
the ZCode v2 credential or the exchange token. No legacy plan typing of the stored key is kept.

## How to enable it

Set `zcodeDesktopLoginExchangeEnabled: true` in Orca's settings store. Credential resolution then
tries, in order:

1. the stored Orca plan key (`AI Provider Accounts`), as today;
2. the ZCode v2 credential, as today;
3. the Desktop-login exchange — recognize the Desktop sign-in, locate the account's
   `zcode-api-key`, exchange it, and return the issued token;
4. no credential at all, as today.

Stored keys keep priority: a saved plan key or a v2 credential always wins, and the exchange arm
is only reached when neither resolves.

## Risk

z.ai states in its [usage policy](https://docs.z.ai/devpack/usage-policy) that the GLM Coding
Plan "may only be used within officially supported tools and products", and that use in
unsupported tools may result in restricted benefits — rate limiting or an account freeze. Orca
is not one of z.ai's officially supported tools. Enabling this switch exposes your coding-plan
account to that policy risk; enable it only for an account you accept that exposure on, and
note the exchange is read-only against the account (it lists keys and issues tokens; it never
creates or deletes a key).

## When there is no key

If the Desktop login is recognized but the account holds no `zcode-api-key`, the exchange
answers with a fixed coded outcome and Orca says so in the chat with a plain status row (the
fix is to create the key once in the z.ai console or sign in via the Desktop app), then falls
back to the stored-key path unchanged. The same fall-through applies to every other coded
exchange failure: resolution degrades to today's no-credential posture within a bounded time,
so a dead network can never block opening a chat or listing models.
