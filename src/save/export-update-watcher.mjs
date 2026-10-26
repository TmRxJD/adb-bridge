import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isTowerExportPath } from './device-paths.mjs'
import { probeRemoteSaveStamp } from './pull-save.mjs'

/** Notify connected sites when their last successfully pulled official export changes. */
export function createExportUpdateWatcher({ profile, onUpdate, hasClients, intervalMs = 15000, probeStamp = probeRemoteSaveStamp }) {
  let source = null
  let lastStamp = null
  let checking = false
  let generation = 0
  async function stampOf(current) {
    if (current.localPath) {
      const bytes = await fs.readFile(current.localPath)
      return createHash('sha256').update(bytes).digest('hex')
    }
    return probeStamp(current.deviceSerial, current.remotePath, profile)
  }
  async function track(result) {
    if (profile.id !== 'thetower') return
    if (result.localPath) {
      if (!/[\\/]tool_export\.json$/i.test(result.localPath)) return
    } else if (!isTowerExportPath(profile, result.remotePath)) return
    const currentGeneration = ++generation
    source = result
    lastStamp = null
    try {
      const stamp = await stampOf(result)
      if (generation === currentGeneration) lastStamp = stamp
    } catch { /* A transient unavailable export will be retried by the next poll. */ }
  }
  async function scanNow() {
    if (checking || !source || !hasClients()) return
    checking = true
    const current = source
    const currentGeneration = generation
    try {
      const stamp = await stampOf(current)
      if (generation !== currentGeneration || stamp == null) return
      if (lastStamp != null && stamp !== lastStamp) {
        onUpdate({ type: 'EXPORT_UPDATED', gameId: 'thetower', deviceSerial: current.deviceSerial, remotePath: current.remotePath })
      }
      lastStamp = stamp
    } catch { /* Do not fall back to private files when an export disappears. */ }
    finally { checking = false }
  }
  let timer = setInterval(() => void scanNow(), intervalMs)
  timer.unref?.()
  return {
    track, scanNow,
    setScanInterval(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return
      clearInterval(timer)
      timer = setInterval(() => void scanNow(), ms)
      timer.unref?.()
    },
    stop() { clearInterval(timer); source = null; generation++ },
  }
}
