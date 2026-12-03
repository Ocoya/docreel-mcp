// Runs the built bridge (dist/index.js) against a stand-in MCP server.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url))
const KEY = 'dr_live_00000000000000000000000000000000'

const listen = (handler) => new Promise((resolve) => {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1', () => resolve({server, url: `http://127.0.0.1:${server.address().port}/mcp`}))
})

/** Answers like app.docreel.io/mcp: JSON, 202 for notifications, {"error": {...}} on HTTP errors. */
const startServer = async () => {
  const seen = []
  const {server, url} = await listen((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const message = JSON.parse(body)
      seen.push({headers: req.headers, message})
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        res.writeHead(401, {'Content-Type': 'application/json'}).end(JSON.stringify({error: {code: 'unauthorized', message: 'This API key is not valid or has been revoked.'}}))
        return
      }
      if (!('id' in message)) {
        res.writeHead(202).end()
        return
      }
      if (message.method === 'tools/list') {
        // Answered as an event stream, as other Streamable HTTP servers may.
        res.writeHead(200, {'Content-Type': 'text/event-stream'})
        res.end(`event: message\ndata: ${JSON.stringify({jsonrpc: '2.0', id: message.id, result: {tools: [{name: 'list_guides'}]}})}\n\n`)
        return
      }
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({jsonrpc: '2.0', id: message.id, result: {protocolVersion: '2025-06-18', echo: message.method}}))
    })
  })
  return {server, seen, url}
}

const run = (env, lines) => new Promise((resolve) => {
  const child = spawn(process.execPath, [BIN], {env: {...process.env, ...env}})
  let out = ''
  child.stdout.on('data', (chunk) => { out += chunk })
  child.on('close', () => resolve(out.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))))
  for (const line of lines) child.stdin.write(`${JSON.stringify(line)}\n`)
  child.stdin.end()
})

test('forwards requests with the key and writes back the answers', async () => {
  const {server, seen, url} = await startServer()
  const out = await run({DOCREEL_API_KEY: KEY, DOCREEL_MCP_URL: url}, [
    {jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18'}},
    {jsonrpc: '2.0', method: 'notifications/initialized'},
    {jsonrpc: '2.0', id: 2, method: 'tools/list'},
  ])
  server.close()
  const byId = Object.fromEntries(out.map((m) => [m.id, m]))
  assert.equal(byId[1].result.echo, 'initialize')
  assert.equal(byId[2].result.tools[0].name, 'list_guides')
  assert.equal(out.length, 2, 'a notification gets no answer')
  assert.equal(seen.length, 3)
  assert.match(seen[0].headers['user-agent'], /^docreel-mcp\//)
})

test('a refused key answers each request with a clear error', async () => {
  const {server, url} = await startServer()
  const out = await run({DOCREEL_API_KEY: 'wrong', DOCREEL_MCP_URL: url}, [{jsonrpc: '2.0', id: 7, method: 'tools/list'}])
  server.close()
  assert.equal(out[0].id, 7)
  assert.match(out[0].error.message, /refused the API key/)
  assert.match(out[0].error.message, /revoked/)
})

test('no key: answers without calling the server', async () => {
  const out = await run({DOCREEL_API_KEY: '', DOCREEL_MCP_URL: 'http://127.0.0.1:9/'}, [{jsonrpc: '2.0', id: 1, method: 'initialize'}])
  assert.match(out[0].error.message, /DOCREEL_API_KEY is not set/)
})

test('passes on Docreel\'s own message for a plan error', async () => {
  const {server, url} = await listen((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(403, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({error: {code: 'plan_required', message: 'The REST API and MCP server come with the Scale plan.'}}))
    })
  })
  const out = await run({DOCREEL_API_KEY: KEY, DOCREEL_MCP_URL: url}, [{jsonrpc: '2.0', id: 3, method: 'tools/list'}])
  server.close()
  assert.equal(out[0].id, 3)
  assert.match(out[0].error.message, /Scale plan/)
})

test('a batch gets one answer per request', async () => {
  const {server, url} = await listen((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const batch = JSON.parse(body)
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify(batch.filter((m) => 'id' in m).map((m) => ({jsonrpc: '2.0', id: m.id, result: {}}))))
    })
  })
  const out = await run({DOCREEL_API_KEY: KEY, DOCREEL_MCP_URL: url}, [[
    {jsonrpc: '2.0', id: 'a', method: 'ping'},
    {jsonrpc: '2.0', id: 'b', method: 'ping'},
  ]])
  server.close()
  assert.deepEqual(out.map((m) => m.id).sort(), ['a', 'b'])
})
