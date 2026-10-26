import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { createExportUpdateWatcher } from '../src/save/export-update-watcher.mjs'
import { startGameBridge } from '../src/game-bridge.mjs'
import { loadAllGameProfiles } from '../src/games/registry.mjs'
const profile = loadAllGameProfiles().profiles.get('thetower')
const remotePath = '/sdcard/Android/data/com.TechTreeGames.TheTower/files/tool_export.json'

test('same-size native rewrites notify by content hash even with unchanged timestamps', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tower-export-notify-'))
  const localPath = path.join(directory, 'tool_export.json')
  const messages = []
  const watcher = createExportUpdateWatcher({ profile, hasClients: () => true, onUpdate: m => messages.push(m) })
  try {
    await fs.writeFile(localPath, '{"PlayerName":"one"}')
    const stat = await fs.stat(localPath)
    await watcher.track({ localPath, deviceSerial: 'native-host', remotePath: `native:fixture:${localPath}` })
    await watcher.scanNow()
    assert.equal(messages.length, 0)
    await fs.writeFile(localPath, '{"PlayerName":"two"}')
    await fs.utimes(localPath, stat.atime, stat.mtime)
    await watcher.scanNow()
    await watcher.scanNow()
    assert.equal(messages.length, 1)
    assert.equal(messages[0].type, 'EXPORT_UPDATED')
  } finally { watcher.stop(); await fs.rm(directory, { recursive: true, force: true }) }
})

test('connected site receives export update and pulls fresh bytes without a linked uploader', async () => {
  let revision = 0
  let pulls = 0
  const server = startGameBridge(profile, {
    port: 0, watchSave: false, exportWatchIntervalMs: 10,
    exportProbeStamp: async (_serial, file) => { assert.equal(file, remotePath); return `mtime-${revision}:20` },
    pullSave: async () => {
      pulls++
      return { remotePath, deviceSerial: 'fixture', base64: Buffer.from(`{"PlayerName":"${revision === 0 ? 'one' : 'two'}"}`).toString('base64'), byteLength: 20 }
    },
  })
  assert.equal(await server.ready, true)
  const ws = new WebSocket(`ws://127.0.0.1:${server.server.address().port}`, { origin: profile.allowedOrigins[0] })
  const queue = []
  const pending = []
  ws.on('message', bytes => {
    const value = JSON.parse(String(bytes))
    if (pending.length) pending.shift()(value)
    else queue.push(value)
  })
  async function next(type) {
    const value = queue.shift() ?? await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`No ${type} message`)), 2000)
      pending.push(v => { clearTimeout(timeout); resolve(v) })
    })
    assert.equal(value.type, type)
    return value
  }
  try {
    assert.equal((await next('HELLO')).exportWatch, true)
    ws.send(JSON.stringify({ type: 'PULL_SAVE' }))
    const initial = await next('SUCCESS')
    revision = 1
    const update = await next('EXPORT_UPDATED')
    assert.equal(update.gameId, 'thetower')
    assert.equal(update.remotePath, remotePath)
    ws.send(JSON.stringify({ type: 'PULL_SAVE' }))
    const refreshed = await next('SUCCESS')
    assert.notEqual(initial.data, refreshed.data)
    assert.equal(pulls, 2)
  } finally { ws.terminate(); await server.close() }
})


test('cloud-user export stamps remain watched across disconnect and reconnect', async () => {
  let connected = true
  let stamp = 'mtime-1:200'
  let probes = 0
  const messages = []
  const cloudPath = '/storage/emulated/10/Android/data/com.TechTreeGames.TheTower/files/tool_export.json'
  const watcher = createExportUpdateWatcher({
    profile, hasClients: () => connected, onUpdate: m => messages.push(m),
    probeStamp: async (_serial, remote) => { probes++; assert.equal(remote, cloudPath); return stamp },
  })
  try {
    await watcher.track({ deviceSerial: 'cloud-device', remotePath: cloudPath })
    connected = false
    stamp = 'mtime-2:200'
    await watcher.scanNow()
    assert.equal(probes, 1, 'disconnected clients do not cause background ADB reads')
    connected = true
    await watcher.scanNow()
    await watcher.scanNow()
    assert.equal(messages.length, 1)
    assert.equal(messages[0].remotePath, cloudPath)
  } finally { watcher.stop() }
})
