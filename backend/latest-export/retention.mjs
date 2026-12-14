import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { TextDecoder } from 'node:util'

export const DATABASE = 'cloud-saves'
export const COLLECTION = 'tracker_latest_export'
export const MAX_BYTES = 8 * 1024 * 1024

export function prepareExport(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES) throw new Error('Invalid export size')
  let root
  try { root = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { throw new Error('Invalid export JSON') }
  if (!root || root.ExportVersion !== 1 || !Array.isArray(root.BattleHistory) || !Number.isInteger(root.VersionNumber)) throw new Error('Expected official Tower tool_export.json')
  const epoch = Date.parse(root.ExportedAt)
  if (!Number.isFinite(epoch) || epoch > Date.now() + 300000) throw new Error('Invalid export timestamp')
  const payload = gzipSync(bytes).toString('base64')
  if (payload.length > 1000000) throw new Error('Compressed export exceeds storage limit')
  return { payload, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, exportedAt: new Date(epoch).toISOString(), gameVersion: root.VersionNumber }
}

// Only the server can create/update this collection. Every user has ONE fixed
// document ID; transactional conflict retries prevent an older device replacing
// a newer export. No storage files, revisions or temporary export documents.
export async function retainLatest(db, userId, value, permission, attempts = 5) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const { $id: transactionId } = await db.createTransaction({ ttl: 60 })
    const where = { databaseId: DATABASE, collectionId: COLLECTION, documentId: userId, transactionId }
    try {
      let prior
      try { prior = await db.getDocument(where) } catch (e) { if (e.code !== 404) throw e }
      if (prior && (Date.parse(prior.exportedAt) > Date.parse(value.exportedAt) || prior.sha256 === value.sha256)) {
        await db.updateTransaction({ transactionId, rollback: true })
        return { status: prior.sha256 === value.sha256 ? 'unchanged' : 'older-skipped', sha256: prior.sha256, bytes: prior.bytes }
      }
      const data = { ...value, uploadedAt: new Date().toISOString() }
      if (prior) await db.updateDocument({ ...where, data })
      else await db.createDocument({ ...where, data, permissions: [permission] })
      await db.updateTransaction({ transactionId, commit: true })
      return { status: 'saved', sha256: value.sha256, bytes: value.bytes }
    } catch (error) {
      await db.updateTransaction({ transactionId, rollback: true }).catch(() => {})
      if (error.code !== 409 || attempt === attempts - 1) throw error
    }
  }
}
