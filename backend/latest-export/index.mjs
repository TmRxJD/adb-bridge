import { appwriteApi, databases } from './appwrite-rest.mjs'
import { MAX_BYTES, prepareExport, retainLatest } from './retention.mjs'

export default async ({ req, res, error }) => {
  // JWT is injected by Appwrite for authenticated executions. Resolve the user
  // with Account.get; never accept a document ID or user ID from the body.
  const jwt = req.headers['x-appwrite-user-jwt']
  if (!jwt) return res.json({ error: 'Sign in required' }, 401)
  const endpoint = process.env.APPWRITE_FUNCTION_API_ENDPOINT || process.env.APPWRITE_FUNCTION_ENDPOINT || 'https://appwrite.the-tower-run-tracker.com/v1'
  const project = process.env.APPWRITE_FUNCTION_PROJECT_ID
  let user
  try { user = await appwriteApi(endpoint, project, { 'X-Appwrite-JWT': jwt })('GET', '/account') }
  catch (e) { error(`Account verification failed (${e.code || 'transport'})`); return res.json({ error: 'Invalid session' }, 401) }
  let body
  try { body = typeof req.bodyJson === 'object' ? req.bodyJson : JSON.parse(req.bodyText) }
  catch { return res.json({ error: 'Invalid request' }, 400) }
  if (body?.optIn !== true) return res.json({ error: 'Full export backup requires explicit opt-in' }, 403)
  if (typeof body.exportBase64 !== 'string' || body.exportBase64.length > Math.ceil(MAX_BYTES / 3) * 4 || (body.exportBase64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(body.exportBase64))) return res.json({ error: 'Invalid export encoding' }, 400)
  let value
  try { value = prepareExport(Buffer.from(body.exportBase64, 'base64')) }
  catch (e) { return res.json({ error: e.message }, 400) }
  try {
    const key = req.headers['x-appwrite-key']
    const db = databases(appwriteApi(endpoint, project, { 'X-Appwrite-Key': key }))
    return res.json(await retainLatest(db, user.$id, value, `read("user:${user.$id}")`))
  } catch (e) {
    // No payload, session, account ID or backend response bodies in logs.
    error(`Export backup failed (${Number(e.code) || 500})`)
    return res.json({ error: 'Export backup failed; bridge will retry' }, 503)
  }
}
