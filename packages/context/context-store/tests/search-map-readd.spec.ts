/** Documents written after a deletion must survive the map build. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { isSearchMapReady, openContextStore } from '../src/index.ts'

it('keeps documents re-added after a session deletion during the map build', async () => {
  const home = await mkdtemp(join(tmpdir(), 'search-map-readd-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const options = { dshHome: home, projectId: 'p1' }
  const first = await openContextStore(options)
  const add = (store: typeof first, id: string, text: string): Promise<unknown> =>
    store.upsertSearchDocument({ source: 'user-message', sourceId: id, projectId: 'p1', sessionId: 's1', text })
  first.db.exec('BEGIN')
  for (const table of ['fts_unicode', 'fts_trigram']) {
    const insert = first.db.prepare(`INSERT INTO ${table} (text, source, source_id, project_id, session_id) VALUES (?, 'user-message', ?, 'p1', 's1')`)
    for (let index = 0; index < 3_000; index += 1) insert.run(`outdated ${String(index)}`, `old:${String(index)}`)
  }
  first.db.exec('COMMIT')
  first.db.exec('DELETE FROM fts_doc_map')
  await first.close()

  const store = await openContextStore(options)
  onTestFinished(() => store.close())
  expect(isSearchMapReady(store.db)).toBe(false)
  await store.deleteSession('s1')
  await add(store, 'new:1', 'replacement text')
  await add(store, 'old:7', 'replacement again')
  await store.whenSearchMapReady()

  expect(store.search('replacement', { limit: 50 }).map(hit => hit.sourceId).sort()).toEqual(['new:1', 'old:7'])
  expect(store.search('outdated', { limit: 50 })).toEqual([])
})
