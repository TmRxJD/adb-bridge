import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const platformTools = path.dirname(require.resolve('@tmrxjd/platform/tools'))
const modules = {
  'battle-report-import-display': ['buildStitchedTrackerRunFromBattleHistorySaveEntry'],
  'tool-state/save-import/battle-report-plan': ['buildBattleRunDedupKeysFromStoredRun', 'buildBattleRunDedupKeyFromStoredRun'],
  'tool-state/save-import/payloads/bots': ['buildBotsImportPayload'],
  'tool-state/save-import/payloads/cards': ['buildCardsImportPayload'],
  'tool-state/save-import/payloads/guardians': ['buildGuardiansImportPayload'],
  'tool-state/save-import/payloads/labs': ['buildLabsImportPayload'],
  'tool-state/save-import/payloads/lifetime': ['buildLifetimeImportPayload'],
  'tool-state/save-import/payloads/modules': ['buildModulesImportPayload'],
  'tool-state/save-import/payloads/relics': ['buildRelicsImportPayloadFromSaveRoot'],
  'tool-state/save-import/payloads/ultimate-weapons': ['buildUltimateWeaponsImportPayload'],
  'tool-state/save-import/payloads/vault': ['buildVaultImportPayload'],
  'tracker-run-cloud-pair': ['writeTrackerRunCloudDocumentPair'],
  'tracker-run-cloud-write': [
    'buildTrackerRunDocumentPermissions', 'buildTrackerRunExtendedDocumentPayload',
    'softDeleteTrackerRunCloudDocuments', 'TRACKER_RUN_COLLECTION_IDS',
  ],
  'uw-settings': ['applyUwProgressLevelsToTrackerProgress'],
}
const contents = Object.entries(modules).map(([module, exports]) =>
  `export { ${exports.join(', ')} } from ${JSON.stringify(path.join(platformTools, module + '.js'))}`,
).join('\n')

await build({
  absWorkingDir: root,
  bundle: true,
  banner: { js: '/* Tracker platform helpers from @tmrxjd/platform@0.2.4. GPL-3.0-or-later. */' },
  external: ['@tmrxjd/tracker-languages', 'thetowersdk', 'zod'],
  format: 'cjs',
  logLevel: 'warning',
  outfile: 'dist/tower-platform.cjs',
  platform: 'node',
  stdin: { contents, resolveDir: root, sourcefile: 'tower-platform.mjs' },
  target: 'node20',
})
