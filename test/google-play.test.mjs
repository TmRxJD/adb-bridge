import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { once } from 'node:events'
import { googlePlayAdbCandidates } from '../src/adb/adb-resolve.mjs'
import { findGameProfile, startGameBridge } from '../src/index.mjs'
import { isEmulatorAdbSerial, orderSerialsPreferPhysical } from '../src/save/pull-save.mjs'

test('Google Play uses the Developer Emulator directory, including non-default Program Files roots', () => {
  const paths = googlePlayAdbCandidates({ ProgramW6432: 'D:\\Program Files' }, ['E:\\Games\\Developer Emulator', 'relative'])
  assert.deepEqual(paths, [
    'D:\\Program Files\\Google\\Play Games Developer Emulator\\current\\emulator\\adb.exe',
    'C:\\Program Files\\Google\\Play Games Developer Emulator\\current\\emulator\\adb.exe',
    'E:\\Games\\Developer Emulator\\current\\emulator\\adb.exe',
  ])
})

test('localhost is an emulator, never a USB phone', () => {
  const serials = ['localhost:6520', 'emulator-5554', '127.0.0.1:5555', 'phone']
  assert.deepEqual(serials.filter(isEmulatorAdbSerial), serials.slice(0, 3))
  assert.equal(orderSerialsPreferPhysical(serials, [])[0], 'phone')
})

test('Google Play request selects only the dedicated Tower pull and ordinary USB is unchanged', async t => {
  const requests = []
  const server = startGameBridge(findGameProfile('thetower'), {
    port: 0, watchSave: false,
    pullSave: async (_profile, options) => {
      requests.push(options)
      throw new Error('fixture')
    },
  })
  t.after(() => server.close())
  assert.equal(await server.ready, true)
  const socket = new WebSocket('ws://127.0.0.1:' + server.server.address().port, {
    origin: 'https://dev.the-tower-run-tracker.com',
  })
  const hello = once(socket, 'message')
  await hello
  for (const message of [{ type: 'PULL_GOOGLE_PLAY_EXPORT' }, { type: 'PULL_SAVE', preferPhysicalDevice: true }]) {
    socket.send(JSON.stringify(message))
    const [data] = await once(socket, 'message')
    assert.equal(JSON.parse(String(data)).type, 'ERROR')
  }
  assert.equal(requests.length, 2)
  assert.equal(requests[0].googlePlay, true)
  assert.equal(requests[1].googlePlay, undefined)
  assert.equal(requests[1].preferPhysicalDevice, true)
})
