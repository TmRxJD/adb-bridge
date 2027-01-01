import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
const publisher = workflow.split('\n  npm-publish:\n')[1]?.split('\n  windows:\n')[0]

test('release identity and lock target the maintained bridge package', () => {
  assert.equal(manifest.name, 'adb-bridge')
  assert.equal(manifest.repository.url, 'git+https://github.com/TmRxJD/adb-bridge.git')
  assert.equal(lock.version, manifest.version)
  assert.equal(lock.packages[''].version, manifest.version)
})

test('npm publication is deliberate, main-only and token-free', () => {
  assert.ok(publisher)
  assert.match(workflow, /publish_npm:[\s\S]*?default: false/)
  assert.match(publisher, /if: github\.event_name == 'workflow_dispatch' && inputs\.publish_npm == true/)
  assert.match(publisher, /environment: npm-publish/)
  assert.match(publisher, /id-token: write/)
  assert.match(publisher, /GITHUB_REF" == refs\/heads\/main/)
  assert.match(publisher, /NODE_AUTH_TOKEN/)
  assert.match(publisher, /NPM_TOKEN/)
  assert.match(publisher, /npm@11\.15\.0/)
  assert.doesNotMatch(publisher, /secrets\./)
  assert.equal((workflow.match(/id-token: write/g) || []).length, 1)
})

test('publisher promotes the verified archive and verifies fresh registry bytes', () => {
  assert.match(publisher, /needs: npm/)
  assert.match(publisher, /name: verified-bridge-package/)
  assert.match(publisher, /EXPECTED: \$\{\{ needs\.npm\.outputs\.integrity \}\}/)
  assert.match(publisher, /npm publish "\$artifact" --ignore-scripts --access public/)
  assert.match(publisher, /dist\?\.integrity/)
  assert.match(publisher, /redirect:"error"/)
  assert.match(publisher, /arrayBuffer\(\)/)
})

test('installer tags retain the separate stable release path', () => {
  const installerRelease = workflow.split('\n  publish:\n')[1]
  assert.match(installerRelease, /if: startsWith\(github\.ref, 'refs\/tags\/v'\)/)
  for (const filename of ['AdbBridgeSetup.exe', 'AdbBridge.pkg', 'adb-bridge.deb']) {
    assert.ok(installerRelease.includes('release/' + filename))
  }
  assert.match(workflow, /github\.ref == 'refs\/tags\/v0\.7\.1'/)
})
