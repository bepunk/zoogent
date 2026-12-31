import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * Local token: lets processes on the same machine (local MCP, spawned agents) call the API
 * without a key from Settings. It proves access to DATA_DIR, which a network client does not
 * have. Never infer "local" from the request itself: the Host header is chosen by the client,
 * and behind a reverse proxy every socket address looks local.
 *
 * The server generates a new token on every start and keeps it in memory. The file is only
 * how other local processes learn it.
 */

const TOKEN = `zg_local_${randomBytes(32).toString('hex')}`;

function tokenPath(): string {
  return resolve(process.env.DATA_DIR || './data', '.local-token');
}

/** Server side: the token this process accepts. */
export function getLocalToken(): string {
  return TOKEN;
}

/** Server side: publish the token for local processes. Call once the port is bound. */
export function writeLocalTokenFile(): void {
  const path = tokenPath();
  mkdirSync(dirname(path), { recursive: true });
  // `mode` applies only when the file is created, so drop any old file first.
  rmSync(path, { force: true });
  writeFileSync(path, TOKEN, { mode: 0o600, flag: 'wx' });
}

/** Server side: remove the file on shutdown. */
export function removeLocalTokenFile(): void {
  rmSync(tokenPath(), { force: true });
}

/** Client side (MCP): read the running server's token. Empty string if there is none. */
export function readLocalToken(): string {
  try {
    return readFileSync(tokenPath(), 'utf-8').trim();
  } catch {
    return '';
  }
}

/** True if the URL points at this machine. The local token is never sent anywhere else. */
export function isLoopbackUrl(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}
