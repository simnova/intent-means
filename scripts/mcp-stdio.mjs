#!/usr/bin/env node
// Stdio bridge for on-Mac coding agents that speak MCP over stdin/stdout.
// Forwards JSON-RPC lines to INTENTMEANS_MCP_URL (default http://127.0.0.1:3000/api/mcp).

const endpoint = process.env.INTENTMEANS_MCP_URL ?? 'http://127.0.0.1:3000/api/mcp';
const token = process.env.INTENTMEANS_TOKEN ?? '';

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) {
      void forward(line);
    }
    index = buffer.indexOf('\n');
  }
});

async function forward(line) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: line,
  });
  const text = await response.text();
  process.stdout.write(`${text}\n`);
}
