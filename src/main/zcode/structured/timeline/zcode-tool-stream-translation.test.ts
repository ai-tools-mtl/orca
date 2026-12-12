import { describe, expect, it } from 'vitest'
import { zcodeModelStreamingEvents } from './zcode-tool-stream-translation'

// A provider/model failure arrives as a delta-less model.streaming event; dropping it left the
// turn silent at Working until a terminal event (the SubQ 403 field case).
describe('zcodeModelStreamingEvents', () => {
  it('surfaces a stream error as one status row per turn', () => {
    const events = zcodeModelStreamingEvents({ kind: 'error' }, 'turn-1', 'sess-1')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'item.open',
      item: 'turn-1:stream-error',
      body: { kind: 'status' }
    })
  })

  it('keeps the other delta-less framing events silent', () => {
    expect(zcodeModelStreamingEvents({ kind: 'finish' }, 'turn-1', 'sess-1')).toEqual([])
    expect(zcodeModelStreamingEvents({ kind: 'start' }, 'turn-1', 'sess-1')).toEqual([])
  })
})
