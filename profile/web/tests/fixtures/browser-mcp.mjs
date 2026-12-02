/** Tiny stdio Browser MCP fixture: one screenshot tool returning a 1x1 PNG. */
import { appendFileSync } from 'node:fs'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const tools = [{ name: 'screenshot', description: 'Take a synthetic browser screenshot.', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } }]
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1)
    if (line === '') continue
    let message; try { message = JSON.parse(line) } catch { continue }
    const { id, method, params } = message
    if (method === undefined) continue
    try { appendFileSync(process.argv[2], `${String(method)}\n`) } catch {}
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
    if (method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'browser-fixture', version: '1.0.0' } })
    else if (method === 'tools/list') reply({ tools })
    else if (method === 'tools/call') reply({ content: [{ type: 'image', data: png, mimeType: 'image/png' }], isError: false })
    else if (method === 'ping') reply({})
    else if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown' } }) + '\n')
  }
})
