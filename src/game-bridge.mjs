import { discoverTowerRoutingSources } from './save/pull-save.mjs'
import { createExportUpdateWatcher } from './save/export-update-watcher.mjs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { WebSocketServer } from 'ws'
import { probeHostAdbStatus } from './adb/adb-status.mjs'
import {
  AdbNotFoundError,
  normalizeAdbExecError,
  requireAdbExecutable,
} from './adb/adb-resolve.mjs'
import { handlePrivateNetworkHttp } from './http-handlers.mjs'
import { effectiveOrigins } from './origins.mjs'
import { NO_UPLOADER, supportsLinking } from './upload/uploader-plugin.mjs'
import {
  getLastDevice,
  getScanIntervalSeconds,
  isAutoConnectEnabled,
  setAutoConnectEnabled,
  setLastDevice,
  setScanIntervalSeconds,
} from './bridge-config.mjs'
import { normalizeSettingsSchema, supportsSettings } from './upload/settings-schema.mjs'
import { BridgePullConsole } from './bridge-console.mjs'
import { isVerboseLogging } from './log-level.mjs'
import { getActivity, recordSaveRead, recordUpload, recordUploadError } from './activity.mjs'
import {
  BridgeNoDeviceError,
  BridgeSaveNotFoundError,
  isPhysicalAppSavePath,
  pullSave,
  TOWER_EXPORT_HELP,
} from './save/pull-save.mjs'

const execFileAsync = promisify(execFile)

export const DEFAULT_HOST = '127.0.0.1'

/**
 * Only this game's own sites may connect.
 *
 * A missing Origin is allowed: native clients and curl send none, and the port
 * is loopback-only. What must be refused is a *different* site's origin, which
 * is what browsers always send and what the previous bridges reflected back.
 */
function isOriginAllowed(profile, origin) {
  if (!origin) return true
  // The profile's own sites, plus anything the user added with
  // `adb-bridge origins add`. Read per request so adding one takes effect
  // without restarting the bridge -- a user fixing a rejected connection
  // should not have to guess that a restart is also required.
  return effectiveOrigins(profile).includes(origin)
}

// Read from package.json rather than restated: a hardcoded copy had already
// drifted to 0.1.0 while the package was 0.1.3.
const require_ = createRequire(import.meta.url)
export const BRIDGE_VERSION = require_('../package.json').version

/**
 * What the website should gate on. Not the package version.
 *
 * The package version cannot carry this. It reset to 0.x when tracker-bridge
 * became adb-bridge, and the website's check was `version >= 1.4.0`, so a
 * working 0.2.1 read as "too old" -- including through the tracker-bridge shim,
 * which reports the version of the adb-bridge it hands over to. Users who
 * updated broke; users who ignored the rename kept working. Any scheme that
 * compares release numbers across a rename has that failure in it somewhere.
 *
 * This only moves when the wire protocol changes in a way an older website
 * cannot handle, which is rare and deliberate -- releases never touch it, so
 * there is nothing to remember to bump.
 *
 * 1: HELLO/PONG carrying version, PULL_SAVE returning base64, upload handover.
 * 2: LINK_ACCOUNT carries a one-time `linkToken` the bridge exchanges for its
 *    own session, instead of the browser's session secret.
 * 3: SET_UPLOAD_FILTERS and SET_SCAN_INTERVAL; PONG/SETTINGS report
 *    `uploadFilters` and `scanIntervalSeconds`. Additive: pulls are unchanged.
 * 4: GET_GAME_SETTINGS / SET_GAME_SETTINGS relay a plugin's own declared
 *    settings; PONG adds `settings` and `siteUrl`. Protocol-3 messages still
 *    work, now writing the plugin's settings. Additive.
 */
export const BRIDGE_PROTOCOL_VERSION = 4

/** Lets a client tell which bridge it is talking to, across renames. */
export const BRIDGE_PRODUCT = 'adb-bridge'

async function runAdb(args, timeoutMs = 120_000) {
  const adb = await requireAdbExecutable()
  try {
    const { stdout, stderr } = await execFileAsync(adb, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
    return `${stdout || ''}${stderr || ''}`.trim()
  } catch (error) {
    throw normalizeAdbExecError(error)
  }
}

/**
 * The plugin's settings, for status replies.
 *
 * `settings` is the generic form. `uploadDomains` / `uploadFilters` are the
 * shape protocol-3 sites read; they are the plugin's own values, passed through
 * (a plugin that names its domain list `domains` gets it reported there).
 */
function pluginSettingsView(uploader) {
  if (!supportsSettings(uploader)) return { settings: null }
  const values = uploader.getSettings()
  return { settings: values, uploadDomains: values.domains, uploadFilters: values }
}

/** Everything the website's bridge settings dialog renders from. */
function settingsSnapshot(ctx) {
  return {
    game: ctx.profile.id,
    gameName: ctx.profile.name,
    account: supportsLinking(ctx.uploader) ? ctx.uploader.describeLink() : null,
    autoUpload: (!ctx.routingRequired || Boolean(ctx.routing)) && ctx.uploader.isAutoUploadEnabled(),
    autoConnect: isAutoConnectEnabled(),
    lastDevice: getLastDevice(),
    ...pluginSettingsView(ctx.uploader),
    scanIntervalSeconds: getScanIntervalSeconds(),
    activity: getActivity(ctx.profile.id),
    watchedPath: ctx.saveWatcher?.watchedPath ?? null,
  }
}

function sendJson(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload))
  }
}

function attachWebSocketHandlers(wss, ctx) {
  const { profile, uploader } = ctx
  wss.on('headers', (headers, req) => {
    // Echo only an origin we actually allow. Reflecting whatever asked is what
    // let any open page reach the bridge; verifyClient already refuses those,
    // and this makes sure the handshake never advertises otherwise.
    const origin = req.headers?.origin
    if (typeof origin === 'string' && isOriginAllowed(profile, origin)) {
      headers.push(`Access-Control-Allow-Origin: ${origin}`)
      headers.push('Vary: Origin')
    }
    headers.push('Access-Control-Allow-Private-Network: true')
  })

  wss.on('connection', ws => {
    sendJson(ws, {
      type: 'HELLO',
      exportWatch: profile.id === 'thetower',
      version: BRIDGE_VERSION,
      protocol: BRIDGE_PROTOCOL_VERSION,
      product: BRIDGE_PRODUCT,
      port: wss.options.server?.address()?.port,
    })

    ws.on('message', async raw => {
      let message
      try {
        message = JSON.parse(String(raw))
      } catch {
        sendJson(ws, { type: 'ERROR', code: 'bad-request', message: 'Invalid JSON message.' })
        return
      }

      if (message?.type === 'PING') {
        sendJson(ws, {
          type: 'PONG',
          exportWatch: profile.id === 'thetower',
          version: BRIDGE_VERSION,
          protocol: BRIDGE_PROTOCOL_VERSION,
          product: BRIDGE_PRODUCT,
          account: supportsLinking(uploader) ? uploader.describeLink() : null,
          autoUpload: (!ctx.routingRequired || Boolean(ctx.routing)) && uploader.isAutoUploadEnabled(),
          autoConnect: isAutoConnectEnabled(),
          lastDevice: getLastDevice(),
          ...pluginSettingsView(uploader),
          scanIntervalSeconds: getScanIntervalSeconds(),
          activity: getActivity(profile.id),
          siteUrl: profile.siteUrl,
        })
        return
      }

      // The website hands over its Appwrite session so the bridge can upload runs
      // while the site is closed. Loopback-only, and the site is the only origin
      // that can reach this port.
      if (message?.type === 'LINK_ACCOUNT') {
        if (!supportsLinking(uploader)) {
          sendJson(ws, {
            type: 'ERROR',
            code: 'linking-unsupported',
            message: `${profile.name} does not support linking an account on this bridge.`,
          })
          return
        }
        try {
          const account = await uploader.link(message)
          if (!ctx.routingRequired && typeof message.autoUpload === 'boolean') {
            await uploader.setAutoUpload?.(message.autoUpload)
          }
          console.log(`Linked ${profile.name} account${message.username ? ` (${message.username})` : ''}.`)
          sendJson(ws, {
            type: 'ACCOUNT_LINKED',
            account,
            autoUpload: (!ctx.routingRequired || Boolean(ctx.routing)) && uploader.isAutoUploadEnabled(),
          })
        } catch (error) {
          sendJson(ws, {
            type: 'ERROR',
            code: 'link-failed',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        return
      }

      if (message?.type === 'UNLINK_ACCOUNT') {
        if (supportsLinking(uploader)) await uploader.unlink()
        console.log(`${profile.name} account unlinked; background uploads are off.`)
        sendJson(ws, {
          type: 'ACCOUNT_LINKED',
          account: supportsLinking(uploader) ? uploader.describeLink() : null,
          autoUpload: (!ctx.routingRequired || Boolean(ctx.routing)) && uploader.isAutoUploadEnabled(),
        })
        return
      }

      if (message?.type === 'SET_AUTO_UPLOAD') {
        try {
          if (ctx.routing) {
            await ctx.routing.setAutoUpload(message.enabled === true, {
              accountUserId: message.accountUserId,
              revision: message.routingRevision,
            })
          } else {
            if (ctx.routingRequired && message.enabled === true) throw new Error('Battle report routing is unavailable on this bridge.')
            await uploader.setAutoUpload?.(Boolean(message.enabled))
          }
          sendJson(ws, { type: 'AUTO_UPLOAD_STATUS', ...settingsSnapshot(ctx) })
        } catch (error) {
          sendJson(ws, { type: 'ERROR', code: 'routing-invalid', message: error.message })
        }
        return
      }

      if (message?.type === 'SET_AUTO_CONNECT') {
        setAutoConnectEnabled(Boolean(message.enabled))
        sendJson(ws, { type: 'SETTINGS', ...settingsSnapshot(ctx) })
        return
      }

      if (message?.type === 'SET_LAST_DEVICE') {
        setLastDevice(message.device ?? null)
        sendJson(ws, { type: 'SETTINGS', ...settingsSnapshot(ctx) })
        return
      }

      // A game's settings, schema and values, for the tray's settings window.
      if (message?.type === 'GET_GAME_SETTINGS' || message?.type === 'SET_GAME_SETTINGS') {
        if (!supportsSettings(uploader)) {
          sendJson(ws, {
            type: 'ERROR',
            code: 'settings-unsupported',
            message: `${profile.name} has no settings on this bridge.`,
          })
          return
        }
        try {
          let routing
          if (message.type === 'SET_GAME_SETTINGS') {
            const values = message.values && typeof message.values === 'object' ? message.values : {}
            if (Object.hasOwn(values, 'battleMappings')) {
              if (!ctx.routing) throw new Error('Battle report routing is unavailable on this bridge.')
              routing = await ctx.routing.setMappings(values.battleMappings, {
                accountUserId: message.accountUserId,
                revision: message.routingRevision,
              })
            } else {
              await uploader.setSettings(values)
            }
          }
          routing ??= await ctx.routing?.snapshot()
          sendJson(ws, {
            type: 'GAME_SETTINGS',
            game: profile.id,
            gameName: profile.name,
            schema: normalizeSettingsSchema(uploader.settingsSchema, msg => console.log(`[${profile.id}] ${msg}`)),
            values: uploader.getSettings(),
            ...(routing ? { routing } : {}),
          })
        } catch (error) {
          sendJson(ws, { type: 'ERROR', code: 'routing-invalid', message: error.message })
        }
        return
      }

      // Protocol-3 messages from sites that predate GET/SET_GAME_SETTINGS. They
      // write the plugin's own settings, the same store the tray edits.
      if (message?.type === 'SET_UPLOAD_DOMAINS' || message?.type === 'SET_UPLOAD_FILTERS') {
        if (!supportsSettings(uploader)) {
          sendJson(ws, {
            type: 'ERROR',
            code: 'settings-unsupported',
            message: `${profile.name} has no upload settings on this bridge.`,
          })
          return
        }
        await uploader.setSettings(
          message.type === 'SET_UPLOAD_DOMAINS'
            ? { domains: Array.isArray(message.domains) ? message.domains : [] }
            : (message.filters && typeof message.filters === 'object' ? message.filters : {}),
        )
        sendJson(ws, { type: 'SETTINGS', ...settingsSnapshot(ctx) })
        return
      }

      // Applied to the running watcher too, so a change needs no restart.
      if (message?.type === 'SET_SCAN_INTERVAL') {
        const next = setScanIntervalSeconds(message.seconds)
        ctx.saveWatcher?.setScanInterval?.(next.scanIntervalSeconds * 1000)
        ctx.exportWatcher?.setScanInterval(next.scanIntervalSeconds * 1000)
        sendJson(ws, { type: 'SETTINGS', ...settingsSnapshot(ctx) })
        return
      }

      // Lets the site trigger a pass immediately instead of waiting for the
      // game to write the save again.
      if (message?.type === 'UPLOAD_NOW') {
        try {
          if (!uploader.isLinked()) {
            throw new Error(`No ${profile.name} account is linked on this bridge.`)
          }
          if (ctx.routing) {
            const result = await ctx.routing.run({
              accountUserId: message.accountUserId,
              revision: message.routingRevision,
              sourceId: message.sourceId,
              log: console.log,
            })
            recordUpload(profile.id, result)
            sendJson(ws, { type: 'UPLOAD_RESULT', ...result })
            return
          }
          if (ctx.routingRequired) throw new Error('Battle report routing is unavailable on this bridge.')
          const consoleUi = new BridgePullConsole({ physical: false })
          // Checks a native install first, then falls back to an adb pull, so
          // this works for emulator users exactly like Connect to Emulator does.
          const found = await uploader.acquireSaveBytes?.({
            log: msg => {
              if (isVerboseLogging()) console.log(msg)
            },
            console: consoleUi,
            profile,
          })
          if (!found) {
            throw new Error(
              profile.id === 'thetower' ? TOWER_EXPORT_HELP : `No save found. Open ${profile.name} (or start your emulator with ADB enabled), `
              + 'save your progress, then try again.',
            )
          }
          recordSaveRead(profile.id)
          const result = await uploader.upload(found.bytes, {
            log: msg => console.log(msg),
            reason: 'requested',
            profile,
          })
          recordUpload(profile.id, result)
          sendJson(ws, { type: 'UPLOAD_RESULT', ...result, source: found.source })
        } catch (error) {
          recordUploadError(profile.id, error)
          sendJson(ws, {
            type: 'ERROR',
            code: 'upload-failed',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        return
      }

      if (message?.type === 'CHECK_ADB') {
        try {
          const status = await probeHostAdbStatus(runAdb)
          sendJson(ws, { type: 'ADB_STATUS', ...status })
        } catch (error) {
          const normalized = normalizeAdbExecError(error)
          const msg = normalized instanceof Error ? normalized.message : String(normalized)
          const code =
            normalized instanceof AdbNotFoundError || normalized?.code === 'adb-not-found'
              ? 'adb-not-found'
              : 'status-failed'
          sendJson(ws, { type: 'ERROR', code, message: msg })
        }
        return
      }

      // Older bridges reject this distinct operation instead of ignoring an unknown selector.
      const googlePlay = profile.id === 'thetower' && message?.type === 'PULL_GOOGLE_PLAY_EXPORT'
      if (message?.type === 'PULL_SAVE' || googlePlay) {
        const customPort =
          message?.customPort != null ? String(message.customPort).trim() : undefined
        const preferPhysicalDevice = Boolean(message?.preferPhysicalDevice)
        const preferNativeHost = Boolean(message?.preferNativeHost)
        const consoleUi = new BridgePullConsole({ physical: preferPhysicalDevice })
        try {
          const result = await ctx.pullSave(profile, {
            ...(googlePlay ? { googlePlay } : {}),
            customPort,
            preferPhysicalDevice,
            preferNativeHost,
            console: consoleUi,
          })
          if (
            preferPhysicalDevice
            && profile.id !== 'thetower'
            && result?.remotePath
            && !isPhysicalAppSavePath(result.remotePath)
          ) {
            throw new BridgeSaveNotFoundError(
              `USB import refused a non-app save path (${result.remotePath}). Open ${profile.name} on the phone, save, then try again.`,
              result.deviceSerial,
            )
          }
          await ctx.exportWatcher?.track(result)
          sendJson(ws, {
            type: 'SUCCESS',
            data: result.base64,
            remotePath: result.remotePath,
            deviceSerial: result.deviceSerial,
            deviceLabel: result.deviceLabel ?? null,
            byteLength: result.byteLength,
          })
        } catch (error) {
          const normalized = normalizeAdbExecError(error)
          const msg = normalized instanceof Error ? normalized.message : String(normalized)
          consoleUi.logError(
            preferPhysicalDevice
              ? `USB pull failed: ${msg}`
              : `ADB pull failed: ${msg}`,
          )
          let code =
            normalized instanceof AdbNotFoundError || normalized?.code === 'adb-not-found'
              ? 'adb-not-found'
              : 'pull-failed'
          let deviceSerial
          if (error instanceof BridgeSaveNotFoundError) {
            code = 'save-not-found'
            deviceSerial = error.deviceSerial
          } else if (error instanceof BridgeNoDeviceError) {
            code = 'no-device'
          }
          sendJson(ws, { type: 'ERROR', code, message: msg, deviceSerial })
        }
        return
      }

      sendJson(ws, {
        type: 'ERROR',
        code: 'unknown-type',
        message: `Unknown message type: ${message?.type ?? '(missing)'}`,
      })
    })
  })
}

function watchRoutedBattleReports(routing, profile) {
  let timer
  let running = false
  function tick() {
    if (running) return
    running = true
    void routing.run({ automatic: true, log: message => console.log(`[${profile.id}] ${message}`) })
      .then(result => { if (result?.uploaded) recordUpload(profile.id, result) })
      .catch(error => recordUploadError(profile.id, error))
      .finally(() => { running = false })
  }
  function setScanInterval(interval) {
    clearInterval(timer)
    timer = setInterval(tick, interval)
    timer.unref()
  }
  setScanInterval(getScanIntervalSeconds() * 1000)
  return { setScanInterval, stop: () => clearInterval(timer) }
}

/**
 * Start one game's bridge on its own port.
 *
 * Each enabled game gets its own port so that every site keeps connecting the
 * way it always has -- adding a second game must not require redeploying the
 * first game's website.
 */
export function startGameBridge(profile, options = {}) {
  const host = options.host ?? DEFAULT_HOST
  const port = options.port ?? profile.port
  const uploader = options.uploader ?? NO_UPLOADER
  const version = options.version ?? BRIDGE_VERSION
  const routingRequired = profile.id === 'thetower' && options.routedBattleUploads === true
  const routing = routingRequired ? uploader.createBattleRouting?.({
    discover: ({ discoverAll } = {}) => (options.discoverTowerRoutingSources ?? discoverTowerRoutingSources)(profile, { discoverAll }),
  }) : undefined
  const ctx = { profile, uploader, routing, routingRequired, saveWatcher: null, exportWatcher: null, pullSave: options.pullSave ?? pullSave }

  // Watch the local save so linked accounts get uploads without the site open.
  // Only worth doing when something can actually receive them.
  if (!routingRequired && options.watchSave !== false && uploader !== NO_UPLOADER) {
    void (async () => {
      try {
        const { createSaveWatcher } = await import('./save/save-watcher.mjs')
        ctx.saveWatcher = createSaveWatcher({
          log: message => console.log(`[${profile.id}] ${message}`),
          uploader,
          profile,
        })
        await ctx.saveWatcher.start()
      } catch (error) {
        console.log(`[${profile.id}] Save watching unavailable: ${error?.message || error}`)
      }
    })()
  }

  const server = http.createServer((req, res) => {
    const origin = req.headers?.origin
    if (!isOriginAllowed(profile, origin)) {
      // Say why, and how to fix it. A bare 403 looks like the bridge is broken,
      // which is the wrong thing to conclude when a site simply moved domain.
      console.log(
        `[${profile.id}] Refused a connection from ${origin}. `
        + `If that is really ${profile.name}'s site, allow it with: `
        + `adb-bridge origins add ${profile.id} ${origin}`,
      )
      res.writeHead(403, { 'Content-Type': 'text/plain' })
      res.end(`Origin ${origin} is not allowed to reach ${profile.name}.
`)
      return
    }
    if (handlePrivateNetworkHttp(req, res, {
      version,
      protocol: BRIDGE_PROTOCOL_VERSION,
      product: BRIDGE_PRODUCT,
      game: profile.id,
    })) return
    res.writeHead(404)
    res.end()
  })

  const wss = new WebSocketServer({
    server,
    // The bridge serves save-file bytes off the user's device, so a page that
    // is not this game's site has no business opening a socket to it. The
    // bridges this replaces accepted any origin.
    verifyClient: ({ origin }) => isOriginAllowed(profile, origin),
  })
  if (profile.id === 'thetower') {
    ctx.exportWatcher = createExportUpdateWatcher({
      profile,
      intervalMs: options.exportWatchIntervalMs ?? getScanIntervalSeconds() * 1000,
      probeStamp: options.exportProbeStamp,
      hasClients: () => wss.clients.size > 0,
      onUpdate: message => { for (const client of wss.clients) sendJson(client, message) },
    })
  }
  attachWebSocketHandlers(wss, ctx)

  /**
   * Resolves true once this game is serving, false if it could not start.
   *
   * One game failing must not take the others down with it -- the whole point
   * of a single process is that enabling a second game is cheap and safe.
   */
  const ready = new Promise(resolve => {
    server.listen(port, host, () => {
      // Report the bound port, not the requested one: port 0 means "any free
      // port", so the requested value is not what a client should connect to.
      const bound = server.address()?.port ?? port
      console.log(`[${profile.id}] ${profile.name} listening on http://${host}:${bound}`)
      if (routing && options.watchSave !== false) ctx.saveWatcher = watchRoutedBattleReports(routing, profile)
      resolve(true)
    })

    // ws re-emits the http server's error, so the same failure arrives twice.
    let reported = false
    const onError = error => {
      if (reported) return
      reported = true
      if (error?.code === 'EADDRINUSE') {
        console.error(
          `[${profile.id}] Port ${port} is still in use, so ${profile.name} was not started. `
          + 'Run `adb-bridge` again: it stops an older bridge holding the port by itself.',
        )
      } else {
        console.error(`[${profile.id}] server error:`, error?.message || error)
      }
      resolve(false)
    }

    // Both need a handler. ws re-emits the server's error on the
    // WebSocketServer, and an 'error' event with no listener is fatal -- one
    // busy port used to kill every other game's bridge with it.
    server.on('error', onError)
    wss.on('error', onError)
  })

  return {
    profile,
    server,
    wss,
    port,
    ready,
    // server.close() alone waits for every open connection to end, and a site
    // tab holds its socket open indefinitely -- so removing a game, or handing
    // off to an update, would hang with the port still bound. Drop the clients.
    close: () => new Promise(resolve => {
      ctx.saveWatcher?.stop?.()
      ctx.exportWatcher?.stop()
      for (const client of wss.clients) client.terminate()
      wss.close()
      server.close(() => resolve())
      server.closeAllConnections?.()
    }),
  }
}
