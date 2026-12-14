import { uploadFullExport } from './full-export.mjs'
import {
  clearAccountLink,
  describeAccountLink,
  isAccountLinked,
  readAccountLink,
  writeAccountLink,
} from './account-link.mjs'
import { exchangeLinkToken, revokeBridgeSession } from './session-exchange.mjs'
import {
  SETTINGS_SCHEMA,
  readConfig,
  writeConfig,
  isAutoUploadEnabled,
  readSettings,
  setAutoUploadEnabled,
  writeSettings,
} from './config.mjs'
import { acquireSaveBytes, sumCounts, uploadRunsFromSaveBytes } from './run-upload.mjs'
import { listBattleProfiles, uploadRoutedRuns } from './routed-run-upload.mjs'
import { createBattleRouting } from './battle-routing.mjs'

/**
 * The Tower's uploader for adb-bridge.
 *
 * The bridge loads this uploader only when The Tower is enabled.
 */

/** Human-readable lines for the bridge to log, built from an upload result. */
function summarize(runs, domains) {
  const messages = []
  if (runs?.uploaded > 0) {
    messages.push(`${runs.uploaded} new run(s) sent to your tracker.`)
  }
  const filteredCount = sumCounts(runs?.filtered)
  if (filteredCount > 0) {
    messages.push(`${filteredCount} run(s) skipped by your upload rules.`)
  }
  if (runs?.replaced > 0) {
    messages.push(`${runs.replaced} tournament run(s) replaced by a higher wave.`)
  }
  if (domains?.written?.length > 0) {
    messages.push(`updated ${domains.written.join(', ')}.`)
  }
  return messages
}

let routing
const withRoutingLock = work => routing ? routing.exclusive(work) : work()

const uploader = {
  isLinked: () => isAccountLinked(),

  isAutoUploadEnabled: () => isAutoUploadEnabled(),

  async setAutoUpload(enabled) {
    return withRoutingLock(() => setAutoUploadEnabled(enabled))
  },

  createBattleRouting({ discover }) {
    routing = createBattleRouting({
      discover,
      getLink: readAccountLink,
      readConfig,
      writeConfig,
      getProfiles: listBattleProfiles,
      upload: (bytes, options) => uploadRoutedRuns(bytes, { ...options, filters: readSettings() }),
    })
    return routing
  },

  describeLink: () => describeAccountLink(),

  /** What uploads and how runs are filtered; drawn by the tray's settings window. */
  get settingsSchema() {
    return routing ? SETTINGS_SCHEMA.filter(field => field.key !== 'domains' && field.key !== 'fullExportBackup') : SETTINGS_SCHEMA
  },
  getSettings() {
    const settings = readSettings()
    return routing ? { ...settings, fullExportBackup: false } : settings
  },
  async setSettings(patch) {
    return withRoutingLock(() => {
      if (!routing) return writeSettings(patch)
      const settings = readSettings()
      writeSettings({ ...patch, domains: settings.domains, fullExportBackup: settings.fullExportBackup })
      return uploader.getSettings()
    })
  },

  /**
   * Exchange the website's one-time link token for this bridge's own session.
   *
   * The session grants full account access, so account-link.mjs writes it 0600
   * and ACL-restricts it on Windows. It appears in the account's session list
   * and can be revoked there, or by unlinking.
   */
  async link(payload) {
    return withRoutingLock(() => linkAccount(payload))
  },

  async unlink() {
    return withRoutingLock(async () => {
      setAutoUploadEnabled(false)
      await revokeBridgeSession(readAccountLink())
      clearAccountLink()
    })
  },

  acquireSaveBytes: options => acquireSaveBytes(options),

  async upload(bytes, options = {}) {
    if (routing) return { messages: ['Select a mapped Android account to upload battle reports.'] }

    const log = options.log ?? (() => {})
    const link = readAccountLink()
    if (!link) return { retry: true, messages: ['Link a tracker account before uploading.'] }
    const settings = readSettings()
    const domainsEnabled = settings.domains

    let retry = false
    let runs = { uploaded: 0, skipped: 0, total: 0 }
    if (domainsEnabled.includes('runs')) {
      try {
        runs = await uploadRunsFromSaveBytes(bytes, { link, log, filters: settings })
      } catch (error) {
        retry = true
        log(`Run upload failed: ${error?.message || error}`)
      }
    }

    // Opted-in domains ride along on the save already in hand, and are imported
    // lazily so a runs-only user never loads that code path.
    let domains = { written: [], skipped: [], unchanged: [] }
    if (domainsEnabled.some(domain => domain !== 'runs')) {
      try {
        const { uploadDomainsFromSaveBytes } = await import('./domain-upload.mjs')
        domains = await uploadDomainsFromSaveBytes(bytes, { link, log, domains: domainsEnabled })
      } catch (error) {
        retry = true
        log(`Domain upload failed: ${error?.message || error}`)
      }
    }

    let fullExport = { status: 'disabled' }
    if (settings.fullExportBackup && readSettings().fullExportBackup
      && readAccountLink()?.sessionSecret === link.sessionSecret) {
      try {
        fullExport = await uploadFullExport(bytes, { link, optIn: true })
      } catch (error) {
        fullExport = { status: 'failed' }
        log(error.message)
      }
    }
    const messages = summarize(runs, domains)
    if (fullExport.status === 'saved') messages.push('Latest full export backed up privately; previous copy replaced.')
    return { ...runs, domains, fullExport, retry: retry || fullExport.status === 'failed', messages }
  },
}

async function linkAccount(payload) {
  const exchanged = await exchangeLinkToken({
    endpoint: payload?.endpoint,
    projectId: payload?.projectId,
    userId: payload?.linkToken?.userId,
    secret: payload?.linkToken?.secret,
  })
  // Replacing an existing link: drop the old session rather than orphaning it.
  const previous = readAccountLink()
  if (!previous || previous.userId !== exchanged.userId
    || previous.endpoint !== payload.endpoint || previous.projectId !== payload.projectId) {
    writeConfig({ autoUpload: false, battleRouting: null, filters: { ...readConfig().filters, fullExportBackup: false } })
  }
  writeAccountLink({
    endpoint: payload.endpoint,
    projectId: payload.projectId,
    sessionSecret: exchanged.sessionSecret,
    userId: exchanged.userId,
    username: exchanged.username ?? payload?.username,
  })
  if (previous && previous.sessionSecret !== exchanged.sessionSecret) {
    await revokeBridgeSession(previous)
  }
  return describeAccountLink()
}

export default uploader
