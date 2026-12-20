'use strict'

const http = require('node:http')
const { createApp } = require('./app')

function start () {
  const app = createApp()
  const config = app.locals.config
  const server = http.createServer({
    maxHeaderSize: 8192,
    headersTimeout: config.HEADERS_TIMEOUT_MS,
    requestTimeout: Math.max(config.HEADERS_TIMEOUT_MS, config.BODY_TIMEOUT_MS),
    connectionsCheckingInterval: 1000,
    keepAliveTimeout: 5000
  }, app)
  server.maxHeadersCount = 50
  server.maxRequestsPerSocket = 100
  // Includes incomplete handshakes/header uploads (before Express admission).
  server.maxConnections = config.MAX_CONNECTIONS + config.MAX_REQUESTS + 10
  // Pick up blocklist edits within a few seconds, without a restart.
  const reload = setInterval(() => {
    try { if (app.locals.reloadBlocklist()) console.error('Blocklist reloaded') } catch { console.error('Blocklist reload failed; keeping previous list') }
  }, 5000)
  reload.unref()
  server.on('close', () => { clearInterval(reload); app.locals.bridge?.close(); app.locals.relay.close() })
  server.on('error', () => {
    app.locals.relay.close()
    console.error('HTTP server failed')
    process.exitCode = 1
  })
  server.relay = app.locals.relay
  server.bridge = app.locals.bridge
  server.listen(config.PORT)
  return server
}

// Node running as PID 1 in a container ignores SIGTERM unless it is handled,
// so without this a stop waits out the whole grace period and is then killed.
// Subscribers are disconnected (they reconnect) and nothing new is accepted.
function shutdown (server, relay, bridge) {
  bridge?.close()
  relay.close()
  server.close()
  server.closeAllConnections?.()
}

if (require.main === module) {
  try {
    const server = start()
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.once(signal, () => {
        console.error('Shutting down')
        shutdown(server, server.relay, server.bridge)
        setTimeout(() => process.exit(0), 3000).unref()
      })
    }
  } catch {
    console.error('Invalid configuration or startup failure')
    process.exitCode = 1
  }
}

module.exports = { start, shutdown }
