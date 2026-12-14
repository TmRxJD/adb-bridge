import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { verifyRoutedCloudWrites } from './verify-routed-cloud-writes.mjs'

const { values } = parseArgs({ options: {
  'installed-root': { type: 'string' },
  'test-home': { type: 'string' },
} })
const root = values['installed-root']
  ? path.dirname(createRequire(path.resolve(values['installed-root'], 'package.json')).resolve('adb-bridge/package.json'))
  : fileURLToPath(new URL('..', import.meta.url))
const fromBridge = file => import(pathToFileURL(path.join(root, file)).href)
const sourceRequire = createRequire(path.join(root, 'plugins/uploader-thetower/run-upload.mjs'))
const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
assert.equal(sourceRequire('thetowersdk/package.json').version, manifest.dependencies.thetowersdk)

const { extractBattleRunsFromSave } = await fromBridge('plugins/uploader-thetower/run-upload.mjs')
const bytes = Buffer.from(JSON.stringify({
  VersionNumber: 2910, ResearchLevel: [7, 12], UpgradeWorkshopLevel: [42, 18],
  BattleHistory: [{ Tier: 8, Wave: 1234, CoinsEarned: 1e10, BattleDate: '2026-10-13T12:00:00Z' }],
}))
const runs = extractBattleRunsFromSave(bytes)
assert.equal(runs.length, 1)
assert.equal(runs[0].tier, 8)
assert.equal(runs[0].wave, 1234)
assert.equal(runs[0].coinsEarned, 1e10)

const routed = await fromBridge('plugins/uploader-thetower/routed-run-upload.mjs')
const { TRACKER_RUN_COLLECTION_IDS } = await fromBridge('dist/tower-platform.cjs')
await verifyRoutedCloudWrites(routed, TRACKER_RUN_COLLECTION_IDS)
assert.equal(typeof (await fromBridge('plugins/uploader-thetower/domain-upload.mjs')).uploadDomainsFromSaveBytes, 'function')
console.log(`Official JSON, domain uploader and scoped battle writes verified through SDK ${manifest.dependencies.thetowersdk}.`)

if (values['test-home']) {
  process.env.ADB_BRIDGE_HOME = path.resolve(values['test-home'])
  await fs.mkdir(process.env.ADB_BRIDGE_HOME)
  const configFile = path.join(process.env.ADB_BRIDGE_HOME, 'uploaders/thetower/config.json')
  await fs.mkdir(path.dirname(configFile), { recursive: true })
  await fs.writeFile(configFile, JSON.stringify({ autoUpload: false, filters: { fullExportBackup: true } }))
  const { findGameProfile, loadUploaderForProfile, startBridge } = await fromBridge('src/index.mjs')
  const profile = findGameProfile('thetower')
  const { uploader, error } = await loadUploaderForProfile(profile, () => {}, { install: true })
  assert.equal(error, null)
  assert.equal(uploader.getSettings().fullExportBackup, true)
  assert.equal(uploader.isAutoUploadEnabled(), false)
  const bridge = await startBridge({
    gameIds: ['thetower', 'cifi'], port: 0, log: () => {}, watchSave: false, routedBattleUploads: true,
  })
  try {
    assert.deepEqual(bridge.failed, [])
    assert.equal(bridge.bridges.length, 2)
    const ports = bridge.bridges.map(game => game.server.address().port)
    assert.notEqual(ports[0], ports[1])
    const { WebSocket } = sourceRequire('ws')
    const socket = new WebSocket(`ws://127.0.0.1:${ports[0]}`)
    try {
      const pong = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Packed bridge PONG timeout')), 5000)
        socket.once('error', error => { clearTimeout(timeout); reject(error) })
        socket.once('open', () => socket.send(JSON.stringify({ type: 'PING' })))
        socket.on('message', message => {
          const data = JSON.parse(String(message))
          if (data.type === 'PONG') {
            clearTimeout(timeout)
            resolve(data)
          }
        })
      })
      assert.equal(pong.settings.fullExportBackup, false)
      assert.equal(pong.autoUpload, false)
      assert.equal((await uploader.setSettings({ fullExportBackup: false })).fullExportBackup, false)
      assert.equal(JSON.parse(await fs.readFile(configFile, 'utf8')).filters.fullExportBackup, true)
      const result = await uploader.upload(bytes)
      assert.match(result.messages[0], /mapped Android account/)
    } finally {
      socket.close()
    }
  } finally {
    await bridge.close()
  }
  console.log('Tower and CIFI packed startup verified. Routing preserved the saved backup opt-in and blocked its use.')
}
