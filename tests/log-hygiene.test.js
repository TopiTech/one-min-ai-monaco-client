/**
 * The request logger must not emit one line per static asset: a single page
 * load pulls in >100 Monaco chunks, which buries the API lines and, with
 * LOG_TO_FILE, appends a file write per chunk.
 */
import { Logger, isStaticAssetRequest } from '../utils/logger.js';

describe('request logger static-asset filtering', () => {
  test('classifies asset URLs apart from application routes', () => {
    expect(isStaticAssetRequest('/vs/editor/editor.main.js')).toBe(true);
    expect(isStaticAssetRequest('/vs/editor/editor.main.js?v=1')).toBe(true);
    expect(isStaticAssetRequest('/vendor/marked.min.js')).toBe(true);
    expect(isStaticAssetRequest('/styles.css')).toBe(true);
    expect(isStaticAssetRequest('/favicon.ico')).toBe(true);
    expect(isStaticAssetRequest('/fonts/inter.woff2')).toBe(true);
    expect(isStaticAssetRequest('/editor.worker.js.map')).toBe(true);

    expect(isStaticAssetRequest('/')).toBe(false);
    expect(isStaticAssetRequest('/api/models')).toBe(false);
    expect(isStaticAssetRequest('/api/assets/proxy?key=a.png')).toBe(false);
    // An /api/ route is never treated as a static asset, even with a file-like
    // extension, so API traffic stays visible in the log.
    expect(isStaticAssetRequest('/api/fs/read?path=notes/readme.md')).toBe(false);
    expect(isStaticAssetRequest(undefined)).toBe(false);
  });

  test('skips the finish handler for assets but keeps it for API requests', () => {
    const logger = new Logger({ level: 'error', logToFile: false });

    const probe = (url) => {
      const events = [];
      const res = { statusCode: 200, on: (event) => events.push(event) };
      let nextCalled = false;
      logger.requestLogger()({ method: 'GET', originalUrl: url, ip: '127.0.0.1' }, res, () => {
        nextCalled = true;
      });
      return { nextCalled, events };
    };

    const asset = probe('/vs/editor/editor.main.js');
    expect(asset.nextCalled).toBe(true);
    expect(asset.events).toHaveLength(0);

    const api = probe('/api/models');
    expect(api.nextCalled).toBe(true);
    expect(api.events).toContain('finish');
  });

  test('handles null metadata without throwing and resets logDir in initLogger', async () => {
    const { initLogger } = await import('../utils/logger.js');
    const inst = new Logger({ level: 'error', logToFile: false });
    expect(() => inst._formatMessage('error', 'boom', null)).not.toThrow();

    const configured = initLogger({
      logLevel: 'info',
      logToFile: false,
      logFilePath: '/tmp/custom/test.log',
    });
    expect(configured.logFilePrefix).toBe('test-');
    const reset = initLogger({ logLevel: 'info', logToFile: false });
    expect(reset.logFilePrefix).toBe('app-');
  });
});
