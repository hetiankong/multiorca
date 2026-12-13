import { once } from 'node:events'
import { createServer } from 'node:http'

export async function startLoopback() {
  const requests = []
  const forbidden = []
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname
    const record = { method: request.method, pathname }
    requests.push(record)

    const origin = request.headers.origin
    if (origin === 'null' || origin === `http://${request.headers.host}`) {
      response.setHeader('Access-Control-Allow-Origin', origin)
      response.setHeader('Vary', 'Origin')
    }
    response.setHeader('Content-Type', 'application/json')

    if (request.headers.authorization || request.headers.cookie || request.method !== 'GET') {
      forbidden.push(record)
      response.writeHead(403).end('{"error":"Forbidden in the smoke fixture"}')
      return
    }

    if (pathname === '/fixture-health') {
      response.end('{"ready":true}')
    } else if (pathname === '/api/config') {
      response.end('{"feature_flags":{},"allow_signup":false}')
    } else if (pathname === '/api/workspaces' || pathname === '/api/daemon/workspaces') {
      response.end('[]')
    } else {
      response.writeHead(404).end('{"error":"Endpoint unavailable in the smoke fixture"}')
    }
  })
  server.on('upgrade', (request, socket) => {
    forbidden.push({
      method: 'UPGRADE',
      pathname: new URL(request.url, 'http://localhost').pathname
    })
    socket.destroy()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    requests,
    forbidden,
    async close() {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
