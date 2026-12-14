import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gunzipSync } from 'node:zlib'
import { prepareExport, retainLatest } from '../backend/latest-export/retention.mjs'
import { uploadFullExport } from '../plugins/uploader-thetower/full-export.mjs'
import { normalizeSettings } from '../plugins/uploader-thetower/config.mjs'
const bytes = (at = '2026-01-01T00:00:00Z') => Buffer.from(`{ "ExportVersion":1,"VersionNumber":1320,"ExportedAt":"${at}","BattleHistory":[] }\n`)
function store() {
  const docs = new Map(), txs = new Map()
  let n = 0
  return { docs,
    async createTransaction() { const $id = String(++n); txs.set($id, {}); return { $id } },
    async getDocument(p) { const t = txs.get(p.transactionId); t.id = p.documentId; t.prior = docs.get(t.id); if (!t.prior) throw { code: 404 }; return t.prior },
    async createDocument(p) { txs.get(p.transactionId).write = p },
    async updateDocument(p) { txs.get(p.transactionId).write = p },
    async updateTransaction(p) {
      const t = txs.get(p.transactionId)
      if (p.commit) {
        if (docs.get(t.id) !== t.prior) throw { code: 409 }
        docs.set(t.id, { ...t.write.data, permissions: t.write.permissions ?? t.prior?.permissions })
      }
      txs.delete(p.transactionId)
    },
  }
}
test('backup is separately opt-in; domain migrations cannot turn it on', () => {
  for (const raw of [{}, { domains: ['runs'] }, { fullExportBackup: 'true' }]) assert.equal(normalizeSettings(raw).fullExportBackup, false)
  assert.equal(normalizeSettings({ fullExportBackup: true }).fullExportBackup, true)
})
test('opt-out performs no account access or request', async () => {
  assert.deepEqual(await uploadFullExport(null, { fetch() { throw Error('network') } }), { status: 'disabled' })
})
test('compression preserves original bytes including whitespace and newline', () => {
  const original = bytes(); const value = prepareExport(original)
  assert.deepEqual(gunzipSync(Buffer.from(value.payload, 'base64')), original)
})
test('rejects truncated, nonofficial and future exports before storage', () => {
  for (const input of [Buffer.from('{'), Buffer.from('{}'), bytes('2999-01-01T00:00:00Z')]) assert.throws(() => prepareExport(input))
})
test('one fixed slot; replacement, stale retry, dedup and owner isolation', async () => {
  const db = store(), old = prepareExport(bytes()), latest = prepareExport(bytes('2026-02-01T00:00:00Z'))
  await retainLatest(db, 'a', old, 'read-owner-a')
  assert.equal((await retainLatest(db, 'a', latest, 'read-owner-a')).status, 'saved')
  assert.equal((await retainLatest(db, 'a', old, 'read-owner-a')).status, 'older-skipped')
  assert.equal((await retainLatest(db, 'a', latest, 'read-owner-a')).status, 'unchanged')
  assert.equal(db.docs.size, 1); assert.equal(db.docs.get('a').sha256, latest.sha256)
  assert.deepEqual(db.docs.get('a').permissions, ['read-owner-a'])
  await retainLatest(db, 'b', old, 'read-owner-b')
  assert.equal(db.docs.size, 2); assert.equal(db.docs.get('a').sha256, latest.sha256)
})
test('overlapping device uploads conflict and retry without restoring an older copy', async () => {
  const db = store(), old = prepareExport(bytes()), latest = prepareExport(bytes('2026-02-01T00:00:00Z'))
  await Promise.all([retainLatest(db, 'a', latest, 'owner'), retainLatest(db, 'a', old, 'owner')])
  assert.equal(db.docs.size, 1); assert.equal(db.docs.get('a').sha256, latest.sha256)
})
test('failed commit preserves previous export and reports failure', async () => {
  const db = store(), old = prepareExport(bytes()); await retainLatest(db, 'a', old, 'owner')
  const original = db.updateTransaction.bind(db)
  db.updateTransaction = p => p.commit ? Promise.reject({ code: 503 }) : original(p)
  await assert.rejects(retainLatest(db, 'a', prepareExport(bytes('2026-02-01T00:00:00Z')), 'owner'))
  assert.equal(db.docs.get('a').sha256, old.sha256)
})

test('configured export path cannot select a private save', async () => {
  const { discoverNativeHostSave } = await import('../src/save/native-save-discovery.mjs')
  const previous = process.env.ADB_BRIDGE_TOWER_EXPORT_PATH
  process.env.ADB_BRIDGE_TOWER_EXPORT_PATH = '/private/playerInfo.dat'
  try { await assert.rejects(discoverNativeHostSave({ id: 'thetower' }, 'darwin'), /absolute tool_export.json/) }
  finally { if (previous === undefined) delete process.env.ADB_BRIDGE_TOWER_EXPORT_PATH; else process.env.ADB_BRIDGE_TOWER_EXPORT_PATH = previous }
})
