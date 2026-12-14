import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchRecentRuns } from '../plugins/uploader-thetower/run-upload.mjs'

test('dedup reads past the first 100 rows and stops at the last page', async () => {
  const seen = []
  const rows = Array.from({ length: 101 }, (_, i) => ({ $id: `row${String(i).padStart(3, '0')}` }))
  const db = { async listDocuments(_db, _collection, queries) {
    seen.push(queries)
    return { documents: seen.length === 1 ? rows.slice(0, 100) : rows.slice(100) }
  } }
  const result = await fetchRecentRuns(db, 'owner')
  assert.equal(result.docs.length, 101)
  assert.equal(seen.length, 2)
  assert.ok(seen[1].some(query => query.includes('cursorAfter')))
})

test('a later dedup page failing aborts before any write', async () => {
  let calls = 0
  const db = { async listDocuments() {
    if (++calls === 2) throw Error('offline')
    return { documents: Array.from({ length: 100 }, (_, i) => ({ $id: String(i) })) }
  } }
  await assert.rejects(fetchRecentRuns(db, 'owner'), /de-duplication/)
})
