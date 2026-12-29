#!/usr/bin/env node
// Stdio bridge for on-Mac coding agents that speak MCP over stdin/stdout.
// Forwards JSON-RPC lines to INTENTMEANS_MCP_URL (default http://127.0.0.1:3000/api/mcp).
//
// The bridge must survive a restarting or failing server: a failed fetch or a
// non-JSON-RPC upstream body becomes one JSON-RPC error line for requests that
// carry an id, notifications and empty bodies produce no stdout at all, and
// diagnostics go to stderr only (never including the bearer token).

const endpoint = process.env.INTENTMEANS_MCP_URL ?? 'http://127.0.0.1:3000/api/mcp';
const token = process.env.INTENTMEANS_TOKEN ?? '';

const pending = new Set();
let buffer = '';

function redact(text) {
  return token ? text.split(token).join('[redacted]') : text;
}

function truncate(text, maxLength = 300) {
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function diag(message) {
  process.stderr.write(`mcp-stdio: ${redact(message)}\n`);
}

function describeError(error) {
  if (error instanceof Error) {
    const cause = error.cause;
    const causeCode =
      cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : '';
    const parts = [error.message, causeCode].filter(Boolean);
    return truncate(redact(parts.join(' '))) || 'unknown error';
  }
  return truncate(redact(String(error))) || 'unknown error';
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidJsonRpcError(error) {
  return isRecord(error) && typeof error.code === 'number' && typeof error.message === 'string';
}

function isValidJsonRpcBody(value) {
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((entry) => isValidJsonRpcBody(entry));
  }
  return (
    isRecord(value) &&
    value.jsonrpc === '2.0' &&
    ('result' in value || isValidJsonRpcError(value.error))
  );
}

// Notifications are objects without an id member; scalars and batches are
// treated as expecting a reply so failures still surface as an error with
// id null instead of vanishing.
function requestInfo(parsed) {
  if (Array.isArray(parsed)) {
    const hasId = parsed.some((entry) => isRecord(entry) && 'id' in entry);
    return { isNotification: !hasId, id: null };
  }
  if (!isRecord(parsed)) {
    return { isNotification: false, id: null };
  }
  if (!('id' in parsed)) {
    return { isNotification: true, id: null };
  }
  const id = typeof parsed.id === 'string' || typeof parsed.id === 'number' ? parsed.id : null;
  return { isNotification: false, id };
}

function upstreamDetail(body) {
  if (!isRecord(body)) {
    return '';
  }
  if (typeof body.message === 'string' && body.message) {
    return body.message;
  }
  if (typeof body.error === 'string' && body.error) {
    return body.error;
  }
  if (isRecord(body.error) && typeof body.error.message === 'string' && body.error.message) {
    return body.error.message;
  }
  return '';
}

async function forward(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    diag('unparseable input line; replying with JSON-RPC parse error -32700');
    writeJson(rpcError(null, -32700, 'Parse error'));
    return;
  }

  const { isNotification, id } = requestInfo(parsed);
  const who = isNotification ? 'notification' : `request ${JSON.stringify(id)}`;

  let response;
  let text;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: line,
    });
    text = await response.text();
  } catch (error) {
    const detail = describeError(error);
    diag(`upstream fetch failed for ${who}: ${detail}`);
    if (!isNotification) {
      writeJson(rpcError(id, -32603, `MCP server unreachable: ${detail}`));
    }
    return;
  }

  if (!text.trim()) {
    if (!isNotification) {
      diag(`empty response body (HTTP ${response.status}) for ${who}; nothing to forward`);
    }
    return;
  }

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    diag(`non-JSON response (HTTP ${response.status}) for ${who}`);
    if (!isNotification) {
      writeJson(
        rpcError(
          id,
          -32603,
          `Upstream MCP server returned HTTP ${response.status} with a non-JSON-RPC response`,
        ),
      );
    }
    return;
  }

  if (isValidJsonRpcBody(body)) {
    if (isNotification) {
      diag(`suppressing response body (HTTP ${response.status}) for ${who}`);
      return;
    }
    // Re-serialize so multi-line upstream bodies still become a single line.
    writeJson(body);
    return;
  }

  const detail = upstreamDetail(body);
  const suffix = detail ? `: ${truncate(redact(detail))}` : '';
  diag(`invalid JSON-RPC response (HTTP ${response.status}) for ${who}${suffix}`);
  if (!isNotification) {
    writeJson(
      rpcError(
        id,
        -32603,
        `Upstream MCP server returned HTTP ${response.status} with a non-JSON-RPC response${suffix}`,
      ),
    );
  }
}

function handleLine(line) {
  const task = forward(line).catch((error) => {
    diag(`unexpected bridge error: ${describeError(error)}`);
  });
  pending.add(task);
  void task.then(
    () => pending.delete(task),
    () => pending.delete(task),
  );
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) {
      handleLine(line);
    }
    index = buffer.indexOf('\n');
  }
});

process.stdin.on('end', async () => {
  const rest = buffer.trim();
  buffer = '';
  if (rest) {
    handleLine(rest);
  }
  await Promise.allSettled([...pending]);
  // Flush any buffered stdout before the process is allowed to exit.
  await new Promise((resolve) => {
    process.stdout.write('', () => resolve());
  });
});
