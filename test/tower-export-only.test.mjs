import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadAllGameProfiles } from '../src/games/registry.mjs'
import { buildEmulatorPullPaths, buildUsbPullPaths } from '../src/save/device-paths.mjs'
import { buildNativeHostSaveCandidates } from '../src/save/native-save-discovery.mjs'
import { pullTowerExport, probeRemoteSaveStamp, TOWER_EXPORT_HELP, discoverTowerAndroidUsers } from '../src/save/pull-save.mjs'
import { bytesLookLikeTowerExport } from '../src/save/save-bytes.mjs'

const tower = loadAllGameProfiles().profiles.get('thetower')
const legacy = { ...tower, saveFilename: 'playerInfo.dat', alternateSaveFilenames: ['PlayerInfo.dat'], extraDevicePaths: ['/data/data/private/playerInfo.dat'] }

test('Tower paths cannot restore private saves through old user-profile settings', () => {
  for (const build of [buildEmulatorPullPaths, buildUsbPullPaths]) {
    const paths = build(legacy)
    assert.ok(paths.includes('/storage/emulated/0/Android/data/com.TechTreeGames.TheTower/files/tool_export.json'))
    assert.ok(paths.includes('/sdcard/Download/tool_export.json'))
    assert.ok(paths.every(p => p.endsWith('/tool_export.json')))
    assert.ok(paths.every(p => !p.startsWith('/data/') && !p.includes('playerInfo')))
    assert.equal(new Set(paths).size, paths.length)
  }
  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.ok(buildNativeHostSaveCandidates(legacy, platform).every(p => p.absolutePath.endsWith('tool_export.json')))
  }
})

test('Tower pull rejects renamed encrypted/raw bytes and continues only through export paths', async () => {
  const calls = []
  const expected = Buffer.from(JSON.stringify({ PlayerName: 'fixture', ResearchLevel: [4, 2, 0] }))
  const result = await pullTowerExport('fixture', legacy, async (serial, remotePath) => {
    calls.push({ serial, remotePath })
    return { remotePath, bytes: calls.length === 1 ? Buffer.from('TDS1' + 'x'.repeat(100)) : expected }
  })
  assert.equal(calls.length, 2)
  assert.ok(calls.every(c => c.serial === 'fixture' && c.remotePath.endsWith('/tool_export.json')))
  assert.deepEqual(result.bytes, expected)
  assert.equal(await pullTowerExport('fixture', legacy, async () => ({ bytes: Buffer.from('old raw save') })), null)
})

test('export bytes must be an unencrypted JSON object', () => {
  for (const invalid of ['', 'TDS1encrypted', '[]', 'null', '"text"', '{bad json}']) {
    assert.equal(bytesLookLikeTowerExport(Buffer.from(invalid)), false)
  }
  assert.equal(bytesLookLikeTowerExport(Buffer.from('\uFEFF{"PlayerName":"fixture"}')), true)
})

test('old watcher stamps cannot issue privileged probes for The Tower', async () => {
  for (const path of ['run-as:com.TechTreeGames.TheTower/files/playerInfo.dat', 'su:/data/data/private/playerInfo.dat', '/sdcard/playerInfo.dat']) {
    assert.equal(await probeRemoteSaveStamp('fixture', path, tower), null)
  }
})

test('missing exports direct users to the official game menu and state the encryption rule', () => {
  for (const text of ['Player ID five times', 'first export', 'Settings', 'Toggles', 'External Tools Export', 'Manual Export', 'Auto Export for External Tools', 'tool_export.json', 'Terms of Service']) assert.ok(TOWER_EXPORT_HELP.includes(text))
})


test('a same-size export update is automatically pulled again on the next scan', async () => {
  const { createSaveWatcher } = await import('../src/save/save-watcher.mjs')
  const exports = [Buffer.from('{"PlayerName":"one"}'), Buffer.from('{"PlayerName":"two"}')]
  assert.equal(exports[0].length, exports[1].length)
  let revision = 0
  let pulls = 0
  const uploaded = []
  const remotePath = buildEmulatorPullPaths(tower)[0]
  const watcher = createSaveWatcher({
    profile: tower, log: () => {},
    probeRemoteSaveStamp: async (_serial, path) => {
      assert.equal(path, remotePath)
      return `mtime-${revision}:${exports[revision].length}`
    },
    uploader: {
      isLinked: () => true, isAutoUploadEnabled: () => true,
      acquireSaveBytes: async () => {
        pulls++
        return { bytes: exports[revision], remotePath, deviceSerial: 'fixture' }
      },
      upload: async bytes => { uploaded.push(bytes.toString()); return { messages: [] } },
    },
  })
  await watcher.scanNow()
  await watcher.scanNow()
  assert.equal(pulls, 1, 'an unchanged export needs no transfer')
  revision = 1
  await watcher.scanNow()
  assert.equal(pulls, 2, 'changed mtime triggers a second pull despite equal size')
  assert.deepEqual(uploaded, exports.map(b => b.toString()))
  watcher.stop()
})

test('scheduled native polling detects updates and atomic replacements', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { createSaveWatcher } = await import('../src/save/save-watcher.mjs')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tower-export-watch-'))
  const file = path.join(directory, 'tool_export.json')
  await fs.writeFile(file, '{"PlayerName":"one"}')
  const uploads = []
  let resolveUpload
  const nextUpload = () => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('export update was not detected')), 3000)
    resolveUpload = () => { clearTimeout(timeout); resolve() }
  })
  const watcher = createSaveWatcher({
    profile: tower, debounceMs: 10, scanIntervalMs: 20, log: () => {},
    discoverNativeHostSave: async () => ({ absolutePath: file }),
    uploader: {
      isLinked: () => true, isAutoUploadEnabled: () => true,
      upload: async bytes => { uploads.push(bytes.toString()); resolveUpload(); return { messages: [] } },
    },
  })
  try {
    assert.equal(await watcher.start(), true)
    const first = nextUpload()
    await fs.writeFile(file, '{"PlayerName":"two"}')
    await first
    const second = nextUpload()
    await fs.writeFile(path.join(directory, 'replacement.json'), '{"PlayerName":"new"}')
    await fs.rename(path.join(directory, 'replacement.json'), file)
    await second
    assert.deepEqual(uploads, ['{"PlayerName":"two"}', '{"PlayerName":"new"}'])
    assert.equal(watcher.watchedPath, file)
  } finally {
    watcher.stop()
    await fs.rm(directory, { recursive: true, force: true })
  }
})


test('cloud Android user discovery uses only public shell metadata and keeps default aliases', async () => {
  const calls = []
  const users = await discoverTowerAndroidUsers('cloud-device', async (serial, args) => {
    assert.equal(serial, 'cloud-device')
    calls.push(args)
    return args[1] === 'am' ? '10' : 'Users:\n UserInfo{0:Owner:13} running\n UserInfo{10:Cloud:30} running\n UserInfo{999:Clone:30}'
  })
  assert.deepEqual(users, [10, 0, 999])
  assert.deepEqual(calls, [['shell', 'am', 'get-current-user'], ['shell', 'pm', 'list', 'users']])
  const paths = []
  const expected = '/storage/emulated/999/Android/data/com.TechTreeGames.TheTower/files/tool_export.json'
  const found = await pullTowerExport('cloud-device', legacy, async (_serial, remotePath) => {
    paths.push(remotePath)
    return remotePath === expected ? { remotePath, bytes: Buffer.from('{"PlayerName":"cloud"}') } : null
  }, users)
  assert.equal(found.remotePath, expected)
  assert.ok(paths.some(p => p.startsWith('/storage/emulated/10/')))
  assert.ok(paths.every(p => p.endsWith('/tool_export.json') && !p.includes('playerInfo')))
  assert.deepEqual(await discoverTowerAndroidUsers('cloud-device', async () => { throw new Error('not supported') }), [0])
})
