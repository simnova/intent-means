import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveLanConfig } from './lan-dm-shared.mjs';
import { normalizeLanBaseUrl } from './lan-shared.mjs';
import { readSeqCursorState } from './lan-state.mjs';

test('the LAN server address keeps a proxy prefix and drops trailing slashes', () => {
  assert.equal(normalizeLanBaseUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeLanBaseUrl('https://lan.example/im//'), 'https://lan.example/im');
});

test('an address that could carry a secret is refused without repeating it', () => {
  for (const address of [
    'https://user:hunter2@lan.example',
    'https://lan.example/?token=hunter2',
    'https://lan.example/#hunter2',
    'ftp://lan.example/hunter2',
    'hunter2',
  ]) {
    assert.throws(
      () => resolveLanConfig({ config: '/does/not/exist', server: address, token: 't' }),
      (error) => /LAN server URL/.test(error.message) && !error.message.includes('hunter2'),
    );
  }
});

test('files: a node id must be an identifier, and a cursor file yields only its cursor', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lan-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'lan-node.json');
  const nodeIdFor = (nodeId) => {
    writeFileSync(config, JSON.stringify({ serverUrl: 'http://127.0.0.1:1', token: 't', nodeId }));
    return resolveLanConfig({ config }).nodeId;
  };
  assert.equal(nodeIdFor('node_65e8'), 'node_65e8');
  assert.equal(nodeIdFor('../escape'), null);

  const cursor = path.join(dir, 'cursor.json');
  writeFileSync(cursor, JSON.stringify({ sinceSeq: 7, cacheTokens: { a: 'b' }, other: 1 }));
  assert.deepEqual(JSON.parse(JSON.stringify(readSeqCursorState(cursor))), { sinceSeq: 7 });
  writeFileSync(cursor, 'not json');
  assert.equal(readSeqCursorState(cursor), null);
  assert.equal(readSeqCursorState(path.join(dir, 'none.json')), null);
});
