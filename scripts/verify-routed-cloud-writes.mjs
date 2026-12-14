import assert from 'node:assert/strict'
import { listBattleProfiles, uploadRoutedRuns } from '../plugins/uploader-thetower/routed-run-upload.mjs'
import { TRACKER_RUN_COLLECTION_IDS } from '@tmrxjd/platform/tools'

const { main, extended } = TRACKER_RUN_COLLECTION_IDS
const missing = () => Object.assign(new Error('missing'), { code: 404, type: 'document_not_found' })
const owner = { userId: 'owner', username: 'Example' }
const altProfile = { profileId: 'alt', isPrimary: false }
const mainProfile = { profileId: 'main', isPrimary: true }
const altDoc = { $id: 'alt', name: 'Alt', userId: owner.userId, isPrimary: false }
const mainDoc = { $id: 'main', name: 'Main', userId: owner.userId, isPrimary: true }
const report = Buffer.from(JSON.stringify({
  PlayerID: '1234567890abcdef',
  VersionNumber: 2910,
  BattleHistory: [{
    Tier: 8, Wave: 1234, CoinsEarned: 1e10, BattleDate: '2026-10-13T12:00:00Z', SpotlightDamage: 1e12,
  }],
}))

function fakeDatabase({ failExtended = false, rejectProfile = false } = {}) {
  const reads = []
  const writes = []
  const collections = {
    [main]: new Map(),
    [extended]: new Map(),
    'account-profiles': new Map([['alt', altDoc], ['main', mainDoc]]),
  }
  let failed = false
  function write(collection, id, data) {
    if (rejectProfile && Object.hasOwn(data, 'profileId')) {
      throw Object.assign(new Error('Invalid document structure: Unknown attribute: "profileId"'), { code: 400 })
    }
    if (failExtended && collection === extended && !failed) {
      failed = true
      throw new Error('injected extended failure')
    }
    const row = { ...collections[collection].get(id), ...data, $id: id }
    collections[collection].set(id, row)
    writes.push({ id, collection, data })
  }
  const databases = {
    async listDocuments(_database, collection, rawQueries) {
      const queries = rawQueries.map(query => JSON.parse(query))
      reads.push({ collection, queries })
      let docs = [...collections[collection].values()].sort((a, b) => a.$id.localeCompare(b.$id))
      for (const query of queries) {
        const { attribute, method, values } = query
        if (method === 'equal') docs = docs.filter(doc => values.includes(doc[attribute]))
        if (method === 'isNull') docs = docs.filter(doc => doc[attribute] == null)
        if (method === 'cursorAfter') docs = docs.slice(docs.findIndex(doc => doc.$id === values[0]) + 1)
        if (method === 'limit') docs = docs.slice(0, values[0])
      }
      return { documents: docs }
    },
    async updateDocument(_database, collection, id, data) {
      if (!collections[collection].has(id)) throw missing()
      write(collection, id, data)
    },
    async createDocument(_database, collection, id, data) { write(collection, id, data) },
    async getDocument(_database, collection, id) {
      const existing = collections[collection].get(id)
      if (!existing) throw missing()
      return existing
    },
    async deleteDocument(_database, collection, id) {
      collections[collection].delete(id)
      writes.push({ id, collection, deleted: true })
    },
  }
  return { collections, databases, reads, writes }
}

export async function verifyRoutedCloudWrites() {
  const { databases, collections, reads, writes } = fakeDatabase({ failExtended: true })
  const options = { link: owner, getDatabases: async () => databases }
  assert.deepEqual((await listBattleProfiles(owner, options)).map(profile => profile.profileId), ['alt', 'main'])
  await assert.rejects(uploadRoutedRuns(report, options), /explicitly selected/)
  await assert.rejects(uploadRoutedRuns(report, { ...options, profile: { ...altProfile, isPrimary: true } }), /changed/)
  await assert.rejects(uploadRoutedRuns(report, { ...options, profile: altProfile }), /injected extended failure/)
  assert.equal(collections[main].size, 1)
  assert.equal(collections[extended].size, 0)
  await uploadRoutedRuns(report, { ...options, profile: altProfile })
  assert.equal(collections[main].size, 1, 'retry completes the same run ID')
  assert.equal(collections[extended].size, 1)
  for (const row of writes) {
    assert.equal(row.data.userId, owner.userId)
    assert.equal(row.data.profileId, 'alt')
  }
  for (const read of reads.filter(read => read.collection === main)) {
    assert.ok(read.queries.some(q => q.attribute === 'profileId' && q.values?.[0] === 'alt'))
    assert.ok(read.queries.some(q => q.attribute === 'userId' && q.values?.[0] === owner.userId))
  }

  const altRun = [...collections[main].values()][0]
  const altExtended = [...collections[extended].values()][0]
  await uploadRoutedRuns(report, { ...options, profile: mainProfile })
  assert.deepEqual(collections[main].get(altRun.$id), altRun, 'explicit Main must leave Alt untouched')
  assert.deepEqual(collections[extended].get(altExtended.$id), altExtended)
  const mainWrites = writes.filter(row => row.data.profileId === null)
  assert.deepEqual(new Set(mainWrites.map(row => row.collection)), new Set([main, extended]))
  assert.ok(reads.at(-1).queries.some(q => q.attribute === 'profileId' && q.method === 'isNull'))

  for (let index = 0; index < 102; index += 1) {
    const id = 'a' + index.toString().padStart(3, '0')
    collections[main].set(id, { $id: id, profileId: 'alt', userId: owner.userId })
  }
  const before = writes.length
  assert.equal((await uploadRoutedRuns(report, { ...options, profile: altProfile })).uploaded, 0)
  assert.equal(writes.length, before)
  assert.ok(reads.some(read => read.queries.some(q => q.method === 'cursorAfter')), 'dedup must read past the first page')

  collections['account-profiles'].set('alt', { ...altDoc, userId: 'foreign' })
  await assert.rejects(uploadRoutedRuns(report, { ...options, profile: altProfile }), /changed/)
  assert.equal(writes.length, before)

  const rejectsProfile = fakeDatabase({ rejectProfile: true })
  await assert.rejects(uploadRoutedRuns(report, {
    ...options, profile: altProfile, getDatabases: async () => rejectsProfile.databases,
  }), /profileId|target profile/)
  assert.equal(rejectsProfile.writes.length, 0, 'unprovisioned cloud schema must never fall back to Main')
}
