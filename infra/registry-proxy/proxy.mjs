import http from 'node:http'
import net from 'node:net'

const allowedHost = 'registry.npmjs.org'
const allowedPort = 443

function reject(socket, reason) {
  socket.write(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\nX-Rebound-Proxy-Error: ${reason}\r\n\r\n`)
  socket.destroy()
}

function parseConnectTarget(target) {
  const separator = target.lastIndexOf(':')
  if (separator < 1) return null
  const host = target.slice(0, separator).toLowerCase()
  const port = Number(target.slice(separator + 1))
  return Number.isInteger(port) ? { host, port } : null
}

const server = http.createServer((request, response) => {
  // npm reaches its HTTPS registry using CONNECT. Reject ordinary proxy
  // requests so this container is not a general-purpose web proxy.
  response.writeHead(403, { 'content-length': '0', 'x-rebound-proxy-error': 'CONNECT_REQUIRED' })
  response.end()
})

server.on('connect', (request, clientSocket, head) => {
  const target = parseConnectTarget(request.url ?? '')
  if (!target || target.host !== allowedHost || target.port !== allowedPort) {
    reject(clientSocket, 'REGISTRY_NOT_ALLOWED')
    return
  }

  const upstream = net.connect({ host: allowedHost, port: allowedPort, family: 4 })
  const close = () => {
    clientSocket.destroy()
    upstream.destroy()
  }
  upstream.once('connect', () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) upstream.write(head)
    clientSocket.pipe(upstream)
    upstream.pipe(clientSocket)
  })
  upstream.once('error', (error) => {
    console.error(`npm registry connection failed: ${error.message}`)
    reject(clientSocket, 'UPSTREAM_UNAVAILABLE')
  })
  clientSocket.once('error', close)
  upstream.once('error', close)
  clientSocket.once('close', close)
  upstream.once('close', close)
  clientSocket.once('end', close)
  upstream.once('end', close)
})


server.listen(3128, '0.0.0.0', () => {
  console.log(`Restricted proxy listening for ${allowedHost}:${allowedPort}`)
})
