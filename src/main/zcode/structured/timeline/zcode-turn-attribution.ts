// zcode's terminal events answer with the started turn's input id, which is what tells a
// background task's turn apart from the chat's own: a background terminal settles only its
// registration and never ends the foreground turn. The latch (D-02) resolves every terminal
// to its started TURN key and lets a turn end exactly once: a key that is not the open
// turn's own cannot end it, and a key that already ended cannot end again. It also tracks
// whether a turn streamed assistant text — the no-delta reply poll's trigger state (RESL-02).

import { readRecord, readString } from '../catalog/zcode-model-catalog-rows'

export class ZcodeTurnAttribution {
  /** Every started turn's input ids (the messageId and inputId spellings) → its key. */
  private readonly keysByInputId = new Map<string, string>()
  /** Each turn key's provider input message id — the fork/rewind anchor session/messages matches. */
  private readonly inputIdsByTurnKey = new Map<string, string>()
  /** Turns started as background tasks; their completion never ends the foreground turn. */
  private readonly backgroundKeys = new Set<string>()
  /** Turn keys that already emitted an ending; a key ends exactly once. */
  private readonly endedKeys = new Set<string>()
  /** Turn keys whose open life streamed assistant text; a fresh turn opens unmarked. */
  private readonly streamedTextKeys = new Set<string>()

  /** Marks the open turn as having streamed assistant text (the no-delta trigger state). */
  noteTextDelta(openTurnKey: string | null, payload: unknown): void {
    if (openTurnKey !== null && readString(readRecord(payload)?.kind) === 'text_delta') {
      this.streamedTextKeys.add(openTurnKey)
    }
  }

  /** Whether the turn streamed assistant text — the no-delta reply poll's trigger read. */
  streamedText(turnKey: string | null): boolean {
    return turnKey !== null && this.streamedTextKeys.has(turnKey)
  }

  /** Binds the echo's input message id to its turn key — the rewind anchor registry. */
  noteInput(inputMessageId: string | null, turnKey: string | null): void {
    if (turnKey !== null && inputMessageId !== null) {
      this.inputIdsByTurnKey.set(turnKey, inputMessageId)
    }
  }

  /** The provider input message id a settled send's turn anchored on, for its rewind identity. */
  inputMessageIdOf(turnKey: string | null): string | null {
    return turnKey !== null ? (this.inputIdsByTurnKey.get(turnKey) ?? null) : null
  }

  started(
    inputMessageId: string | null,
    turnKey: string | null,
    isBackground: boolean,
    inputId: string | null = null
  ): void {
    if (turnKey === null) {
      return
    }
    this.streamedTextKeys.delete(turnKey)
    // Both input-id spellings register: terminal frames name the inputId, echo frames the messageId.
    if (inputMessageId !== null) {
      this.keysByInputId.set(inputMessageId, turnKey)
    }
    if (inputId !== null) {
      this.keysByInputId.set(inputId, turnKey)
    }
    if (isBackground) {
      this.backgroundKeys.add(turnKey)
    }
  }

  /**
   * Whether this terminal may emit the open slot's ending: a resolved key can only ever end
   * itself, the slot ends once per turn key, and the bare fallback — no resolvable identity —
   * stays the open slot's own (today's rule). Resolving settles the terminal's background
   * registration exactly once, so the call belongs in the terminal path only. The resolved
   * key outlives that settlement: a replayed terminal still resolves to its own key and can
   * never fall to the bare fallback.
   */
  mayEnd(inputId: string | null, openTurnKey: string | null, slotOpen: boolean): boolean {
    const backgroundKey = this.settledBackgroundTurn(inputId)
    if (backgroundKey !== null && backgroundKey !== openTurnKey) {
      return false
    }
    const resolvedKey = inputId !== null ? (this.keysByInputId.get(inputId) ?? null) : null
    if (resolvedKey !== null && resolvedKey !== openTurnKey) {
      return false
    }
    if (!slotOpen) {
      return false
    }
    return openTurnKey === null || !this.endedKeys.has(openTurnKey)
  }

  /** Records the ending `mayEnd` allowed; this key can never emit another. */
  noteEnded(turnKey: string | null): void {
    if (turnKey !== null) {
      this.endedKeys.add(turnKey)
    }
  }

  /**
   * The background turn key this terminal settles, or null when it belongs to the chat's own
   * foreground turn. Unattributed events fall through to the foreground — a bare terminal is
   * the foreground's, since background starts record their input ids when zcode carries them.
   */
  private settledBackgroundTurn(inputId: string | null): string | null {
    if (inputId === null) {
      return null
    }
    const turnKey = this.keysByInputId.get(inputId)
    if (turnKey === undefined || !this.backgroundKeys.has(turnKey)) {
      return null
    }
    // The registration settles once; the input-id entries stay (the resolution reads them).
    this.backgroundKeys.delete(turnKey)
    return turnKey
  }
}
