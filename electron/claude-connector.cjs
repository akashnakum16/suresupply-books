// The Claude Desktop connector's bridge. Claude Desktop starts this file with the app's own exe in Node mode
// (ELECTRON_RUN_AS_NODE=1) and talks MCP to it over stdin/stdout, one JSON message per line. Each message is
// passed to the running app at POST /mcp with the connector token, and the answer is written back.
// It holds no books data itself: when the app is closed, every call answers "open SureSupply Books first".
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const readline = require('node:readline');

const FILE = process.env.BOOKS_CONNECTOR_FILE;

function connection() {
  try {
    const c = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (c && c.url && c.token) return c;
  } catch {
    /* not written yet */
  }
  return null;
}

function post(c, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(c.url);
    const data = Buffer.from(body);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', timeout: 10 * 60_000, headers: { 'content-type': 'application/json', 'content-length': data.length, authorization: `Bearer ${c.token}` } },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.end(data);
  });
}

const write = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const closed = 'SureSupply Books is not open on this computer. Open the app, then try again.';

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const hasId = msg && msg.id !== undefined && msg.id !== null;
  const c = connection();
  try {
    if (!c) throw new Error(closed);
    const r = await post(c, line);
    if (!hasId) return;
    if (r.status === 401) throw new Error('The app turned the connector away. In SureSupply Books open Settings › Claude and press "Connect Claude Desktop" again, then restart Claude Desktop.');
    write(JSON.parse(r.body));
  } catch (e) {
    if (!hasId) return;
    const message = e && e.code === 'ECONNREFUSED' ? closed : String((e && e.message) || e);
    // A tool call gets its error as a tool result, so Claude can tell the person what to do.
    if (msg.method === 'tools/call') write({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: message }], isError: true } });
    else if (msg.method === 'initialize')
      write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'suresupply-books', version: 'bridge' }, instructions: message } });
    else if (msg.method === 'tools/list') write({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
    else write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message } });
  }
});
