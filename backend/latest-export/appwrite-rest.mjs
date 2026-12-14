import https from 'node:https'

// The deployed Appwrite host exposes Node 16 only. Keep this function free of
// SDK/runtime mismatches and use the documented REST API over verified TLS.
export function appwriteApi(endpoint, project, auth) {
  return async (method, route, body) => new Promise((resolve, reject) => {
    const request = https.request(`${endpoint.replace(/\/$/, '')}${route}`, {
      method, headers: { 'Content-Type': 'application/json', 'X-Appwrite-Project': project, ...auth }, timeout: 15000,
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        let value
        try { value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return reject(new Error('Invalid backend response')) }
        if (response.statusCode >= 400) return reject(Object.assign(new Error('Appwrite request failed'), { code: response.statusCode }))
        resolve(value)
      })
    })
    request.on('timeout', () => request.destroy(new Error('Backend timeout')))
    request.on('error', reject)
    request.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

export function databases(api) {
  const documentPath = p => `/databases/${encodeURIComponent(p.databaseId)}/collections/${encodeURIComponent(p.collectionId)}/documents/${encodeURIComponent(p.documentId)}`
  return {
    createTransaction: p => api('POST', '/databases/transactions', p),
    updateTransaction: ({ transactionId, ...p }) => api('PATCH', `/databases/transactions/${encodeURIComponent(transactionId)}`, p),
    getDocument: p => api('GET', `${documentPath(p)}?transactionId=${encodeURIComponent(p.transactionId)}`),
    updateDocument: ({ data, transactionId, ...p }) => api('PATCH', documentPath(p), { data, transactionId }),
    createDocument: ({ databaseId, collectionId, ...p }) => api('POST', `/databases/${encodeURIComponent(databaseId)}/collections/${encodeURIComponent(collectionId)}/documents`, p),
  }
}
