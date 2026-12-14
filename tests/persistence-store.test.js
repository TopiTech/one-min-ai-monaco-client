/**
 * Persisted JSON stores (agent sessions, pending approvals) can be truncated or
 * hand-edited between runs. Loading must not treat that as "no data" and then
 * let the next writer replace the only recoverable copy.
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { quarantineCorruptFile, quarantineCorruptFileSync, readJsonStoreFile } from '../utils/fs-utils.js';

describe('persisted JSON store recovery', () => {
  let dir;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'json-store-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('reports a missing store without creating it', async () => {
    const file = path.join(dir, 'agent_sessions.json');
    const result = await readJsonStoreFile(file);
    expect(result).toMatchObject({ data: null, reason: 'missing' });
    await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('returns a parsed object store', async () => {
    const file = path.join(dir, 'pending_commands.json');
    await fs.writeFile(file, JSON.stringify({ token: { command: 'echo hi' } }), 'utf8');
    const result = await readJsonStoreFile(file);
    expect(result.reason).toBe('ok');
    expect(result.data).toEqual({ token: { command: 'echo hi' } });
  });

  test('quarantines an unparsable store so the bytes survive the next write', async () => {
    const file = path.join(dir, 'agent_sessions.json');
    const broken = '{"session-1": {"cwd": "C:/work"';
    await fs.writeFile(file, broken, 'utf8');

    const result = await readJsonStoreFile(file, { now: Date.UTC(2026, 0, 2, 3, 4, 5) });

    expect(result.reason).toBe('corrupt');
    expect(result.preservedAs).toBeTruthy();
    expect(result.preservedAs.startsWith(`${file}.corrupt-2026-01-02T03-04-05-000Z-`)).toBe(true);
    // The original path is free, so the debounced writer starts a new store.
    await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(result.preservedAs, 'utf8')).toBe(broken);
  });

  test('preserves valid JSON with the wrong root shape before replacing it', async () => {
    const file = path.join(dir, 'agent_sessions.json');
    for (const body of ['[]', 'null', '"text"', '42']) {
      await fs.writeFile(file, body, 'utf8');
      const result = await readJsonStoreFile(file, { now: Date.UTC(2026, 0, 2, 3, 4, 5) });
      expect(result).toMatchObject({ data: null, reason: 'malformed' });
      // The unusable bytes are kept next to the store and the original path is
      // freed for the next write, so a hand-edited file is never destroyed.
      expect(result.preservedAs).toBeTruthy();
      expect(await fs.readFile(result.preservedAs, 'utf8')).toBe(body);
      await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  test('reports read failures as errors instead of corrupting the store', async () => {
    const result = await readJsonStoreFile(dir);
    expect(result.reason).toBe('error');
    // Realm-independent check: the ESM module graph under jest's vm modules has
    // its own Error constructor, so instanceof is not a usable assertion here.
    expect(typeof result.error?.message).toBe('string');
    expect(result.error?.message.length).toBeGreaterThan(0);
    expect(result.error?.code).toBeTruthy();
    // The path still exists: a read error must never trigger a rename.
    await expect(fs.access(dir)).resolves.toBeUndefined();
  });

  test('quarantine reports null when the file cannot be moved', async () => {
    expect(await quarantineCorruptFile(path.join(dir, 'absent.json'))).toBeNull();
  });

  test('synchronous quarantine moves the store aside for sync readers', async () => {
    const file = path.join(dir, 'api_keys.json');
    await fs.writeFile(file, '{"1min":', 'utf8');

    const preservedAs = quarantineCorruptFileSync(file, { now: Date.UTC(2026, 5, 7) });

    expect(preservedAs.startsWith(`${file}.corrupt-2026-06-07T00-00-00-000Z-`)).toBe(true);
    expect(await fs.readFile(preservedAs, 'utf8')).toBe('{"1min":');
    expect(quarantineCorruptFileSync(file)).toBeNull();
  });

  test('refuses to read or quarantine symbolic link store files', async () => {
    const targetFile = path.join(dir, 'outside-secret.json');
    const linkFile = path.join(dir, 'agent_sessions.json');
    await fs.writeFile(targetFile, '{"secret": true}', 'utf8');

    let symlinkCreated = true;
    try {
      await fs.symlink(targetFile, linkFile);
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        symlinkCreated = false;
      } else {
        throw err;
      }
    }

    if (symlinkCreated) {
      const readRes = await readJsonStoreFile(linkFile);
      expect(readRes.reason).toBe('error');
      expect(readRes.data).toBeNull();
      expect(await quarantineCorruptFile(linkFile)).toBeNull();
      expect(quarantineCorruptFileSync(linkFile)).toBeNull();
      expect(await fs.readFile(targetFile, 'utf8')).toBe('{"secret": true}');
    }
  });
});
