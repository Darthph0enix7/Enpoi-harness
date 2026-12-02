import assert from 'node:assert/strict'
import { test } from 'node:test'
import { asRecord, asString, contentBlocks, parseSessionEvent, textOf } from '../lib/types/events.js'
import { parseModelGroups } from '../lib/types/models.js'

test('malformed journal events are rejected at the validation boundary', () => {
  assert.equal(parseSessionEvent(undefined), undefined)
  assert.equal(parseSessionEvent(null), undefined)
  assert.equal(parseSessionEvent([]), undefined)
  assert.equal(parseSessionEvent({ type: 'turn/start' }), undefined)
  assert.equal(parseSessionEvent({ type: 'turn/start', seq: '1', time: 2, data: {} }), undefined)
  const valid = parseSessionEvent({ type: 'turn/start', seq: 1, time: 2, data: null, extra: true })
  assert.deepEqual(valid, { type: 'turn/start', seq: 1, time: 2, data: {} })
  assert.deepEqual(contentBlocks([null, 1, { type: 'text', text: 'ok' }, { type: 'text', text: 2 }]), [{ type: 'text', text: 'ok' }, { type: 'text' }])
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'r' }, { type: 'text', text: 'b' }]), 'ab')
  assert.equal(asString(asRecord({ id: 'x' })?.id), 'x')
})

test('malformed model-group artifacts are filtered into owned rows', () => {
  assert.deepEqual(parseModelGroups(null), [])
  assert.deepEqual(parseModelGroups([]), [])
  const rows = parseModelGroups({
    good: {
      id: 'free', label: 'Free', disabled: false,
      links: [{ provider: 'p', model: 'm' }, null, { provider: 'p' }],
      members: [{ provider: 'p', model: 'm', reasoningEffort: 'high' }, 'bad'],
    },
    bad: 'not-a-group',
  })
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.id, 'free')
  assert.deepEqual(rows[0]?.links, [{ provider: 'p', model: 'm' }])
  assert.deepEqual(rows[0]?.members, [{ provider: 'p', model: 'm', reasoningEffort: 'high' }])
  assert.deepEqual(parseModelGroups([{ id: '', label: 'empty' }]), [])
})
