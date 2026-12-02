import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TuiApp } from '../lib/types/app.js'

function harness() {
  const app = Object.create(TuiApp.prototype)
  app.lastSeq = undefined
  app.firstSeq = undefined
  app.records = []
  app.s = { gray: text => text }
  app.printed = []
  app.banners = []
  app.notes = []
  app.printHeader = () => { app.printed.push('header') }
  app.printRecords = records => { app.printed.push(records.map(entry => entry.event.seq)) }
  app.printPermanent = text => { app.banners.push(text) }
  app.note = (text, tone) => { app.notes.push({ text, tone }) }
  app.scheduleRender = () => {}
  return app
}

const record = seq => ({ event: { seq, type: 'user/message', data: {} } })

test('a fresh follow snapshot establishes the cursor', () => {
  const app = harness()
  app.handleFollowFrame({ type: 'snapshot', projections: { values: {} }, cursor: 2, records: [record(1), record(2)] })
  assert.deepEqual(app.records.map(event => event.seq), [1, 2])
  assert.equal(app.lastSeq, 2)
})

test('a resumed follow appends only records after the cursor', () => {
  const app = harness()
  app.handleFollowFrame({ type: 'snapshot', projections: { values: {} }, cursor: 2, records: [record(1), record(2)] })
  app.handleFollowFrame({ type: 'snapshot', projections: { values: {} }, cursor: 4, resumedFromSeq: 2, records: [record(3), record(4)] })
  assert.deepEqual(app.records.map(event => event.seq), [1, 2, 3, 4])
  assert.equal(app.lastSeq, 4)
})

test('a replacement snapshot rebases instead of filtering against a stale cursor', () => {
  const app = harness()
  app.input = 'unsubmitted draft'
  app.cursor = 6
  app.handleFollowFrame({ type: 'snapshot', projections: { values: {} }, cursor: 4, records: [record(1), record(2), record(3), record(4)] })
  app.handleFollowFrame({ type: 'snapshot', projections: { values: {} }, cursor: 3, records: [record(1), record(2), record(3)] })
  assert.deepEqual(app.records.map(event => event.seq), [1, 2, 3])
  assert.equal(app.lastSeq, 3)
  assert.deepEqual(app.banners, ['── transcript rebased after reconnect ──'])
  assert.equal(app.input, 'unsubmitted draft')
  assert.equal(app.cursor, 6)
})

test('the session roster paints its loading state before the Host answers', () => {
  const app = Object.create(TuiApp.prototype)
  app.sessionsLoading = true
  app.sessions = []
  app.nextCursor = undefined
  app.s = { bold: text => text, brightCyan: text => text, gray: text => text }
  const lines = app.sessionModal(80, 20)
  assert.match(lines.join('\n'), /loading…/u)
  assert.match(lines.join('\n'), /Ctrl\+N still starts a new session/u)
})
