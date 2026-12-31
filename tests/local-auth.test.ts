import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import app from '../src/index.js';
import { getDb } from '../src/db/index.js';
import { agentRuns, agents, apiKeys, teams } from '../src/db/schema.js';
import { startAgent, isRunning } from '../src/core/process-manager.js';
import { sanitizeLogs } from '../src/lib/crypto.js';
import {
  getLocalToken, readLocalToken, writeLocalTokenFile, removeLocalTokenFile, isLoopbackUrl,
} from '../src/lib/local-token.js';
import { createTestTeam, createTestAgent } from './helpers.js';

const SPOOFED_HOSTS = [
  'localhost', 'localhost:3200', '127.0.0.1', '127.0.0.1:3200', '[::1]', '[::1]:3200',
  'localhost.devvela.test',
];
const tokenFile = () => resolve(process.env.DATA_DIR!, '.local-token');

describe('Host header does not grant access', () => {
  it.each(SPOOFED_HOSTS)('rejects unauthenticated requests with Host: %s', async (host) => {
    for (const path of ['/api/teams', '/api/system-skills', '/api/report/store/keys']) {
      const res = await app.request(path, { headers: { Host: host } });
      expect(res.status, path).toBe(401);
    }
  });

  it('rejects an invalid key even with a local Host', async () => {
    const res = await app.request('/api/teams', {
      headers: { Host: 'localhost', Authorization: 'Bearer zg_wrong' },
    });
    expect(res.status).toBe(401);
  });

  it('does not let a spoofed Host create or trigger an exec agent', async () => {
    const team = createTestTeam('spoofed-host');
    const existing = createTestAgent(team.id);
    const headers = { Host: 'localhost', 'Content-Type': 'application/json' };

    const create = await app.request(`/api/teams/${team.id}/agents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'spoofed', name: 'spoofed', runtime: 'exec', command: 'true' }),
    });
    expect(create.status).toBe(401);
    expect(getDb().select().from(agents).where(eq(agents.id, 'spoofed')).get()).toBeUndefined();

    for (const path of [`/api/teams/${team.id}/agents/${existing}/trigger`, `/api/report/trigger/${existing}`]) {
      const res = await app.request(path, { method: 'POST', headers });
      expect(res.status, path).toBe(401);
    }
    expect(getDb().select().from(agentRuns).where(eq(agentRuns.agentId, existing)).all()).toHaveLength(0);
  });

  it('rejects a cross-site text/plain POST to a local server', async () => {
    const res = await app.request('/api/teams', {
      method: 'POST',
      headers: { Host: '127.0.0.1:3200', Origin: 'https://site.devvela.test', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ name: 'x', slug: 'from-web' }),
    });
    expect(res.status).toBe(401);
    expect(getDb().select().from(teams).where(eq(teams.slug, 'from-web')).get()).toBeUndefined();
  });
});

describe('Local token', () => {
  it('is accepted as a Bearer token, whatever the Host', async () => {
    for (const host of ['localhost:3200', 'zoogent.devvela.test']) {
      const res = await app.request('/api/teams', {
        headers: { Host: host, Authorization: `Bearer ${getLocalToken()}` },
      });
      expect(res.status, host).toBe(200);
    }
  });

  it('is written to DATA_DIR readable only by the owner, replacing an old file', () => {
    writeFileSync(tokenFile(), 'stale', { mode: 0o644 });
    writeLocalTokenFile();
    expect(readFileSync(tokenFile(), 'utf-8')).toBe(getLocalToken());
    expect(statSync(tokenFile()).mode & 0o777).toBe(0o600);
    expect(readLocalToken()).toBe(getLocalToken());

    removeLocalTokenFile();
    expect(existsSync(tokenFile())).toBe(false);
    expect(readLocalToken()).toBe('');
  });

  it('is redacted from agent logs, like API keys', () => {
    const key = `zg_${'a1'.repeat(24)}`;
    const out = sanitizeLogs(`token=${getLocalToken()} key=${key} done`);
    expect(out).toBe('token=[REDACTED] key=[REDACTED] done');
  });

  it('is only sent to loopback URLs', () => {
    for (const url of ['http://localhost:3200', 'http://127.0.0.1:3200', 'http://[::1]:3200']) {
      expect(isLoopbackUrl(url), url).toBe(true);
    }
    for (const url of ['https://zoogent.devvela.test', 'http://localhost.devvela.test', 'http://localhost@devvela.test', 'nope']) {
      expect(isLoopbackUrl(url), url).toBe(false);
    }
  });
});

describe('Credentials given to spawned agents', () => {
  // The agent prints a hash, because the credential itself is redacted from logs.
  async function credentialHash(): Promise<string> {
    const team = createTestTeam(`spawn-${Date.now()}`);
    const id = createTestAgent(team.id, {
      command: process.execPath,
      args: ['-e', `console.log(require('node:crypto').createHash('sha256').update(process.env.ZOOGENT_API_KEY).digest('hex'))`],
    });
    const runId = await startAgent(id, 'manual');
    for (let i = 0; i < 100 && isRunning(id); i++) await new Promise(r => setTimeout(r, 50));
    const run = getDb().select().from(agentRuns).where(eq(agentRuns.id, runId!)).get();
    return (run?.stdout || '').trim();
  }
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');

  it('uses an API key from the DB, or the local token when there is none', async () => {
    const db = getDb();
    const saved = db.select().from(apiKeys).all();
    expect(await credentialHash()).toBe(sha(saved[0].key));

    db.delete(apiKeys).run();
    try {
      expect(await credentialHash()).toBe(sha(getLocalToken()));
    } finally {
      db.insert(apiKeys).values(saved).run();
    }
  });
});
