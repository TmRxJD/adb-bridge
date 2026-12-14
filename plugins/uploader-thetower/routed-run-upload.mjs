import { createHash } from 'node:crypto'
import { Account, Client, Databases, Permission, Role, Query } from 'appwrite'
import {
  buildBattleRunDedupKeysFromStoredRun,
  buildStitchedTrackerRunFromBattleHistorySaveEntry,
  buildTrackerRunDocumentPermissions,
  buildTrackerRunExtendedDocumentPayload,
  softDeleteTrackerRunCloudDocuments,
  writeTrackerRunCloudDocumentPair,
  TRACKER_RUN_COLLECTION_IDS,
} from '../../dist/tower-platform.cjs'
import { buildBattleRunDedupKeyFromBattleEntry } from 'thetowersdk/save'
import { filterBattleRuns, planTournamentKeepBest } from './run-filters.mjs'
import { extractBattleRunsFromSave, sumCounts } from './run-upload.mjs'

const RUNS_DATABASE_ID = 'run-tracker-data'

function createClient(link) {
  const client = new Client().setEndpoint(link.endpoint).setProject(link.projectId)
  // The website hands over its session secret; we act as that user, with that
  // user's own document permissions. No API key is involved.
  client.setSession(link.sessionSecret)
  return client
}

async function assertSessionValid(client) {
  try {
    return await new Account(client).get()
  } catch {
    throw new Error(
      'This computer is no longer signed in to your tracker account. Open the import page and link this computer again.',
    )
  }
}

const PROFILE_DATABASE = 'users'
const PROFILE_COLLECTION = 'account-profiles'
const PAGE_SIZE = 100

async function listAll(databases, database, collection, queries) {
  const docs = []
  const seen = new Set()
  let cursor = []
  for (;;) {
    const page = await databases.listDocuments(database, collection, [
      ...queries, Query.orderAsc('$id'), Query.limit(PAGE_SIZE), ...cursor,
    ])
    if (!Array.isArray(page?.documents)) throw new Error('Appwrite returned an invalid document page.')
    for (const document of page.documents) {
      if (!document?.$id || seen.has(document.$id)) throw new Error('Appwrite pagination made no progress.')
      seen.add(document.$id)
      docs.push(document)
    }
    if (page.documents.length < PAGE_SIZE) return docs
    cursor = [Query.cursorAfter(page.documents.at(-1).$id)]
  }
}

async function getScopedDatabases(link) {
  const client = createClient(link)
  const account = await assertSessionValid(client)
  if (account?.$id !== link.userId) throw new Error('The linked tracker session belongs to another account.')
  return new Databases(client)
}

export async function listBattleProfiles(link, options = {}) {
  const databases = await (options.getDatabases ?? getScopedDatabases)(link)
  const documents = await listAll(databases, PROFILE_DATABASE, PROFILE_COLLECTION, [Query.equal('userId', link.userId)])
  for (const doc of documents) {
    if (doc.userId !== link.userId || typeof doc.name !== 'string' || typeof doc.isPrimary !== 'boolean') {
      throw new Error('Could not verify the ownership of the tracker profiles.')
    }
  }
  if (documents.filter(doc => doc.isPrimary).length > 1) throw new Error('The tracker has more than one Main profile.')
  return documents.map(doc => ({
    profileId: doc.$id,
    label: doc.name,
    isPrimary: doc.isPrimary,
    isDefault: doc.isDefault === true,
  }))
}

function assertRunScope(document, ownerId, profileId) {
  if (document.userId !== ownerId || (document.profileId ?? null) !== profileId) {
    throw new Error('Tracker run ownership or profile did not match the explicit upload destination.')
  }
}

async function getRunIfPresent(databases, collection, runId) {
  try {
    return await databases.getDocument(RUNS_DATABASE_ID, collection, runId)
  } catch (error) {
    if (error?.code !== 404 || (error?.type && error.type !== 'document_not_found')) throw error
    return null
  }
}

async function inspectRunPair(databases, runId, ownerId, profileId) {
  const [main, extended] = await Promise.all([
    getRunIfPresent(databases, TRACKER_RUN_COLLECTION_IDS.main, runId),
    getRunIfPresent(databases, TRACKER_RUN_COLLECTION_IDS.extended, runId),
  ])
  if (main) assertRunScope(main, ownerId, profileId)
  if (extended) assertRunScope(extended, ownerId, profileId)
  return { main, extended }
}

function scopedPairWriter(databases, ownerId, profileId) {
  const assertPayload = (database, collection, data) => {
    if (database !== RUNS_DATABASE_ID
      || ![TRACKER_RUN_COLLECTION_IDS.main, TRACKER_RUN_COLLECTION_IDS.extended].includes(collection)
      || !Object.hasOwn(data, 'profileId')) {
      throw new Error('The cloud write does not explicitly carry the target profile.')
    }
    assertRunScope(data, ownerId, profileId)
  }
  return {
    getDocument: (...args) => databases.getDocument(...args),
    async updateDocument(database, collection, runId, data, permissions) {
      assertPayload(database, collection, data)
      return databases.updateDocument(database, collection, runId, data, permissions)
    },
    async createDocument(database, collection, runId, data, permissions) {
      assertPayload(database, collection, data)
      return databases.createDocument(database, collection, runId, data, permissions)
    },
  }
}

function deterministicRunId(userId, profileId, dedupKey) {
  return 'bridge_' + createHash('sha256').update(JSON.stringify([userId, profileId, dedupKey])).digest('hex').slice(0, 29)
}

/**
 * Parse the save and upload any runs the account does not already have.
 * @returns {Promise<{uploaded:number, skipped:number, total:number}>}
 */
export async function uploadRoutedRuns(bytes, options = {}) {
  const link = options.link
  if (!link) throw new Error('No tracker account is linked. Link this computer from the import page.')
  if (!link.userId) throw new Error('Linked account is missing a user id; re-link from the import page.')
  const selected = options.profile
  if (!selected?.profileId || typeof selected.isPrimary !== 'boolean') {
    throw new Error('An explicitly selected tracker profile is required.')
  }
  const databases = await (options.getDatabases ?? getScopedDatabases)(link)
  const target = await databases.getDocument(PROFILE_DATABASE, PROFILE_COLLECTION, selected.profileId)
  if (target?.$id !== selected.profileId || target.userId !== link.userId || target.isPrimary !== selected.isPrimary) {
    throw new Error('The explicit tracker profile is unavailable or has changed.')
  }
  const profileId = target.isPrimary ? null : target.$id

  const log = options.log ?? (() => {})
  const settings = options.filters ?? {}
  const entries = extractBattleRunsFromSave(bytes)
  const { kept, filtered: ruleFiltered, coinsNoBaseline } = filterBattleRuns(entries, settings)
  const filtered = { ...ruleFiltered, tournamentNotBest: 0 }
  if (entries.length === 0) return { uploaded: 0, skipped: 0, replaced: 0, total: 0, filtered, coinsNoBaseline }

  const storedDocs = await listAll(databases, RUNS_DATABASE_ID, TRACKER_RUN_COLLECTION_IDS.main, [
    Query.equal('userId', link.userId),
    profileId === null ? Query.isNull('profileId') : Query.equal('profileId', profileId),
  ])
  const existing = new Map()
  for (const doc of storedDocs) {
    assertRunScope(doc, link.userId, profileId)
    for (const dedupKey of buildBattleRunDedupKeysFromStoredRun(doc)) {
      existing.set(dedupKey, [...(existing.get(dedupKey) ?? []), doc])
    }
  }
  const pairWriter = scopedPairWriter(databases, link.userId, profileId)

  const username = link.username || 'Unknown'
  // Same helper the website uses, so bridge-written documents carry identical
  // permissions rather than a hand-rolled approximation.
  const permissions = buildTrackerRunDocumentPermissions({
    userIds: [link.userId],
    permissionFactory: Permission,
    roleFactory: Role,
  })

  let uploaded = 0
  let skipped = 0
  let replaced = 0

  const candidates = []
  const seen = new Set()
  const repairing = new Set()
  for (const entry of kept) {
    const dedupKey = buildBattleRunDedupKeyFromBattleEntry(entry)
    if (!dedupKey || seen.has(dedupKey)) {
      skipped += 1
      continue
    }
    seen.add(dedupKey)
    const runId = deterministicRunId(link.userId, profileId, dedupKey)
    const duplicates = existing.get(dedupKey) ?? []
    if (duplicates.some(doc => doc.$id !== runId || doc.deletedAt)) {
      skipped += 1
      continue
    }
    const pair = await inspectRunPair(databases, runId, link.userId, profileId)
    const run = buildStitchedTrackerRunFromBattleHistorySaveEntry(entry, { notePrefix: '' })
    if (pair.main?.deletedAt) {
      skipped += 1
      continue
    }
    if (pair.main) {
      const needsExtended = buildTrackerRunExtendedDocumentPayload({ run, runId, userId: link.userId }) != null
      if (pair.extended || !needsExtended) {
        skipped += 1
        // Revisit replacement after a completed write followed by a failed cleanup.
        if (settings.tournamentKeepBest && String(run.type).toLowerCase() === 'tournament') {
          candidates.push({ runId, run, alreadyWritten: true })
        }
        continue
      }
      repairing.add(runId)
    }
    candidates.push({ runId, run })
  }

  let toUpload = candidates
  let toReplace = []
  if (settings.tournamentKeepBest) {
    const plan = planTournamentKeepBest(candidates, storedDocs.filter(doc => !repairing.has(doc.$id)))
    toUpload = plan.upload
    toReplace = plan.replace
    filtered.tournamentNotBest = plan.notBest.length
  }

  for (const { run, runId, alreadyWritten } of toUpload) {
    if (alreadyWritten) continue
    await writeTrackerRunCloudDocumentPair({
      databases: pairWriter,
      databaseId: RUNS_DATABASE_ID,
      runId,
      profileId,
      userId: link.userId,
      username,
      run: { ...run, userId: link.userId, username },
      permissions,
    })

    uploaded += 1
  }

  // Only after the better run is safely written, so a failure never leaves a
  // tournament with no run at all.
  for (const doc of toReplace) {
    const pair = await inspectRunPair(databases, doc.$id, link.userId, profileId)
    if (!pair.main || pair.main.deletedAt) continue
    await softDeleteTrackerRunCloudDocuments({
      databases,
      databaseId: RUNS_DATABASE_ID,
      mainCollectionId: TRACKER_RUN_COLLECTION_IDS.main,
      extendedCollectionId: TRACKER_RUN_COLLECTION_IDS.extended,
      runId: doc.$id,
    })
    replaced += 1
  }

  const filteredCount = sumCounts(filtered)
  log(`Uploaded ${uploaded} new run(s); ${skipped} already present; ${filteredCount} skipped by your rules; ${replaced} replaced by a better tournament run.`)
  return { uploaded, skipped, replaced, total: entries.length, filtered, coinsNoBaseline }
}
