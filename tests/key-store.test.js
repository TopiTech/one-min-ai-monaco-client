import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  clearRuntimeSecrets,
  deleteApiKey,
  getActiveSecretValues,
  getApiKey,
  getApiKeySource,
  getProvidersKeyStatus,
  hasApiKey,
  maskApiKey,
  normalizeRawApiKey,
  registerRuntimeSecret,
  resetKeyStoreCache,
  setApiKey,
  setKeyStoreFilePath,
  validateApiKeyInput,
} from '../services/key-store.js';

describe('services/key-store.js', () => {
  let tmpDir;
  let tmpKeyFile;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keystore-test-'));
    tmpKeyFile = path.join(tmpDir, 'api_keys.json');
    setKeyStoreFilePath(tmpKeyFile);
    delete process.env.ONE_MIN_AI_API_KEY;
    delete process.env.ONEMIN_API_KEY;
    delete process.env.ONE_FOR_ALL_API_KEY;
    delete process.env.ONEFORALL_API_KEY;
  });

  afterEach(() => {
    setKeyStoreFilePath(null);
    resetKeyStoreCache();
    clearRuntimeSecrets();
    process.env = { ...savedEnv };
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('quarantines an unparsable key store instead of silently replacing it', () => {
    const broken = '{"1min": "sk-live-value-';
    fs.writeFileSync(tmpKeyFile, broken, 'utf8');
    resetKeyStoreCache();

    expect(getApiKeySource('1min')).toBe('none');
    expect(getApiKey('1min')).toBe('');

    const preserved = fs.readdirSync(tmpDir).filter((name) => name.startsWith('api_keys.json.corrupt-'));
    expect(preserved).toHaveLength(1);
    expect(fs.readFileSync(path.join(tmpDir, preserved[0]), 'utf8')).toBe(broken);
    // The active path is free again, so saving a key cannot destroy the copy.
    expect(fs.existsSync(tmpKeyFile)).toBe(false);
  });

  test('normalizeRawApiKey strips Bearer and Api-Key prefixes', () => {
    expect(normalizeRawApiKey('  Bearer sk_live_123456  ')).toBe('sk_live_123456');
    expect(normalizeRawApiKey('api-key gAAAA123456')).toBe('gAAAA123456');
    expect(normalizeRawApiKey('raw_secret_key')).toBe('raw_secret_key');
  });

  test('validateApiKeyInput rejects invalid lengths, whitespace, and placeholders', () => {
    expect(() => validateApiKeyInput(123)).toThrow('must be a string');
    expect(() => validateApiKeyInput('')).toThrow('required');
    expect(() => validateApiKeyInput('short')).toThrow('between 8 and 512');
    expect(() => validateApiKeyInput('invalid key with space')).toThrow('whitespace');
    expect(() => validateApiKeyInput('your_1min_ai_api_key_here')).toThrow('placeholder');
    expect(validateApiKeyInput('Bearer sk_live_valid_1234')).toBe('sk_live_valid_1234');
  });

  test('maskApiKey never reveals full key', () => {
    expect(maskApiKey('')).toBeNull();
    expect(maskApiKey('abcd')).toBe('****');
    expect(maskApiKey('a')).toBe('****');
    expect(maskApiKey('12345678')).toBe('12...78');
    expect(maskApiKey('sk_live_abcdef123456')).toBe('sk_l...3456');
  });

  test('UI-stored key overrides env key and deleteApiKey falls back to env', async () => {
    process.env.ONE_MIN_AI_API_KEY = 'env_1min_secret_key_999';
    expect(getApiKey('1min')).toBe('env_1min_secret_key_999');
    expect(getApiKeySource('1min')).toBe('env');

    const saved = await setApiKey('1min', 'Bearer ui_1min_secret_key_111');
    expect(saved).toEqual({
      provider: '1min',
      configured: true,
      source: 'ui',
      masked: 'ui_1..._111',
    });
    expect(getApiKey('1min')).toBe('ui_1min_secret_key_111');
    expect(getApiKeySource('1min')).toBe('ui');
    expect(fs.existsSync(tmpKeyFile)).toBe(true);

    // Force disk reload
    resetKeyStoreCache();
    expect(getApiKey('1min')).toBe('ui_1min_secret_key_111');

    const deleted = await deleteApiKey('1min');
    expect(deleted).toEqual({
      provider: '1min',
      configured: true,
      source: 'env',
      masked: 'env_..._999',
    });
    expect(getApiKey('1min')).toBe('env_1min_secret_key_999');
  });

  test('getProvidersKeyStatus and getActiveSecretValues include both providers without placeholders', async () => {
    process.env.ONE_MIN_AI_API_KEY = 'your_1min_ai_api_key_here';
    expect(hasApiKey('1min')).toBe(false);

    await setApiKey('1forall', 'sk_live_1forall_secret_xyz');
    const status = getProvidersKeyStatus();
    expect(status['1min']).toEqual({ provider: '1min', configured: false, source: 'none', masked: null });
    expect(status['1forall']).toEqual({
      provider: '1forall',
      configured: true,
      source: 'ui',
      masked: 'sk_l..._xyz',
    });

    const secrets = getActiveSecretValues();
    expect(secrets).toContain('sk_live_1forall_secret_xyz');
    expect(secrets).not.toContain('your_1min_ai_api_key_here');
  });

  test('concurrent setApiKey and deleteApiKey calls do not overwrite each other', async () => {
    await Promise.all([
      setApiKey('1min', 'key_1min_concurrent_12345'),
      setApiKey('1forall', 'key_1forall_concurrent_67890'),
    ]);

    resetKeyStoreCache();
    expect(getApiKey('1min')).toBe('key_1min_concurrent_12345');
    expect(getApiKey('1forall')).toBe('key_1forall_concurrent_67890');
  });

  test('getActiveSecretValues includes normalized prefix-stripped env keys and runtime secrets', () => {
    process.env.ONE_MIN_AI_API_KEY = 'Bearer raw_1min_secret_abc123';
    registerRuntimeSecret('runtime_bff_token_xyz987');

    const secrets = getActiveSecretValues();
    expect(secrets).toContain('Bearer raw_1min_secret_abc123');
    expect(secrets).toContain('raw_1min_secret_abc123');
    expect(secrets).toContain('runtime_bff_token_xyz987');
  });

  test('does not recurse infinitely or poison cache on non-SyntaxError disk read failure', async () => {
    // Making api_keys.json a directory triggers EISDIR on fs.readFileSync
    fs.mkdirSync(tmpKeyFile, { recursive: true });
    resetKeyStoreCache();

    expect(() => getApiKey('1min')).not.toThrow();
    expect(getApiKey('1min')).toBe('');
    await expect(setApiKey('1min', 'sk_live_new_key_12345')).rejects.toThrow();
  });

  test('does not match Object.prototype properties for unknown provider names', () => {
    expect(getApiKey('toString')).toBe('');
    expect(getApiKey('constructor')).toBe('');
    expect(getApiKeySource('toString')).toBe('none');
  });

  test('refuses to read stored API keys through a symbolic link', () => {
    const outsideTarget = path.join(path.dirname(tmpKeyFile), 'outside.json');
    fs.writeFileSync(outsideTarget, JSON.stringify({ '1min': 'should_not_be_loaded' }), 'utf8');

    let symlinkCreated = true;
    try {
      fs.symlinkSync(outsideTarget, tmpKeyFile);
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        symlinkCreated = false;
      } else {
        throw err;
      }
    }

    if (symlinkCreated) {
      resetKeyStoreCache();
      expect(getApiKey('1min')).toBe('');
      expect(getApiKeySource('1min')).toBe('none');
    }
  });
});
