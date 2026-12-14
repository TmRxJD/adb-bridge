import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { readAccountLink } from '../plugins/uploader-thetower/account-link.mjs'

const link = readAccountLink()
if (!link) throw new Error('Link this computer to your tracker account first.')
const output = process.argv[2]
if (!output || !path.isAbsolute(output)) throw new Error('Supply an absolute path for a new output file.')
const response = await fetch(`${link.endpoint}/databases/cloud-saves/collections/tracker_latest_export/documents/${encodeURIComponent(link.userId)}`, {
  signal: AbortSignal.timeout(30000),
  headers: { 'X-Appwrite-Project': link.projectId, 'X-Appwrite-Session': link.sessionSecret },
})
if (!response.ok) throw new Error(`Export retrieval failed (HTTP ${response.status}).`)
const doc = await response.json()
const bytes = gunzipSync(Buffer.from(doc.payload, 'base64'), { maxOutputLength: 8 * 1024 * 1024 })
const sha256 = createHash('sha256').update(bytes).digest('hex')
if (sha256 !== doc.sha256 || bytes.length !== doc.bytes) throw new Error('Export integrity check failed.')
fs.writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 })
console.log(JSON.stringify({ path: output, bytes: bytes.length, sha256, exportedAt: doc.exportedAt }))
