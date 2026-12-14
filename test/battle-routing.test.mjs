import assert from 'node:assert/strict'
import test from 'node:test'
import { createBattleRouting } from '../plugins/uploader-thetower/battle-routing.mjs'
import { discoverTowerRoutingSources } from '../src/save/pull-save.mjs'
import { findGameProfile, startGameBridge } from '../src/index.mjs'
import WebSocket from 'ws'

const main = { profileId: 'main', label: 'Main', isPrimary: true, isDefault: true }
const alt = { profileId: 'alt', label: 'Alt', isPrimary: false, isDefault: false }
const owner = { userId: 'owner', endpoint: 'https://example.invalid', projectId: 'test' }

function device(serial, game, androidId, bootId = serial) {
  return {
    user: '0', deviceSerial: serial, androidId, bootId, label: serial,
    bytes: Buffer.from(JSON.stringify({ PlayerID: game, UserName: serial })),
  }
}

function setup(upload) {
  const state = {
    owner, config: {}, profiles: [main, alt], devices: [
      device('5001', '1234a67890123456', 'a'),
      device('5002', '9876243210987654', 'b'),
    ],
  }
  const calls = []
  const routing = createBattleRouting({
    discover: async () => state.devices,
    getLink: () => state.owner,
    readConfig: () => state.config,
    writeConfig: patch => Object.assign(state.config, patch),
    getProfiles: async () => state.profiles,
    upload: async (bytes, options) => {
      const call = [JSON.parse(bytes).PlayerID, options.profile.profileId]
      calls.push(call)
      if (upload) await upload(...call)
      return { uploaded: 1, skipped: 0, total: 1 }
    },
  })
  return { state, calls, routing }
}

const expected = snapshot => ({ accountUserId: snapshot.accountUserId, revision: snapshot.revision })
const mapping = (snapshot, index, profileId) => ({ sourceId: snapshot.sources[index].sourceId, profileId, enabled: true })

test('only mapped emulator accounts run in parallel and failure is isolated', async () => {
  let enteredAlt
  const altStarted = new Promise(resolve => { enteredAlt = resolve })
  const { routing, calls } = setup(async (_game, target) => {
    if (target === 'main') {
      await altStarted
      throw new Error('offline')
    }
    enteredAlt()
  })
  const initial = await routing.snapshot()
  assert.equal(await routing.run({ automatic: true }), null)
  await assert.rejects(routing.run(expected(initial)), /Enable a battle report mapping/)
  const mapped = await routing.setMappings([mapping(initial, 0, 'main'), mapping(initial, 1, 'alt')], expected(initial))
  await assert.rejects(routing.setAutoUpload(true, expected(initial)), /Refresh/)
  await routing.setAutoUpload(true, expected(mapped))
  const result = await routing.run({ automatic: true })
  assert.equal(result.uploaded, 1)
  assert.deepEqual(calls, [['1234a67890123456', 'main'], ['9876243210987654', 'alt']])
  assert.ok((await routing.snapshot()).errors.some(error => error.message === 'offline'))
})

test('ADB aliases and port changes preserve the binding, distinct instances with the same game fail closed', async () => {
  const { state, routing, calls } = setup()
  state.devices = [state.devices[0], { ...state.devices[0], deviceSerial: '5004' }]
  const initial = await routing.snapshot()
  assert.equal(initial.sources.length, 1)
  const mapped = await routing.setMappings([mapping(initial, 0, 'alt')], expected(initial))
  const sourceId = mapped.sources[0].sourceId
  state.devices = [{ ...state.devices[0], deviceSerial: '5007', bootId: 'restart' }]
  assert.equal((await routing.snapshot()).sources[0].sourceId, sourceId)
  await routing.run({ ...expected(mapped), sourceId })
  assert.deepEqual(calls, [['1234a67890123456', 'alt']])
  state.devices.push({ ...state.devices[0], deviceSerial: '5008', bootId: 'cloned' })
  await assert.rejects(routing.run(expected(mapped)), /unavailable/)
  assert.equal(calls.length, 1)
})

test('offline mappings persist, device account switches and deleted profiles never route to Main', async () => {
  const { state, routing, calls } = setup()
  const initial = await routing.snapshot()
  const mapped = await routing.setMappings([mapping(initial, 0, 'alt')], expected(initial))
  state.devices = [device('5001', 'aaaaaaaaaaaaaaaa', 'a'), state.devices[1]]
  const swapped = await routing.snapshot()
  assert.equal(swapped.sources.find(row => row.sourceId === mapped.mappings[0].sourceId).connected, false)
  await assert.rejects(routing.run(expected(mapped)), /unavailable/)
  state.devices = [device('5001', '1234a67890123456', 'a')]
  state.profiles = [main]
  await assert.rejects(routing.run(expected(mapped)), /profile is unavailable/)
  await assert.rejects(routing.setMappings([mapping(initial, 0, 'alt')], expected(mapped)), /profile is unavailable/)
  assert.deepEqual(calls, [])
  state.owner = { ...owner, userId: 'someone-else' }
  assert.deepEqual((await routing.snapshot()).mappings, [])
  await assert.rejects(routing.run(expected(mapped)), /Refresh the linked/)
})

test('device discovery binds the official app path to the active user only and rejects transport reuse', async () => {
  const probed = []
  let reads = 0
  const [source] = await discoverTowerRoutingSources(findGameProfile('thetower'), {
    resolveTargets: async () => ['foo'],
    resolveLabel: async () => 'emu',
    runAdb: async (_serial, args) => {
      if (args[1] === 'am') return '11'
      if (args[1] === 'settings') return '0123456789abcdef'
      reads += 1
      return reads === 1 ? 'd0a00d0e-0a0e-4ef2-a600-000000000002' : 'e0a00d0e-0a0e-4ef2-a600-000000000002'
    },
    tryPullPath: async (_serial, file) => {
      probed.push(file)
      return { bytes: Buffer.from('{"PlayerID":"1234567890123456"}') }
    },
  })
  assert.equal(probed.length, 1)
  assert.match(probed[0], /^\/storage\/emulated\/11\/Android\/data\//)
  assert.match(source.error, /identity changed/)
})

test('the WebSocket exposes routing, rejects stale writes, and Upload Now uses only that routing', async t => {
  const { routing, calls } = setup()
  const bridge = startGameBridge(findGameProfile('thetower'), {
    port: 0, watchSave: false, routedBattleUploads: true, uploader: {
      createBattleRouting: () => routing,
      isLinked: () => true,
      isAutoUploadEnabled: () => false,
      getSettings: () => ({}),
      settingsSchema: [],
      async setSettings() {},
      async acquireSaveBytes() { assert.fail('legacy fallback must never run') },
    },
  })
  assert.equal(await bridge.ready, true)
  t.after(() => bridge.close())
  const socket = new WebSocket('ws://127.0.0.1:' + bridge.server.address().port)
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  async function send(request) {
    return new Promise(resolve => {
      socket.once('message', data => resolve(JSON.parse(data)))
      socket.send(JSON.stringify(request))
    })
  }
  const first = await send({ type: 'GET_GAME_SETTINGS' })
  assert.equal(first.type, 'GAME_SETTINGS')
  assert.equal(first.routing.version, 1)
  const req = {
    type: 'SET_GAME_SETTINGS', accountUserId: 'owner', routingRevision: first.routing.revision,
    values: { battleMappings: [mapping(first.routing, 0, 'alt')] },
  }
  const mapped = await send(req)
  assert.equal(mapped.type, 'GAME_SETTINGS')
  assert.equal((await send(req)).code, 'routing-invalid')
  const result = await send({ type: 'UPLOAD_NOW', accountUserId: 'owner', routingRevision: mapped.routing.revision })
  assert.equal(result.type, 'UPLOAD_RESULT')
  assert.deepEqual(calls, [['1234a67890123456', 'alt']])
})
