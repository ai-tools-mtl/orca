# ZCode Desktop login exchange

## What it is

Orca can serve a ZCode coding plan to its zcode chats from a ZCode Desktop sign-in instead of a
pasted API key. With the Desktop login recognized on this machine, Orca looks up the account's
existing `zcode-api-key` (it never creates one), exchanges it at `api.z.ai` for a short-lived
signing token, and answers the zcode runtime's credential asks with that token. The token lives
in Orca's main-process memory only and is refreshed before it expires.

## It runs by default

The exchange is the plan credential (zcode-acp parity): with a Desktop login recognized on the
machine, Orca mints the token, the account push declares the plan provider, and the runtime's
header asks are answered with the token. One optional settings key,
`zcodeDesktopLoginExchangeEnabled` (`GlobalSettings`), turns it **off** when set to exactly
`false`; absent or `true` keeps it on. There is no environment-variable override.

## Credential order

1. the Desktop-login exchange — recognize the Desktop sign-in, locate the account's
   `zcode-api-key`, exchange it, and return the issued token (a plan-typed credential);
2. the ZCode v2 credential (a plan-typed credential for its own account provider);
3. the stored Orca plan key (`AI Provider Accounts`) — a plain `zai-api` credential, never a
   plan credential;
4. no credential at all.

A plan key saved for the status-bar usage meters stays exactly that — a usage key; it is not
served as the chat's signing credential. (This matters because a valid z.ai API key can query
usage yet cannot sign coding-plan requests — serving it answered turns with "[1113] insufficient
balance or no resource package".) Turning the exchange off leaves steps 2–4: the plan provider is
then not host-materialized, the plan rows are display-only, and plain-provider models keep
working.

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
