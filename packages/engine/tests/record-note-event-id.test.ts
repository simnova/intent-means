import { createDb } from '@intentmeans/db';
import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

type NoteRow = {
  note_id: string;
  event_id: number;
  kind: string | null;
  message: string | null;
};

describe('record_note event_id under concurrency', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let workerToken: string;

  async function call(
    tool: string,
    body: Record<string, unknown>,
    token: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const result = await handleHttpTool(runtime, tool, body, auth(token));
    return { status: result.status, body: result.body as Record<string, unknown> };
  }

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
    const github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: 11,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
    });
    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    expect(created.status).toBe(200);
    ownerToken = (created.body as { token: string }).token;
    const worker = await call(
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      ownerToken,
    );
    expect(worker.status).toBe(200);
    workerToken = worker.body.token as string;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('returns distinct, correctly paired event_ids for concurrent blocker notes', async () => {
    const messages = ['note-1', 'note-2', 'note-3', 'note-4', 'note-5', 'note-6'];
    const results = await Promise.all(
      messages.map((message) => call('record_note', { kind: 'blocker', message }, workerToken)),
    );
    for (const result of results) {
      expect(result.status).toBe(200);
    }
    const pairs = results.map((result, index) => ({
      message: messages[index]!,
      note_id: result.body.note_id as string,
      event_id: result.body.event_id as number,
    }));
    for (const pair of pairs) {
      expect(pair.note_id).toMatch(/^note_[0-9a-f]+$/);
      expect(typeof pair.event_id).toBe('number');
      expect(Number.isInteger(pair.event_id)).toBe(true);
      expect(pair.event_id).toBeGreaterThan(0);
    }
    expect(new Set(pairs.map((pair) => pair.note_id)).size).toBe(pairs.length);
    expect(new Set(pairs.map((pair) => pair.event_id)).size).toBe(pairs.length);

    const listed = await call('list_notes', { kind: 'blocker' }, workerToken);
    expect(listed.status).toBe(200);
    const notes = listed.body.notes as NoteRow[];
    expect(notes).toHaveLength(pairs.length);
    const byNoteId = new Map(notes.map((note) => [note.note_id, note]));
    for (const pair of pairs) {
      const row = byNoteId.get(pair.note_id);
      expect(row, `list_notes should contain ${pair.note_id}`).toBeDefined();
      expect(row?.event_id).toBe(pair.event_id);
      expect(row?.message).toBe(pair.message);
    }
  });

  it('returns the correct event_id for concurrent means notes recorded by an owner', async () => {
    const keys = ['means-one', 'means-two', 'means-three'];
    const results = await Promise.all(
      keys.map((meansKey) =>
        call(
          'record_note',
          {
            kind: 'means',
            means_key: meansKey,
            message: `Message for ${meansKey}`,
            source_ref: 'docs/means.md',
          },
          ownerToken,
        ),
      ),
    );
    for (const result of results) {
      expect(result.status).toBe(200);
    }
    const pairs = results.map((result, index) => ({
      means_key: keys[index]!,
      note_id: result.body.note_id as string,
      event_id: result.body.event_id as number,
    }));
    for (const pair of pairs) {
      expect(pair.note_id).toMatch(/^note_[0-9a-f]+$/);
      expect(typeof pair.event_id).toBe('number');
      expect(Number.isInteger(pair.event_id)).toBe(true);
    }
    expect(new Set(pairs.map((pair) => pair.event_id)).size).toBe(pairs.length);
    expect(new Set(pairs.map((pair) => pair.note_id)).size).toBe(pairs.length);

    const listed = await call('list_notes', { kind: 'means' }, workerToken);
    expect(listed.status).toBe(200);
    const notes = listed.body.notes as NoteRow[];
    expect(notes).toHaveLength(pairs.length);
    const byNoteId = new Map(notes.map((note) => [note.note_id, note]));
    for (const pair of pairs) {
      const row = byNoteId.get(pair.note_id);
      expect(row, `list_notes should contain ${pair.note_id}`).toBeDefined();
      expect(row?.event_id).toBe(pair.event_id);
      expect(row?.message).toBe(`Message for ${pair.means_key}`);
    }
  });
});
