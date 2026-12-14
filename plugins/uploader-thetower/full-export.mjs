import { readAccountLink } from './account-link.mjs'

export async function uploadFullExport(bytes, options = {}) {
  if (options.optIn !== true) return { status: 'disabled' }
  const link = options.link ?? readAccountLink()
  if (!link?.userId || !link.sessionSecret) throw new Error('Link your tracker account first.')
  const response = await (options.fetch ?? fetch)(`${link.endpoint.replace(/\/$/, '')}/functions/tower-latest-export/executions`, {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
    headers: { 'Content-Type': 'application/json', 'X-Appwrite-Project': link.projectId, 'X-Appwrite-Session': link.sessionSecret },
    body: JSON.stringify({ body: JSON.stringify({ optIn: true, exportBase64: Buffer.from(bytes).toString('base64') }), async: false }),
  })
  if (!response.ok) throw new Error(`Export backup unavailable (HTTP ${response.status}).`)
  const execution = await response.json()
  if (execution.responseStatusCode !== 200) throw new Error(`Export backup failed (HTTP ${execution.responseStatusCode || 503}).`)
  const result = JSON.parse(execution.responseBody)
  if (!['saved', 'unchanged', 'older-skipped'].includes(result?.status)) throw new Error('Invalid export backup receipt.')
  return result
}
