import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { extractBattleRunsFromSave } from '../plugins/uploader-thetower/run-upload.mjs'
import { filterBattleRuns } from '../plugins/uploader-thetower/run-filters.mjs'
import { normalizeSettings } from '../plugins/uploader-thetower/config.mjs'

const require = createRequire(new URL('../plugins/uploader-thetower/package.json', import.meta.url))
const { buildStitchedTrackerRunFromBattleHistorySaveEntry } = require('@tmrxjd/platform/tools')

test('official export flags survive decoding and apply the 1000-wave exception by run type', () => {
  const raw = [
    [23, 0, false], [22, 1, false], [22, 320, false], [23, 999, false],
    [22, 1000, false], [22, 5000, false],
    [23, 20, true], [22, 320, true], [23, 999, true],
  ].map(([Tier, Wave, IsTournament], i) => ({
    Tier, Wave, IsTournament, BattleDate: `2026-01-01T${String(i).padStart(2, '0')}:00:00.000Z`,
    RealTime: 3600, CoinsEarned: 1000,
  }))
  const bytes = Buffer.from(JSON.stringify({
    ExportVersion: 1, VersionNumber: 1320, DataVersion: 37,
    ExportedAt: '2026-01-02T00:00:00.000Z', BattleHistory: raw,
  }))
  const entries = extractBattleRunsFromSave(bytes)
  assert.equal(entries.length, 9)
  const settings = normalizeSettings({ farmingMinWaveOn: true, farmingMinWave: 1000 })
  const result = filterBattleRuns(entries, settings)
  assert.equal(result.filtered.farmingWave, 4)
  assert.equal(result.filtered.tournamentWave, 0)
  const reports = result.kept.map(e => buildStitchedTrackerRunFromBattleHistorySaveEntry(e))
  assert.deepEqual(reports.map(r => [r.type, Number(r.wave)]), [
    ['Farming', 1000], ['Farming', 5000], ['Tournament', 20], ['Tournament', 320], ['Tournament', 999],
  ])
})
