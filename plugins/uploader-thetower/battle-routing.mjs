import { createHash } from 'node:crypto'

const hash = value => createHash('sha256').update(value).digest('hex')
const sourcePattern = /^[a-f0-9]{64}$/
const profilePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/
const accountKey = link => hash(JSON.stringify([link.endpoint, link.projectId, link.userId]))
const readRevision = (link, config) => hash(JSON.stringify([link ? accountKey(link) : null, config.battleRouting?.revision ?? null]))
const text = error => error instanceof Error ? error.message : String(error)

function parseOfficialSource(candidate) {
  if (candidate.error) throw new Error(candidate.error)
  if (!candidate.androidId || !candidate.bootId || !candidate.user) throw new Error('Device identity unavailable.')
  const exported = JSON.parse(candidate.bytes.toString('utf8').replace(/^\uFEFF/, ''))
  if (typeof exported?.PlayerID !== 'string' || !/^[a-z0-9]{16}$/i.test(exported.PlayerID)) {
    throw new Error('The official export has no supported Player ID.')
  }
  const gameId = exported.PlayerID.toUpperCase()
  const sourceId = hash(JSON.stringify([candidate.androidId, candidate.user, gameId]))
  return {
    ...candidate,
    gameId,
    sourceId,
    row: {
      sourceId,
      gameAccountId: '••••' + gameId.slice(-4),
      label: typeof exported.UserName === 'string' && exported.UserName.trim()
        ? candidate.label + ' · ' + exported.UserName.trim().slice(0, 80)
        : candidate.label,
      deviceSerial: candidate.deviceSerial,
      connected: true,
    },
  }
}

function readStoredRouting(config, link) {
  if (!link || config.battleRouting?.owner !== accountKey(link)) return []
  const mappings = config.battleRouting.mappings
  if (!Array.isArray(mappings)) return []
  return mappings.filter(mapping => sourcePattern.test(mapping?.row?.sourceId ?? '')
    && profilePattern.test(mapping?.profileId ?? '') && typeof mapping?.enabled === 'boolean')
}

const publicMapping = mapping => ({
  sourceId: mapping.row.sourceId, profileId: mapping.profileId, enabled: mapping.enabled,
})

function validateMappings(mappings, sources, profiles) {
  if (!Array.isArray(mappings) || mappings.length > 64) throw new Error('Provide up to 64 battle report mappings.')
  const sourceIds = new Set()
  const enabledProfiles = new Set()
  return mappings.map(mapping => {
    if (!sourcePattern.test(mapping?.sourceId ?? '') || !profilePattern.test(mapping?.profileId ?? '')
      || typeof mapping?.enabled !== 'boolean') {
      throw new Error('Each mapping requires a known device account, profile and enabled value.')
    }
    const row = sources.get(mapping.sourceId)
    if (!row || !profiles.some(profile => profile.profileId === mapping.profileId)) {
      throw new Error('An emulator account or tracker profile is unavailable. Refresh the settings and try again.')
    }
    if (sourceIds.has(mapping.sourceId) || (mapping.enabled && enabledProfiles.has(mapping.profileId))) {
      throw new Error('Each enabled emulator account must have a different tracker profile.')
    }
    sourceIds.add(mapping.sourceId)
    if (mapping.enabled) enabledProfiles.add(mapping.profileId)
    return { row, profileId: mapping.profileId, enabled: mapping.enabled }
  })
}

export function createBattleRouting({ discover, getLink, readConfig, writeConfig, getProfiles, upload }) {
  let tail = Promise.resolve()
  const uploads = new Map()
  const uploadErrors = new Map()

  function exclusive(work) {
    const result = tail.then(work)
    tail = result.catch(() => {})
    return result
  }

  async function observe(stored, { discoverAll = false } = {}) {
    let candidates
    try {
      candidates = await discover({ discoverAll })
    } catch (error) {
      candidates = [{ error: text(error), deviceSerial: 'adb' }]
    }
    const live = new Map()
    const errors = []
    const gamesBySource = new Map()
    const observedByGame = new Map()
    const report = (sourceId, message) => errors.push({ sourceId, code: 'source-unavailable', message })
    for (const candidate of candidates) {
      try {
        const source = parseOfficialSource(candidate)
        const aliases = observedByGame.get(source.gameId) ?? new Map()
        aliases.set(JSON.stringify([source.sourceId, source.bootId]), source)
        observedByGame.set(source.gameId, aliases)
      } catch (error) {
        report(candidate.deviceSerial, text(error))
      }
    }
    for (const aliases of observedByGame.values()) {
      for (const source of aliases.values()) {
        gamesBySource.set(source.sourceId, { ...source.row, connected: aliases.size === 1 })
        if (aliases.size === 1) live.set(source.sourceId, source)
        else report(source.sourceId, 'This game account is open on multiple Android devices. Close its duplicate session.')
      }
    }
    const rows = new Map(stored.map(mapping => [mapping.row.sourceId, { ...mapping.row, connected: false }]))
    for (const [sourceId, row] of gamesBySource) rows.set(sourceId, row)
    return { rows, live, errors }
  }

  function snapshot(link, config, observed, profiles, profileError) {
    const stored = readStoredRouting(config, link)
    const { rows, errors } = observed
    const revision = readRevision(link, config)
    const sources = [...rows.values()].map(row => {
      const lastUploadAt = uploads.get(row.sourceId)?.lastUploadAt
      return lastUploadAt ? { ...row, lastUploadAt } : row
    })
    const stale = stored.filter(mapping => mapping.enabled
      && !profileError && !profiles.some(profile => profile.profileId === mapping.profileId))
    return {
      version: 1,
      accountUserId: link?.userId ?? null,
      revision,
      sources,
      profiles,
      mappings: stored.map(publicMapping),
      errors: [
        ...errors,
        ...(profileError ? [{ sourceId: '', code: 'profiles-unavailable', message: profileError }] : []),
        ...stale.map(mapping => ({
          sourceId: mapping.row.sourceId, code: 'profile-unavailable', message: 'The mapped tracker profile is unavailable.',
        })),
        ...[...uploadErrors].filter(([id]) => rows.has(id)).map(([sourceId, message]) => ({
          sourceId, code: 'upload-failed', message,
        })),
      ],
    }
  }

  async function readSnapshot({ discoverAll = false } = {}) {
    const link = getLink()
    const config = readConfig()
    const [observed, profiles] = await Promise.all([
      observe(readStoredRouting(config, link), { discoverAll }),
      link ? getProfiles(link).then(values => ({ values }), error => ({ values: [], error: text(error) })) : { values: [] },
    ])
    return snapshot(link, config, observed, profiles.values, profiles.error)
  }

  function setMappings(mappings, expected) {
    return exclusive(async () => {
      const current = await readSnapshot()
      const link = getLink()
      if (!link || current.accountUserId !== expected.accountUserId || current.revision !== expected.revision) {
        throw new Error('The tracker account or routing changed. Refresh the settings and try again.')
      }
      const rows = new Map(current.sources.map(row => {
        const { sourceId, gameAccountId, label, deviceSerial, connected } = row
        return [sourceId, { sourceId, gameAccountId, label, deviceSerial, connected }]
      }))
      const validated = validateMappings(mappings, rows, current.profiles)
      writeConfig({ battleRouting: {
        owner: accountKey(link),
        revision: hash(JSON.stringify([current.revision, validated])),
        mappings: validated,
      } })
      uploads.clear()
      uploadErrors.clear()
      const config = readConfig()
      return snapshot(link, config, { rows, errors: current.errors }, current.profiles)
    })
  }

  function setAutoUpload(enabled, expected = {}) {
    return exclusive(async () => {
      const link = getLink()
      const config = readConfig()
      if (enabled && (!link || expected.accountUserId !== link.userId || expected.revision !== readRevision(link, config)
        || !readStoredRouting(config, link).some(mapping => mapping.enabled))) {
        throw new Error('Refresh the linked tracker account and enable a battle report mapping before turning on auto upload.')
      }
      if (enabled) {
        const profiles = await getProfiles(link)
        if (!readStoredRouting(config, link).some(mapping => mapping.enabled
          && profiles.some(profile => profile.profileId === mapping.profileId))) {
          throw new Error('There is no enabled mapping with a current tracker profile.')
        }
      }
      writeConfig({ autoUpload: enabled })
    })
  }

  function run({ automatic = false, accountUserId, revision, sourceId, log } = {}) {
    return exclusive(async () => {
      const link = getLink()
      const config = readConfig()
      if (automatic && config.autoUpload !== true) return null
      if (!link || (!automatic && (accountUserId !== link.userId || revision !== readRevision(link, config)))) {
        if (automatic) return null
        throw new Error('Refresh the linked tracker account before uploading.')
      }
      const stored = readStoredRouting(config, link)
      const mappings = stored.filter(mapping => mapping.enabled && (!sourceId || mapping.row.sourceId === sourceId))
      if (!mappings.length) {
        if (automatic) return null
        throw new Error('Enable a battle report mapping before uploading.')
      }
      const observed = await observe(stored)
      const connected = mappings.filter(mapping => observed.live.has(mapping.row.sourceId))
      if (!connected.length) {
        if (automatic) return null
        throw new Error('The mapped Android game account is unavailable.')
      }
      const profiles = await getProfiles(link)
      const results = await Promise.all(connected.map(async mapping => {
        const id = mapping.row.sourceId
        try {
          if (stored.filter(other => other.enabled && other.profileId === mapping.profileId).length !== 1) {
            throw new Error('More than one device account is mapped to this profile.')
          }
          const profile = profiles.find(value => value.profileId === mapping.profileId)
          if (!profile) throw new Error('The mapped tracker profile is unavailable.')
          const source = observed.live.get(id)
          const digest = hash(source.bytes)
          if (automatic && uploads.get(id)?.digest === digest) return null
          const result = await upload(source.bytes, { link, profile, log })
          uploads.set(id, { digest, lastUploadAt: new Date().toISOString() })
          uploadErrors.delete(id)
          return result
        } catch (error) {
          const message = text(error)
          uploadErrors.set(id, message)
          log?.('Battle report upload failed for ' + mapping.row.label + '. ' + message)
          return { error: message }
        }
      }))
      const completed = results.filter(result => result && !result.error)
      const errors = results.filter(result => result?.error).map(result => result.error)
      if (!automatic && !completed.length && errors.length) throw new Error(errors.join(' '))
      return {
        uploaded: completed.reduce((count, result) => count + result.uploaded, 0),
        skipped: completed.reduce((count, result) => count + result.skipped, 0),
        total: completed.reduce((count, result) => count + result.total, 0),
        messages: errors,
        source: 'Configured Android game accounts',
      }
    })
  }

  return { snapshot: () => exclusive(() => readSnapshot({ discoverAll: true })), setMappings, setAutoUpload, run, exclusive }
}
