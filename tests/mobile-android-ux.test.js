import fs from 'node:fs/promises';
import { jest } from '@jest/globals';

describe('Mobile UI/UX & Android Native Bridge', () => {
  describe('android-bridge.js', () => {
    const prevWindow = global.window;
    const prevDocument = global.document;
    const prevNavigator = global.navigator;

    afterEach(() => {
      jest.restoreAllMocks();
      jest.resetModules();
      if (prevWindow === undefined) delete global.window;
      else global.window = prevWindow;
      if (prevDocument === undefined) delete global.document;
      else global.document = prevDocument;
      if (prevNavigator === undefined) delete global.navigator;
      else global.navigator = prevNavigator;
    });

    function setupMockEnv(bridgeOverrides = {}) {
      const styleMap = new Map();
      const classSet = new Set();
      const docListeners = new Map();

      global.document = {
        documentElement: {
          dataset: { platform: 'android' },
          style: {
            setProperty: (k, v) => styleMap.set(k, v),
            getPropertyValue: (k) => styleMap.get(k) || '',
          },
          classList: {
            toggle: (name, force) => {
              const next = force === undefined ? !classSet.has(name) : Boolean(force);
              if (next) classSet.add(name);
              else classSet.delete(name);
              return next;
            },
            contains: (name) => classSet.has(name),
          },
        },
        body: { appendChild: jest.fn() },
        head: { contains: () => false, appendChild: jest.fn() },
        querySelector: () => null,
        getElementById: () => null,
        createElement: () => ({
          setAttribute: jest.fn(),
          appendChild: jest.fn(),
          addEventListener: jest.fn(),
          classList: { add: jest.fn(), remove: jest.fn(), contains: () => false },
          style: {},
          sheet: null,
        }),
        addEventListener: (type, fn) => {
          docListeners.set(type, fn);
        },
      };

      const bridge = {
        getAppInfo: jest.fn(() =>
          JSON.stringify({
            platform: 'android',
            versionName: '1.0',
            insetsTop: 24,
            insetsBottom: 16,
            insetsLeft: 0,
            insetsRight: 0,
            imeOpen: false,
          }),
        ),
        setSystemTheme: jest.fn(),
        hapticFeedback: jest.fn(),
        copyToClipboard: jest.fn(() => true),
        shareText: jest.fn(() => true),
        saveMediaBase64: jest.fn(() =>
          JSON.stringify({ ok: true, fileName: 'out.png', location: 'Pictures/1min AI/out.png' }),
        ),
        shareMediaBase64: jest.fn(() => JSON.stringify({ ok: true })),
        consumePendingAction: jest.fn(() => ''),
        readSharedFileChunk: jest.fn(() => ''),
        releaseSharedFile: jest.fn(),
        ...bridgeOverrides,
      };

      global.window = {
        OneMinAndroid: bridge,
        innerWidth: 390,
        innerHeight: 844,
        addEventListener: jest.fn(),
      };

      return { styleMap, classSet, bridge };
    }

    test('applies Android safe-area insets and IME state and routes back handler', async () => {
      const { styleMap, classSet } = setupMockEnv();
      const { initAndroidIntegration } = await import('../public/js/android-bridge.js');

      const onBackRequest = jest.fn(() => true);
      initAndroidIntegration({ onBackRequest });

      expect(styleMap.get('--android-inset-top')).toBe('24px');
      expect(styleMap.get('--android-inset-bottom')).toBe('16px');
      expect(classSet.has('ime-open')).toBe(false);

      global.window.__updateAndroidInsets(32, 0, 0, 0, true);
      expect(styleMap.get('--android-inset-top')).toBe('32px');
      expect(styleMap.get('--android-inset-bottom')).toBe('0px');
      expect(classSet.has('ime-open')).toBe(true);

      expect(global.window.__handleAndroidBack()).toBe(true);
      expect(onBackRequest).toHaveBeenCalledTimes(1);
    });

    test('consumes pending Android share action with text and chunked files', async () => {
      const rawBytes = Buffer.from('hello-shared-image');
      const chunkB64 = rawBytes.toString('base64');
      const { bridge } = setupMockEnv({
        consumePendingAction: jest.fn(() =>
          JSON.stringify({
            view: 'chat',
            shareText: 'https://example.com/article',
            shareSubject: 'Example Article',
            shareFiles: [{ id: 'f-1', name: 'photo.png', mimeType: 'image/png', size: rawBytes.length }],
          }),
        ),
        readSharedFileChunk: jest.fn((id, offset) => (offset === 0 ? chunkB64 : '')),
      });

      const { initAndroidIntegration } = await import('../public/js/android-bridge.js');
      const onAction = jest.fn();
      initAndroidIntegration({ onAction });

      expect(onAction).toHaveBeenCalledTimes(1);
      const action = onAction.mock.calls[0][0];
      expect(action.view).toBe('chat');
      expect(action.shareText).toBe('https://example.com/article');
      expect(action.shareSubject).toBe('Example Article');
      expect(action.files).toHaveLength(1);
      expect(action.files[0].name).toBe('photo.png');
      expect(action.files[0].type).toBe('image/png');
      expect(bridge.releaseSharedFile).toHaveBeenCalledWith('f-1');
    });

    test('copyTextSmart and shareTextSmart delegate to OneMinAndroid bridge', async () => {
      const { bridge } = setupMockEnv();
      const { copyTextSmart, shareTextSmart } = await import('../public/js/android-bridge.js');

      expect(await copyTextSmart('sample text')).toBe(true);
      expect(bridge.copyToClipboard).toHaveBeenCalledWith('sample text');
      expect(bridge.hapticFeedback).toHaveBeenCalledWith('light');

      expect(await shareTextSmart('AI Reply', 'Hello world')).toBe(true);
      expect(bridge.shareText).toHaveBeenCalledWith('AI Reply', 'Hello world');
    });
  });

  describe('Android Manifest, Shortcuts, and Responsive HTML', () => {
    test('AndroidManifest configures adjustResize, SEND/SEND_MULTIPLE filters, and app shortcuts', async () => {
      const [manifest, shortcuts, strings] = await Promise.all([
        fs.readFile(new URL('../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8'),
        fs.readFile(new URL('../android/app/src/main/res/xml/shortcuts.xml', import.meta.url), 'utf8'),
        fs.readFile(new URL('../android/app/src/main/res/values/strings.xml', import.meta.url), 'utf8'),
      ]);

      expect(manifest).toContain('android:windowSoftInputMode="adjustResize"');
      expect(manifest).toContain('android.intent.action.SEND');
      expect(manifest).toContain('android.intent.action.SEND_MULTIPLE');
      expect(manifest).toContain('android.app.shortcuts');
      expect(shortcuts).toContain('shortcutId="new_chat"');
      expect(shortcuts).toContain('shortcutId="media_studio"');
      expect(shortcuts).toContain('shortcutId="settings"');
      expect(strings).toContain('shortcut_new_chat_short');
    });

    test('index.html exposes mobile drawers, tabs, lightbox, and Android info box without inline styles', async () => {
      const html = await fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8');
      expect(html).toContain('id="topbarThemeToggle"');
      expect(html).toContain('id="chatDrawerOpenBtn"');
      expect(html).toContain('id="chatSideCard"');
      expect(html).toContain('id="chatHistoryList"');
      expect(html).toContain('id="chatEmptyState"');
      expect(html).toContain('id="studioMobilePaneTabs"');
      expect(html).toContain('id="mobileIdeTabs"');
      expect(html).toContain('id="mediaLightboxModal"');
      expect(html).toContain('id="androidAppInfoBox"');
      expect(html).not.toMatch(/\sstyle="[^"]*"/);
    });

    test('mobile loader restarts stageTimer on retry and MainActivity hardens URL, lifecycle, and share I/O', async () => {
      const [loaderHtml, mainActivity] = await Promise.all([
        fs.readFile(new URL('../mobile/loader/index.html', import.meta.url), 'utf8'),
        fs.readFile(
          new URL('../android/app/src/main/java/com/topitech/oneminai/MainActivity.java', import.meta.url),
          'utf8',
        ),
      ]);

      expect(loaderHtml).toContain('function startStageTimer()');
      expect(loaderHtml).toContain('function stopStageTimer()');
      expect(loaderHtml).toMatch(/retryBtn\.addEventListener\('click'[\s\S]*startStageTimer\(\)/);

      expect(mainActivity).not.toContain('url.startsWith("https://localhost")');
      expect(mainActivity).toContain('Uri parsed = Uri.parse(url)');
      expect(mainActivity).toContain('shareExecutor.execute');
      expect(mainActivity).toContain('new File(shareDir, UUID.randomUUID().toString())');
      expect(mainActivity).toContain('new RandomAccessFile(staged.file, "r")');
      expect(mainActivity).toContain('.commit()');
      expect(mainActivity).toContain('shareExecutor.shutdownNow()');
      expect(mainActivity).toContain('webViewPageLoaded');
      expect(mainActivity).toContain('notifyWhenReady || webViewPageLoaded.get()');
      expect(mainActivity).toContain('MAX_MEDIA_BASE64_BYTES');
      expect(mainActivity).toContain('conn.setInstanceFollowRedirects(false)');
    });

    test('android build and vendor copy scripts harden Windows launcher and atomic writes', async () => {
      const [androidBuildSrc, copyVendorSrc, syncSpecsSrc] = await Promise.all([
        fs.readFile(new URL('../scripts/android-build.js', import.meta.url), 'utf8'),
        fs.readFile(new URL('../scripts/copy-vendor.js', import.meta.url), 'utf8'),
        fs.readFile(new URL('../scripts/sync-image-specs.js', import.meta.url), 'utf8'),
      ]);

      expect(androidBuildSrc).toMatch(/spawnSync\([^)]*'\.\\\\gradlew\.bat'/);
      expect(copyVendorSrc).toContain('renameSync');
      expect(copyVendorSrc).toContain('unlinkSync');
      expect(syncSpecsSrc).toMatch(
        /try\s*\{[\s\S]*await fs\.writeFile\(tmpOutPath[\s\S]*await (?:fs\.rename|renameWithRetry)\(tmpOutPath,\s*OUT_PATH\)[\s\S]*\}\s*finally\s*\{[\s\S]*unlink\(tmpOutPath\)/,
      );
      expect(androidBuildSrc).toContain('process.argv.slice(2)');
    });

    test('Unit 6 Android hardening: loopback CSRF headers, back history guard, scoped FileProvider paths, MediaStore cleanup, and share TTL pruning', async () => {
      const [mainActivity, filePathsXml] = await Promise.all([
        fs.readFile(
          new URL('../android/app/src/main/java/com/topitech/oneminai/MainActivity.java', import.meta.url),
          'utf8',
        ),
        fs.readFile(new URL('../android/app/src/main/res/xml/file_paths.xml', import.meta.url), 'utf8'),
      ]);

      expect(mainActivity).toContain('conn.setRequestProperty("Referer", BFF_ROOT_URL)');
      expect(mainActivity).toContain('conn.setRequestProperty("Sec-Fetch-Site", "same-origin")');
      expect(mainActivity).toContain('clearedLoaderHistory.compareAndSet(false, true)');
      expect(mainActivity).toContain('webView.clearHistory()');
      expect(mainActivity).toContain('canGoBackToTrustedBff(webView)');
      expect(mainActivity).toContain('shareIntent.setClipData(ClipData.newRawUri("", contentUri))');
      expect(mainActivity).toContain('chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)');
      expect(mainActivity).toContain('pruneExpiredSharedDirs(shareDir)');
      expect(mainActivity).toContain('catch (Exception e)');
      expect(filePathsXml).toContain('path="shared/"');
      expect(filePathsXml).not.toContain('<external-path');
      expect(filePathsXml).not.toContain('path="."');
    });

    test('Android MainActivity share URI scheme validation, downloadExecutor lifecycle, Activity guard, and build script safety', async () => {
      const [mainActivity, copyMonacoSrc, copyVendorSrc] = await Promise.all([
        fs.readFile(
          new URL('../android/app/src/main/java/com/topitech/oneminai/MainActivity.java', import.meta.url),
          'utf8',
        ),
        fs.readFile(new URL('../scripts/copy-monaco.js', import.meta.url), 'utf8'),
        fs.readFile(new URL('../scripts/copy-vendor.js', import.meta.url), 'utf8'),
      ]);

      expect(mainActivity).toContain('isAllowedShareUriScheme(Uri uri)');
      expect(mainActivity).toContain('ContentResolver.SCHEME_CONTENT.equalsIgnoreCase(scheme)');
      expect(mainActivity).toContain('ContentResolver.SCHEME_ANDROID_RESOURCE.equalsIgnoreCase(scheme)');
      expect(mainActivity).toContain('ExecutorService downloadExecutor = Executors.newFixedThreadPool(');
      expect(mainActivity).toContain('downloadExecutor.shutdownNow()');
      expect(mainActivity).toContain(
        'private void launchShareChooser(Intent shareIntent, String chooserTitle)',
      );
      expect(mainActivity).toContain('catch (ActivityNotFoundException');
      expect(mainActivity).toContain('if (isDestroyed() || isFinishing())');

      expect(copyMonacoSrc).toContain('.vs-old-${process.pid}');
      expect(copyMonacoSrc).toContain('renameWithRetry(dest, backup)');
      expect(copyMonacoSrc).toContain('renameWithRetry(backup, dest)');
      expect(copyVendorSrc).toContain('function renameWithRetry(');
      expect(copyVendorSrc).toContain("'EPERM'");
      expect(copyVendorSrc).toContain("'EBUSY'");
    });

    test('ExampleInstrumentedTest matches applicationId and downloadLoopbackFile enforces early Content-Length cap', async () => {
      const [buildGradle, instrumentedTest, mainActivity] = await Promise.all([
        fs.readFile(new URL('../android/app/build.gradle', import.meta.url), 'utf8'),
        fs.readFile(
          new URL(
            '../android/app/src/androidTest/java/com/getcapacitor/myapp/ExampleInstrumentedTest.java',
            import.meta.url,
          ),
          'utf8',
        ),
        fs.readFile(
          new URL('../android/app/src/main/java/com/topitech/oneminai/MainActivity.java', import.meta.url),
          'utf8',
        ),
      ]);

      expect(buildGradle).toContain('applicationId "com.topitech.oneminai"');
      expect(instrumentedTest).toContain(
        'assertEquals("com.topitech.oneminai", appContext.getPackageName())',
      );
      expect(mainActivity).toContain('long contentLength = conn.getContentLengthLong()');
      expect(mainActivity).toContain('File outFile = resolveUniqueTargetFile(targetDir, safeName)');
      expect(mainActivity).toContain('return new SaveResult(outFile.getName(), outFile.getAbsolutePath())');
    });
  });
});
