// Journal rows must never carry a credential, token or key (SC5, D-09). The three families are
// transcribed verbatim from the phase-2 evidence sweep
// (.planning/phases/02-linux-verification-and-probe-matrix/probes/cleanup-secrets.mjs:40-58).
// Matched values are rewritten in place; no matched value is ever logged.
import { readRecord } from '../structured/catalog/zcode-model-catalog-rows'
import type { ProviderTimelineEvent } from '../../native-chat/agent-session-timeline/provider-timeline-event'
import type { ZcodeStructuredLane } from '../structured/timeline/zcode-structured-lane'

export const ZCODE_JOURNAL_REDACTION_MARKER = '[REDACTED]'

type SecretFamily = {
  regex: RegExp
  replace: (match: string, prefix: string) => string
}

const FAMILIES: SecretFamily[] = [
  {
    regex: /enc:v[0-9]+:[A-Za-z0-9+/=:_-]{17,}/g,
    replace: () => ZCODE_JOURNAL_REDACTION_MARKER
  },
  {
    regex: /Bearer[ \t]+[A-Za-z0-9._~+/=-]{16,}/g,
    replace: () => `Bearer ${ZCODE_JOURNAL_REDACTION_MARKER}`
  },
  {
    regex:
      /((?:ZCODE_OFFICIAL_ENDPOINT_TOKEN|ZCODE_HTTP_PROXY)[ \t]*[=:][ \t]*["']?)([^\s"',;}\\]{4,})/g,
    replace: (_match, prefix) => `${prefix}${ZCODE_JOURNAL_REDACTION_MARKER}`
  }
]

function redactString(value: string): string {
  let redacted = value
  for (const family of FAMILIES) {
    redacted = redacted.replace(family.regex, family.replace)
  }
  return redacted
}

function redactInto(node: unknown): void {
  const record = readRecord(node)
  if (record) {
    for (const key of Object.keys(record)) {
      redactEntry(record[key], (redacted) => {
        record[key] = redacted
      })
    }
    return
  }
  if (Array.isArray(node)) {
    for (let index = 0; index < node.length; index += 1) {
      redactEntry(node[index], (redacted) => {
        node[index] = redacted
      })
    }
  }
}

function redactEntry(value: unknown, write: (redacted: string) => void): void {
  if (typeof value === 'string') {
    const redacted = redactString(value)
    if (redacted !== value) {
      write(redacted)
    }
    return
  }
  redactInto(value)
}

export function redactZcodeJournalSecrets<T extends ProviderTimelineEvent>(
  events: readonly T[]
): readonly T[] {
  for (const event of events) {
    redactInto(event)
  }
  return events
}

export function installZcodeJournalSecretSieve(lane: ZcodeStructuredLane): void {
  lane.installJournalSecretSieve()
}
