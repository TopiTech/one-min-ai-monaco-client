package com.topitech.oneminai;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.URLUtil;
import android.webkit.WebBackForwardList;
import android.webkit.WebHistoryItem;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private enum NodeState {
        NOT_STARTED,
        STARTING,
        READY,
        EXITED,
    }

    private static final class StagedShareFile {

        final String id;
        final File file;
        final String name;
        final String mimeType;
        final long size;

        StagedShareFile(String id, File file, String name, String mimeType, long size) {
            this.id = id;
            this.file = file;
            this.name = name;
            this.mimeType = mimeType;
            this.size = size;
        }
    }

    private static final String TAG = "OneMinAiMainActivity";
    private static final String PREFS_NAME = "nodejs_mobile_prefs";
    private static final String PREF_LAST_UPDATE_TIME = "last_update_time";
    private static final String ASSET_NODE_DIR = "nodejs-project";
    // `.mimocode` is kept only so the Node app can migrate existing data on
    // upgrade; the app itself stores everything under `.onemin-ai`.
    private static final String[] PRESERVED_DATA_DIRS = { ".onemin-ai", ".mimocode" };
    private static final int BFF_PORT = 38517;
    private static final String BFF_ROOT_URL = "http://127.0.0.1:" + BFF_PORT + "/";
    private static final String BFF_HEALTH_URL = BFF_ROOT_URL + "api/health";
    private static final long HEALTH_TIMEOUT_MS = 30_000L;
    private static final long HEALTH_POLL_INTERVAL_MS = 250L;
    private static final long BACK_EXIT_WINDOW_MS = 2000L;
    private static final long MAX_SHARED_FILE_BYTES = 25L * 1024L * 1024L;
    private static final long MAX_MEDIA_BASE64_BYTES = 50L * 1024L * 1024L;
    private static final long SHARED_CACHE_TTL_MS = 15L * 60L * 1000L;

    // node::Start() relies on process-wide V8 singletons that cannot be restarted cleanly once exited.
    private static final AtomicReference<NodeState> nodeState = new AtomicReference<>(NodeState.NOT_STARTED);
    private static volatile int nodeExitCode = 0;

    private final AtomicBoolean webViewListenerRegistered = new AtomicBoolean(false);
    private final AtomicBoolean webViewConfigured = new AtomicBoolean(false);
    private final AtomicBoolean webViewPageLoaded = new AtomicBoolean(false);
    private final AtomicBoolean clearedLoaderHistory = new AtomicBoolean(false);
    private final AtomicBoolean healthWaitInFlight = new AtomicBoolean(false);
    private final AtomicReference<JSONObject> pendingActionRef = new AtomicReference<>(null);
    private final Map<String, StagedShareFile> stagedShareFiles = new ConcurrentHashMap<>();
    private final ExecutorService shareExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService downloadExecutor = Executors.newFixedThreadPool(2);
    private final AtomicLong incomingIntentSeq = new AtomicLong(0L);

    private volatile String pendingStartupError = null;
    private volatile String currentPageUrl = null;
    private volatile long lastBackPressedAt = 0L;

    private volatile int lastInsetTopDp = 0;
    private volatile int lastInsetBottomDp = 0;
    private volatile int lastInsetLeftDp = 0;
    private volatile int lastInsetRightDp = 0;
    private volatile boolean lastImeVisible = false;

    static {
        System.loadLibrary("native-lib");
        System.loadLibrary("node");
    }

    private static native int startNodeWithArguments(
        String[] arguments,
        String nodeProjectDir,
        String cacheDir,
        String workspaceDir
    );

    private static void startNodeRuntimeThread(
        final String serverJsPath,
        final String nodeProjectPath,
        final String cacheDirPath,
        final String workspacePath
    ) {
        Thread nodeThread = new Thread(
            () -> {
                try {
                    nodeExitCode = startNodeWithArguments(
                        new String[] { "node", serverJsPath },
                        nodeProjectPath,
                        cacheDirPath,
                        workspacePath
                    );
                } catch (Throwable t) {
                    nodeExitCode = -1;
                    Log.e(TAG, "Node.js runtime crashed", t);
                } finally {
                    nodeState.set(NodeState.EXITED);
                    Log.w(TAG, "Node.js exited with code: " + nodeExitCode);
                }
            },
            "nodejs-runtime"
        );
        nodeThread.start();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        shareExecutor.execute(this::cleanupSharedTempDirs);
        setupEdgeToEdgeAndInsets();
        setupBackPressHandler();
        configureWebViewDefaults();
        registerWebViewListener();
        handleIncomingIntent(getIntent(), false);
        ensureNodeServerAndNavigate();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent, true);
    }

    @Override
    public void onDestroy() {
        shareExecutor.shutdownNow();
        downloadExecutor.shutdownNow();
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    private void setupEdgeToEdgeAndInsets() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        boolean systemDark =
            (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES;
        applySystemBarsTheme(systemDark);

        View contentRoot = findViewById(android.R.id.content);
        if (contentRoot == null) {
            return;
        }
        ViewCompat.setOnApplyWindowInsetsListener(contentRoot, (view, windowInsets) -> {
            Insets sysInsets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            boolean imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime());

            float density = getResources().getDisplayMetrics().density;
            if (density <= 0f) {
                density = 1f;
            }

            lastInsetTopDp = Math.round(sysInsets.top / density);
            lastInsetBottomDp = imeVisible ? 0 : Math.round(sysInsets.bottom / density);
            lastInsetLeftDp = Math.round(sysInsets.left / density);
            lastInsetRightDp = Math.round(sysInsets.right / density);
            lastImeVisible = imeVisible;

            // Capacitor's SystemBars plugin already pads the decor view by the IME
            // height and forwards the safe-area insets to the WebView. Adding the
            // IME height here as well shrank the WebView twice, which showed up as
            // a blank band between the app content and the keyboard.
            deliverInsetsToWebView();
            return windowInsets;
        });
        ViewCompat.requestApplyInsets(contentRoot);
    }

    @SuppressWarnings("deprecation")
    private void applySystemBarsTheme(boolean isDark) {
        if (isDestroyed() || isFinishing()) {
            return;
        }
        int barColor = isDark ? Color.parseColor("#07090e") : Color.parseColor("#eaeef5");
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            getWindow().setStatusBarColor(barColor);
            getWindow().setNavigationBarColor(barColor);
        }
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(
            getWindow(),
            getWindow().getDecorView()
        );
        if (controller != null) {
            controller.setAppearanceLightStatusBars(!isDark);
            controller.setAppearanceLightNavigationBars(!isDark);
        }
    }

    private void deliverInsetsToWebView() {
        Bridge bridge = getBridge();
        if (bridge == null) {
            return;
        }
        WebView webView = bridge.getWebView();
        if (webView == null) {
            return;
        }
        String js = String.format(
            Locale.US,
            "window.__updateAndroidInsets && window.__updateAndroidInsets(%d, %d, %d, %d, %s);",
            lastInsetTopDp,
            lastInsetBottomDp,
            lastInsetLeftDp,
            lastInsetRightDp,
            lastImeVisible ? "true" : "false"
        );
        webView.post(() -> webView.evaluateJavascript(js, null));
    }

    private void setupBackPressHandler() {
        getOnBackPressedDispatcher()
            .addCallback(
                this,
                new OnBackPressedCallback(true) {
                    @Override
                    public void handleOnBackPressed() {
                        Bridge bridge = getBridge();
                        WebView webView = bridge != null ? bridge.getWebView() : null;
                        if (webView != null && isTrustedBffUrl(currentPageUrl)) {
                            webView.evaluateJavascript(
                                "window.__handleAndroidBack ? Boolean(window.__handleAndroidBack()) : false;",
                                result -> {
                                    if (isDestroyed() || isFinishing()) {
                                        return;
                                    }
                                    if ("true".equals(result)) {
                                        return;
                                    }
                                    if (canGoBackToTrustedBff(webView)) {
                                        webView.goBack();
                                        return;
                                    }
                                    handleRootBackExit();
                                }
                            );
                            return;
                        }
                        if (canGoBackToTrustedBff(webView)) {
                            webView.goBack();
                            return;
                        }
                        handleRootBackExit();
                    }
                }
            );
    }

    private boolean canGoBackToTrustedBff(WebView webView) {
        if (webView == null || !webView.canGoBack()) {
            return false;
        }
        WebBackForwardList history = webView.copyBackForwardList();
        if (history == null) {
            return false;
        }
        int prevIndex = history.getCurrentIndex() - 1;
        if (prevIndex < 0) {
            return false;
        }
        WebHistoryItem prevItem = history.getItemAtIndex(prevIndex);
        return prevItem != null && isTrustedBffUrl(prevItem.getUrl());
    }

    private void handleRootBackExit() {
        long now = System.currentTimeMillis();
        if (now - lastBackPressedAt <= BACK_EXIT_WINDOW_MS) {
            finish();
            return;
        }
        lastBackPressedAt = now;
        Toast.makeText(this, "もう一度戻るとアプリを終了します", Toast.LENGTH_SHORT).show();
    }

    private void configureWebViewDefaults() {
        Bridge bridge = getBridge();
        if (bridge == null) {
            return;
        }
        WebView webView = bridge.getWebView();
        if (webView == null || !webViewConfigured.compareAndSet(false, true)) {
            return;
        }

        webView.addJavascriptInterface(new OneMinAndroidBridge(), "OneMinAndroid");
        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (!isTrustedBffUrl(url)) {
                Log.w(TAG, "Blocked WebView download from untrusted origin");
                return;
            }
            final String cookies = CookieManager.getInstance().getCookie(url);
            downloadExecutor.execute(() -> downloadLoopbackFile(url, cookies, contentDisposition, mimeType));
        });
    }

    private void downloadLoopbackFile(
        String urlStr,
        String cookies,
        String contentDisposition,
        String mimeType
    ) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(15_000);
            conn.setReadTimeout(60_000);
            conn.setRequestProperty("Referer", BFF_ROOT_URL);
            conn.setRequestProperty("Sec-Fetch-Site", "same-origin");
            if (cookies != null && !cookies.isEmpty()) {
                conn.setRequestProperty("Cookie", cookies);
            }
            int status = conn.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) {
                throw new IOException("HTTP " + status);
            }
            long contentLength = conn.getContentLengthLong();
            if (contentLength > 50L * 1024L * 1024L) {
                throw new IOException("Download exceeds 50MB limit");
            }
            String resolvedMime = conn.getContentType();
            if (resolvedMime == null || resolvedMime.isEmpty()) {
                resolvedMime = mimeType != null && !mimeType.isEmpty() ? mimeType : "application/octet-stream";
            }
            int semi = resolvedMime.indexOf(';');
            if (semi > 0) {
                resolvedMime = resolvedMime.substring(0, semi).trim();
            }
            String fileName = URLUtil.guessFileName(urlStr, contentDisposition, resolvedMime);
            byte[] bytes;
            try (InputStream in = conn.getInputStream()) {
                bytes = readStreamBounded(in, 50L * 1024L * 1024L);
            }
            SaveResult saved = saveBytesToDeviceStorage(bytes, resolvedMime, fileName);
            runOnUiThread(() -> {
                if (isDestroyed() || isFinishing()) {
                    return;
                }
                Toast.makeText(
                    MainActivity.this,
                    "保存しました: " + saved.fileName,
                    Toast.LENGTH_SHORT
                ).show();
            });
        } catch (Exception e) {
            Log.e(TAG, "Download failed", e);
            runOnUiThread(() -> {
                if (isDestroyed() || isFinishing()) {
                    return;
                }
                Toast.makeText(
                    MainActivity.this,
                    "保存に失敗しました: " + e.getMessage(),
                    Toast.LENGTH_LONG
                ).show();
            });
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private void registerWebViewListener() {
        Bridge bridge = getBridge();
        if (bridge == null || !webViewListenerRegistered.compareAndSet(false, true)) {
            return;
        }
        configureWebViewDefaults();
        bridge.addWebViewListener(
            new WebViewListener() {
                @Override
                public void onPageStarted(WebView webView) {
                    webViewPageLoaded.set(false);
                    if (webView != null) {
                        currentPageUrl = webView.getUrl();
                    }
                }

                @Override
                public void onPageLoaded(WebView webView) {
                    if (webView != null) {
                        currentPageUrl = webView.getUrl();
                    }
                    deliverInsetsToWebView();
                    if (isTrustedBffUrl(currentPageUrl)) {
                        if (webView != null && clearedLoaderHistory.compareAndSet(false, true)) {
                            webView.clearHistory();
                        }
                        webViewPageLoaded.set(true);
                        notifyWebViewActionAvailable();
                    }
                    String err = pendingStartupError;
                    if (err != null && webView != null) {
                        deliverStartupErrorToWebView(webView, err);
                    }
                }
            }
        );
    }

    private void ensureNodeServerAndNavigate() {
        registerWebViewListener();
        NodeState currentState = nodeState.get();
        if (currentState == NodeState.READY) {
            navigateToBff();
            return;
        }
        if (currentState == NodeState.EXITED) {
            showStartupError("Local Node.js BFF exited prematurely (code " + nodeExitCode + ")");
            return;
        }

        if (nodeState.compareAndSet(NodeState.NOT_STARTED, NodeState.STARTING)) {
            Thread bootstrapThread = new Thread(
                () -> {
                    boolean nodeStarted = false;
                    try {
                        File nodeProjectDir = new File(getFilesDir(), ASSET_NODE_DIR);
                        File workspaceDir = new File(getFilesDir(), "workspace");
                        if (!workspaceDir.exists() && !workspaceDir.mkdirs()) {
                            throw new IOException("Failed to create workspace dir: " + workspaceDir);
                        }

                        syncNodeProjectAssetsIfNeeded(nodeProjectDir);

                        File serverJs = new File(nodeProjectDir, "server.js");
                        if (!serverJs.exists()) {
                            throw new IOException("Missing server.js in " + nodeProjectDir);
                        }

                        nodeExitCode = 0;

                        final String serverJsPath = serverJs.getAbsolutePath();
                        final String nodeProjectPath = nodeProjectDir.getAbsolutePath();
                        final String cacheDirPath = getCacheDir().getAbsolutePath();
                        final String workspacePath = workspaceDir.getAbsolutePath();
                        startNodeRuntimeThread(serverJsPath, nodeProjectPath, cacheDirPath, workspacePath);
                        nodeStarted = true;

                        waitForBffAndNavigate();
                    } catch (Exception e) {
                        Log.e(TAG, "Failed to bootstrap local Node.js BFF", e);
                        if (!nodeStarted) {
                            nodeState.compareAndSet(NodeState.STARTING, NodeState.NOT_STARTED);
                        }
                        showStartupError(e.getMessage());
                    }
                },
                "nodejs-bootstrap"
            );
            bootstrapThread.start();
        } else {
            if (!healthWaitInFlight.compareAndSet(false, true)) {
                return;
            }
            Thread waitThread = new Thread(
                () -> {
                    try {
                        waitForBffAndNavigate();
                    } catch (Exception e) {
                        Log.e(TAG, "Failed waiting for local Node.js BFF", e);
                        showStartupError(e.getMessage());
                    } finally {
                        healthWaitInFlight.set(false);
                    }
                },
                "nodejs-health-wait"
            );
            waitThread.start();
        }
    }

    private void waitForBffAndNavigate() throws InterruptedException, IOException {
        long deadline = System.currentTimeMillis() + HEALTH_TIMEOUT_MS;
        while (!isDestroyed() && !isFinishing() && System.currentTimeMillis() < deadline) {
            NodeState state = nodeState.get();
            if (state == NodeState.EXITED) {
                throw new IOException("Local Node.js BFF exited prematurely with code " + nodeExitCode);
            }
            if (state == NodeState.NOT_STARTED) {
                throw new IOException("Local Node.js BFF bootstrap failed before start");
            }
            if (isBffHealthy()) {
                nodeState.compareAndSet(NodeState.STARTING, NodeState.READY);
                navigateToBff();
                return;
            }
            Thread.sleep(HEALTH_POLL_INTERVAL_MS);
        }
        if (!isDestroyed() && !isFinishing()) {
            throw new IOException("Timed out waiting for local BFF server at " + BFF_HEALTH_URL);
        }
    }

    private boolean isBffHealthy() {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(BFF_HEALTH_URL);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(1000);
            conn.setReadTimeout(1000);
            int status = conn.getResponseCode();
            return status == HttpURLConnection.HTTP_OK;
        } catch (IOException ignored) {
            return false;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private void navigateToBff() {
        pendingStartupError = null;
        runOnUiThread(() -> {
            if (isDestroyed() || isFinishing() || getBridge() == null) {
                return;
            }
            configureWebViewDefaults();
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                webView.loadUrl(BFF_ROOT_URL);
            }
        });
    }

    private void deliverStartupErrorToWebView(WebView webView, String errorMessage) {
        final String quoted = JSONObject.quote(errorMessage != null ? errorMessage : "Unknown startup error");
        webView.evaluateJavascript(
            "window.__showStartupError && window.__showStartupError(" + quoted + ");",
            null
        );
    }

    private void showStartupError(String errorMessage) {
        final String resolved = errorMessage != null ? errorMessage : "Unknown startup error";
        pendingStartupError = resolved;
        runOnUiThread(() -> {
            if (isDestroyed() || isFinishing() || getBridge() == null) {
                return;
            }
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                deliverStartupErrorToWebView(webView, resolved);
            }
        });
    }

    private static final String ACTION_OPEN_VIEW = "com.topitech.oneminai.ACTION_OPEN_VIEW";

    private void executeShareTask(Runnable task) {
        if (isDestroyed() || isFinishing() || shareExecutor.isShutdown()) {
            return;
        }
        try {
            shareExecutor.execute(task);
        } catch (RejectedExecutionException e) {
            Log.w(TAG, "Share executor rejected task during teardown", e);
        }
    }

    private void handleIncomingIntent(Intent intent, boolean notifyWhenReady) {
        if (intent == null) {
            return;
        }
        String action = intent.getAction();
        final JSONObject payload = new JSONObject();
        boolean hasPayload = false;
        final List<Uri> streamUris = new ArrayList<>();

        try {
            if (ACTION_OPEN_VIEW.equals(action)) {
                String targetView = intent.getStringExtra("target_view");
                boolean newChat = intent.getBooleanExtra("new_chat", false);
                if (
                    "chat".equals(targetView) ||
                    "image".equals(targetView) ||
                    "settings".equals(targetView)
                ) {
                    payload.put("view", targetView);
                    hasPayload = true;
                }
                if (newChat) {
                    payload.put("newChat", true);
                    hasPayload = true;
                }
            }

            if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action)) {
                String sharedText = intent.getStringExtra(Intent.EXTRA_TEXT);
                String sharedSubject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
                if (sharedText != null && !sharedText.isEmpty()) {
                    payload.put("shareText", sharedText);
                    hasPayload = true;
                }
                if (sharedSubject != null && !sharedSubject.isEmpty()) {
                    payload.put("shareSubject", sharedSubject);
                    hasPayload = true;
                }
                streamUris.addAll(extractStreamUris(intent, action));
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed parsing incoming intent", e);
            return;
        }

        if (!hasPayload && streamUris.isEmpty()) {
            return;
        }
        final long seq = incomingIntentSeq.incrementAndGet();
        if (streamUris.isEmpty()) {
            if (hasPayload) {
                replacePendingActionAndReleaseStale(payload);
                if (notifyWhenReady || webViewPageLoaded.get()) {
                    notifyWebViewActionAvailable();
                }
            }
            return;
        }

        final boolean baseHasPayload = hasPayload;
        executeShareTask(() -> {
            List<StagedShareFile> newlyStaged = new ArrayList<>();
            JSONArray filesArr = new JSONArray();
            try {
                for (Uri uri : streamUris) {
                    if (isDestroyed() || isFinishing() || incomingIntentSeq.get() != seq) {
                        deleteStagedList(newlyStaged);
                        return;
                    }
                    StagedShareFile staged = stageIncomingShareUri(uri);
                    if (staged != null) {
                        newlyStaged.add(staged);
                        JSONObject fileObj = new JSONObject();
                        fileObj.put("id", staged.id);
                        fileObj.put("name", staged.name);
                        fileObj.put("mimeType", staged.mimeType);
                        fileObj.put("size", staged.size);
                        filesArr.put(fileObj);
                    }
                }
                if (isDestroyed() || isFinishing() || incomingIntentSeq.get() != seq) {
                    deleteStagedList(newlyStaged);
                    return;
                }
                boolean finalHasPayload = baseHasPayload;
                if (filesArr.length() > 0) {
                    payload.put("shareFiles", filesArr);
                    finalHasPayload = true;
                }
                if (finalHasPayload) {
                    for (StagedShareFile staged : newlyStaged) {
                        stagedShareFiles.put(staged.id, staged);
                    }
                    replacePendingActionAndReleaseStale(payload);
                    if (notifyWhenReady || webViewPageLoaded.get()) {
                        notifyWebViewActionAvailable();
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Failed staging incoming intent streams", e);
                deleteStagedList(newlyStaged);
            }
        });
    }

    private void replacePendingActionAndReleaseStale(JSONObject nextPayload) {
        JSONObject previous = pendingActionRef.getAndSet(nextPayload);
        releaseUnconsumedShareFiles(previous);
    }

    private void releaseUnconsumedShareFiles(JSONObject previousPayload) {
        if (previousPayload == null) {
            return;
        }
        JSONArray prevFiles = previousPayload.optJSONArray("shareFiles");
        if (prevFiles == null) {
            return;
        }
        final List<StagedShareFile> toDelete = new ArrayList<>();
        for (int i = 0; i < prevFiles.length(); i++) {
            JSONObject item = prevFiles.optJSONObject(i);
            if (item == null) {
                continue;
            }
            String fileId = item.optString("id", "");
            if (!fileId.isEmpty()) {
                StagedShareFile removed = stagedShareFiles.remove(fileId);
                if (removed != null) {
                    toDelete.add(removed);
                }
            }
        }
        if (toDelete.isEmpty()) {
            return;
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            executeShareTask(() -> deleteStagedList(toDelete));
        } else {
            deleteStagedList(toDelete);
        }
    }

    private static void deleteStagedList(List<StagedShareFile> files) {
        for (StagedShareFile staged : files) {
            if (staged != null && staged.file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                staged.file.delete();
            }
        }
    }

    @SuppressWarnings("deprecation")
    private List<Uri> extractStreamUris(Intent intent, String action) {
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri single;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                single = intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
            } else {
                single = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            }
            if (single != null) {
                uris.add(single);
            }
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class);
            } else {
                list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            }
            if (list != null) {
                uris.addAll(list);
            }
        }
        return uris;
    }

    private static boolean isAllowedShareUriScheme(Uri uri) {
        if (uri == null) {
            return false;
        }
        String scheme = uri.getScheme();
        return (
            ContentResolver.SCHEME_CONTENT.equalsIgnoreCase(scheme) ||
            ContentResolver.SCHEME_ANDROID_RESOURCE.equalsIgnoreCase(scheme)
        );
    }

    private StagedShareFile stageIncomingShareUri(Uri uri) {
        ContentResolver resolver = getContentResolver();
        if (uri == null || resolver == null) {
            return null;
        }
        if (!isAllowedShareUriScheme(uri)) {
            Log.w(TAG, "Rejected incoming share URI with disallowed scheme: " + uri.getScheme());
            return null;
        }
        String mimeType = resolver.getType(uri);
        if (mimeType == null || mimeType.isEmpty()) {
            mimeType = "application/octet-stream";
        }
        String displayName = queryDisplayName(resolver, uri);
        if (displayName == null || displayName.isEmpty()) {
            String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
            displayName = "shared-" + System.currentTimeMillis() + (ext != null ? "." + ext : ".bin");
        }
        displayName = sanitizeFileName(displayName);

        File incomingDir = new File(getCacheDir(), "shared-incoming");
        if (!incomingDir.exists() && !incomingDir.mkdirs()) {
            return null;
        }
        String fileId = UUID.randomUUID().toString();
        File destFile = new File(incomingDir, fileId + "_" + displayName);

        long totalBytes = 0L;
        try (InputStream in = resolver.openInputStream(uri)) {
            if (in == null) {
                return null;
            }
            try (OutputStream out = new FileOutputStream(destFile)) {
                byte[] buf = new byte[16 * 1024];
                int read;
                while ((read = in.read(buf)) != -1) {
                    totalBytes += read;
                    if (totalBytes > MAX_SHARED_FILE_BYTES) {
                        throw new IOException("Shared file exceeds 25MB limit");
                    }
                    out.write(buf, 0, read);
                }
                out.flush();
            }
            return new StagedShareFile(fileId, destFile, displayName, mimeType, totalBytes);
        } catch (Exception e) {
            Log.w(TAG, "Failed to stage shared file", e);
            if (destFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                destFile.delete();
            }
            return null;
        }
    }

    private static String queryDisplayName(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    return cursor.getString(idx);
                }
            }
        } catch (Exception ignored) {
            // Fallback to generated name
        }
        return null;
    }

    private void notifyWebViewActionAvailable() {
        if (pendingActionRef.get() == null) {
            return;
        }
        runOnUiThread(() -> {
            Bridge bridge = getBridge();
            WebView webView = bridge != null ? bridge.getWebView() : null;
            if (webView != null && isTrustedBffUrl(webView.getUrl())) {
                webView.evaluateJavascript(
                    "window.__onAndroidActionAvailable && window.__onAndroidActionAvailable();",
                    null
                );
            }
        });
    }

    private void cleanupSharedTempDirs() {
        for (String dirName : new String[] { "shared", "shared-incoming" }) {
            File dir = new File(getCacheDir(), dirName);
            if (dir.exists()) {
                try {
                    deleteRecursively(dir);
                } catch (IOException ignored) {
                    // Best-effort cleanup
                }
            }
        }
    }

    private void pruneExpiredSharedDirs(File shareDir) {
        if (shareDir == null || !shareDir.exists()) {
            return;
        }
        long cutoff = System.currentTimeMillis() - SHARED_CACHE_TTL_MS;
        File[] children = shareDir.listFiles();
        if (children == null) {
            return;
        }
        for (File child : children) {
            if (child.lastModified() < cutoff) {
                try {
                    deleteRecursively(child);
                } catch (IOException ignored) {
                    // Best-effort cleanup
                }
            }
        }
    }

    private boolean isTrustedBffUrl(String url) {
        if (url == null) {
            return false;
        }
        return (
            url.equals("http://127.0.0.1:" + BFF_PORT) ||
            url.startsWith("http://127.0.0.1:" + BFF_PORT + "/") ||
            url.equals("http://localhost:" + BFF_PORT) ||
            url.startsWith("http://localhost:" + BFF_PORT + "/")
        );
    }

    private boolean isTrustedLoaderOrBff() {
        String url = resolveCurrentWebViewUrl();
        if (isTrustedBffUrl(url)) {
            return true;
        }
        if (url == null) {
            return false;
        }
        Uri parsed = Uri.parse(url);
        String scheme = parsed.getScheme();
        String host = parsed.getHost();
        int port = parsed.getPort();
        return (
            "https".equalsIgnoreCase(scheme) &&
            ("localhost".equalsIgnoreCase(host) || "127.0.0.1".equalsIgnoreCase(host)) &&
            (port == -1 || port == 443)
        );
    }

    private String resolveCurrentWebViewUrl() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            Bridge bridge = getBridge();
            WebView webView = bridge != null ? bridge.getWebView() : null;
            return webView != null ? webView.getUrl() : currentPageUrl;
        }
        final AtomicReference<String> urlRef = new AtomicReference<>(null);
        final CountDownLatch latch = new CountDownLatch(1);
        runOnUiThread(() -> {
            try {
                Bridge bridge = getBridge();
                WebView webView = bridge != null ? bridge.getWebView() : null;
                if (webView != null) {
                    urlRef.set(webView.getUrl());
                }
            } finally {
                latch.countDown();
            }
        });
        try {
            if (!latch.await(500, TimeUnit.MILLISECONDS)) {
                return null;
            }
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
            return null;
        }
        return urlRef.get();
    }

    private boolean isCallerTrustedBff() {
        return isTrustedBffUrl(resolveCurrentWebViewUrl());
    }

    private static final class SaveResult {

        final String fileName;
        final String location;

        SaveResult(String fileName, String location) {
            this.fileName = fileName;
            this.location = location;
        }
    }

    private SaveResult saveBytesToDeviceStorage(byte[] data, String mimeType, String rawFileName)
        throws IOException {
        String resolvedMime = (mimeType != null && !mimeType.isEmpty()) ? mimeType : "application/octet-stream";
        String safeName = ensureExtension(sanitizeFileName(rawFileName), resolvedMime);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver resolver = getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
            values.put(MediaStore.MediaColumns.MIME_TYPE, resolvedMime);

            Uri collection;
            String relativeDir;
            if (resolvedMime.startsWith("image/")) {
                collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
                relativeDir = Environment.DIRECTORY_PICTURES + "/1min AI";
            } else if (resolvedMime.startsWith("video/")) {
                collection = MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
                relativeDir = Environment.DIRECTORY_MOVIES + "/1min AI";
            } else {
                collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI;
                relativeDir = Environment.DIRECTORY_DOWNLOADS + "/1min AI";
            }
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, relativeDir);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);

            Uri itemUri = resolver.insert(collection, values);
            if (itemUri == null) {
                throw new IOException("Failed to create MediaStore entry");
            }
            try {
                try (OutputStream out = resolver.openOutputStream(itemUri)) {
                    if (out == null) {
                        throw new IOException("Failed to open output stream for MediaStore");
                    }
                    out.write(data);
                    out.flush();
                }
                values.clear();
                values.put(MediaStore.MediaColumns.IS_PENDING, 0);
                resolver.update(itemUri, values, null, null);
                return new SaveResult(safeName, relativeDir + "/" + safeName);
            } catch (Exception e) {
                try {
                    resolver.delete(itemUri, null, null);
                } catch (Exception ignored) {
                    // Best-effort cleanup of pending row
                }
                if (e instanceof IOException) {
                    throw (IOException) e;
                }
                throw new IOException("Failed saving media to MediaStore", e);
            }
        }

        File targetDir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (targetDir == null) {
            targetDir = new File(getFilesDir(), "downloads");
        }
        if (!targetDir.exists() && !targetDir.mkdirs()) {
            throw new IOException("Failed to create downloads directory");
        }
        File outFile = resolveUniqueTargetFile(targetDir, safeName);
        try (OutputStream out = new FileOutputStream(outFile)) {
            out.write(data);
            out.flush();
        }
        return new SaveResult(outFile.getName(), outFile.getAbsolutePath());
    }

    private static File resolveUniqueTargetFile(File targetDir, String safeName) {
        File candidate = new File(targetDir, safeName);
        if (!candidate.exists()) {
            return candidate;
        }
        int dotIdx = safeName.lastIndexOf('.');
        String stem = (dotIdx > 0 && dotIdx < safeName.length() - 1)
            ? safeName.substring(0, dotIdx)
            : safeName;
        String ext = (dotIdx > 0 && dotIdx < safeName.length() - 1)
            ? safeName.substring(dotIdx)
            : "";
        for (int i = 1; i <= 1000; i++) {
            File numbered = new File(targetDir, stem + " (" + i + ")" + ext);
            if (!numbered.exists()) {
                return numbered;
            }
        }
        return new File(targetDir, stem + "-" + UUID.randomUUID().toString() + ext);
    }

    private static byte[] decodeBase64Payload(String base64Input) throws IOException {
        if (base64Input == null) {
            return new byte[0];
        }
        String trimmed = base64Input.trim();
        int commaIdx = trimmed.indexOf(',');
        if (trimmed.startsWith("data:") && commaIdx > 0) {
            trimmed = trimmed.substring(commaIdx + 1).trim();
        }
        if (trimmed.isEmpty()) {
            return new byte[0];
        }
        // Reject oversized inputs before Base64.decode allocates a large buffer.
        long maxEncodedUpperBound = ((MAX_MEDIA_BASE64_BYTES + 2L) / 3L) * 4L;
        int nonWhitespace = 0;
        int padding = 0;
        for (int i = 0; i < trimmed.length(); i++) {
            char ch = trimmed.charAt(i);
            if (Character.isWhitespace(ch)) {
                continue;
            }
            nonWhitespace++;
            if (ch == '=') {
                padding++;
            }
            if ((long) nonWhitespace > maxEncodedUpperBound + 4L) {
                throw new IOException("Media payload exceeds maximum allowed size");
            }
        }
        long estimatedDecoded = Math.max(0L, ((long) nonWhitespace * 3L) / 4L - Math.min(padding, 2));
        if (estimatedDecoded > MAX_MEDIA_BASE64_BYTES) {
            throw new IOException("Media payload exceeds maximum allowed size");
        }
        byte[] decoded = Base64.decode(trimmed, Base64.DEFAULT);
        if ((long) decoded.length > MAX_MEDIA_BASE64_BYTES) {
            throw new IOException("Media payload exceeds maximum allowed size");
        }
        return decoded;
    }

    private static byte[] readStreamBounded(InputStream in, long maxBytes) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[16 * 1024];
        long total = 0;
        int read;
        while ((read = in.read(buf)) != -1) {
            total += read;
            if (total > maxBytes) {
                throw new IOException("Download exceeds maximum allowed size");
            }
            baos.write(buf, 0, read);
        }
        return baos.toByteArray();
    }

    private static String sanitizeFileName(String name) {
        if (name == null || name.trim().isEmpty()) {
            return "1min-ai-file";
        }
        String base = new File(name.trim()).getName();
        String sanitized = base.replaceAll("[^a-zA-Z0-9._-]", "_").replaceAll("^\\.+", "");
        return sanitized.isEmpty() ? "1min-ai-file" : sanitized;
    }

    private static String ensureExtension(String fileName, String mimeType) {
        if (fileName.contains(".") && !fileName.endsWith(".")) {
            return fileName;
        }
        String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
        if (ext == null || ext.isEmpty()) {
            if ("image/png".equals(mimeType)) ext = "png";
            else if ("image/jpeg".equals(mimeType)) ext = "jpg";
            else if ("image/webp".equals(mimeType)) ext = "webp";
            else if ("video/mp4".equals(mimeType)) ext = "mp4";
            else ext = "bin";
        }
        return fileName + "." + ext;
    }

    private class OneMinAndroidBridge {

        @JavascriptInterface
        public String getAppInfo() {
            if (!isCallerTrustedBff()) {
                return "{}";
            }
            JSONObject obj = new JSONObject();
            try {
                PackageInfo info = getPackageInfoCompat();
                obj.put("platform", "android");
                obj.put("appName", getString(R.string.app_name));
                obj.put("packageName", getPackageName());
                obj.put("versionName", info != null ? info.versionName : "1.0");
                if (info != null) {
                    long code = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                        ? info.getLongVersionCode()
                        : info.versionCode;
                    obj.put("versionCode", code);
                }
                obj.put("sdkInt", Build.VERSION.SDK_INT);
                obj.put("deviceModel", Build.MANUFACTURER + " " + Build.MODEL);
                obj.put("bffPort", BFF_PORT);
                obj.put("nodeState", nodeState.get().name());
                obj.put("insetsTop", lastInsetTopDp);
                obj.put("insetsBottom", lastInsetBottomDp);
                obj.put("insetsLeft", lastInsetLeftDp);
                obj.put("insetsRight", lastInsetRightDp);
                obj.put("imeOpen", lastImeVisible);
            } catch (Exception e) {
                Log.w(TAG, "Failed building getAppInfo JSON", e);
            }
            return obj.toString();
        }

        @JavascriptInterface
        public void setSystemTheme(boolean isDark) {
            if (!isCallerTrustedBff()) {
                return;
            }
            runOnUiThread(() -> applySystemBarsTheme(isDark));
        }

        @JavascriptInterface
        public void hapticFeedback(String type) {
            if (!isCallerTrustedBff()) {
                return;
            }
            runOnUiThread(() -> {
                Bridge bridge = getBridge();
                WebView webView = bridge != null ? bridge.getWebView() : null;
                if (webView == null) {
                    return;
                }
                int constant = HapticFeedbackConstants.VIRTUAL_KEY;
                if ("medium".equals(type)) {
                    constant = HapticFeedbackConstants.LONG_PRESS;
                } else if ("confirm".equals(type) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    constant = HapticFeedbackConstants.CONFIRM;
                } else if ("reject".equals(type) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    constant = HapticFeedbackConstants.REJECT;
                }
                webView.performHapticFeedback(constant);
            });
        }

        @JavascriptInterface
        public boolean copyToClipboard(String text) {
            if (!isCallerTrustedBff() || text == null) {
                return false;
            }
            final CountDownLatch latch = new CountDownLatch(1);
            final AtomicBoolean ok = new AtomicBoolean(false);
            runOnUiThread(() -> {
                try {
                    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        cm.setPrimaryClip(ClipData.newPlainText("1min AI", text));
                        ok.set(true);
                    }
                } finally {
                    latch.countDown();
                }
            });
            try {
                latch.await(500, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            return ok.get();
        }

        private void launchShareChooser(Intent shareIntent, String chooserTitle) {
            runOnUiThread(() -> {
                if (isDestroyed() || isFinishing()) {
                    return;
                }
                Intent chooser = Intent.createChooser(shareIntent, chooserTitle);
                if ((shareIntent.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0) {
                    chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
                try {
                    startActivity(chooser);
                } catch (ActivityNotFoundException e) {
                    Log.w(TAG, "No activity found to handle share chooser", e);
                    Toast.makeText(
                        MainActivity.this,
                        "共有可能なアプリが見つかりませんでした",
                        Toast.LENGTH_SHORT
                    ).show();
                }
            });
        }

        @JavascriptInterface
        public boolean shareText(String title, String text) {
            if (!isCallerTrustedBff() || text == null || text.isEmpty()) {
                return false;
            }
            Intent shareIntent = new Intent(Intent.ACTION_SEND);
            shareIntent.setType("text/plain");
            if (title != null && !title.isEmpty()) {
                shareIntent.putExtra(Intent.EXTRA_SUBJECT, title);
            }
            shareIntent.putExtra(Intent.EXTRA_TEXT, text);
            launchShareChooser(shareIntent, title != null && !title.isEmpty() ? title : "共有");
            return true;
        }

        @JavascriptInterface
        public String saveMediaBase64(String base64Data, String mimeType, String fileName) {
            JSONObject res = new JSONObject();
            if (!isCallerTrustedBff()) {
                try {
                    res.put("ok", false);
                    res.put("error", "Untrusted origin");
                } catch (JSONException ignored) {
                    // ignore
                }
                return res.toString();
            }
            try {
                byte[] bytes = decodeBase64Payload(base64Data);
                if (bytes.length == 0) {
                    throw new IOException("Empty media payload");
                }
                SaveResult saved = saveBytesToDeviceStorage(bytes, mimeType, fileName);
                res.put("ok", true);
                res.put("fileName", saved.fileName);
                res.put("location", saved.location);
            } catch (Exception e) {
                Log.e(TAG, "saveMediaBase64 failed", e);
                try {
                    res.put("ok", false);
                    res.put("error", e.getMessage());
                } catch (JSONException ignored) {
                    // ignore
                }
            }
            return res.toString();
        }

        @JavascriptInterface
        public String shareMediaBase64(String base64Data, String mimeType, String fileName) {
            JSONObject res = new JSONObject();
            if (!isCallerTrustedBff()) {
                try {
                    res.put("ok", false);
                    res.put("error", "Untrusted origin");
                } catch (JSONException ignored) {
                    // ignore
                }
                return res.toString();
            }
            try {
                byte[] bytes = decodeBase64Payload(base64Data);
                if (bytes.length == 0) {
                    throw new IOException("Empty media payload");
                }
                String resolvedMime =
                    (mimeType != null && !mimeType.isEmpty()) ? mimeType : "application/octet-stream";
                String safeName = ensureExtension(sanitizeFileName(fileName), resolvedMime);
                File shareDir = new File(getCacheDir(), "shared");
                pruneExpiredSharedDirs(shareDir);
                File shareRequestDir = new File(shareDir, UUID.randomUUID().toString());
                if (!shareRequestDir.exists() && !shareRequestDir.mkdirs()) {
                    throw new IOException("Failed to create share cache directory");
                }
                File outFile = new File(shareRequestDir, safeName);
                try (OutputStream out = new FileOutputStream(outFile)) {
                    out.write(bytes);
                    out.flush();
                }
                Uri contentUri = FileProvider.getUriForFile(
                    MainActivity.this,
                    getPackageName() + ".fileprovider",
                    outFile
                );
                Intent shareIntent = new Intent(Intent.ACTION_SEND);
                shareIntent.setType(resolvedMime);
                shareIntent.putExtra(Intent.EXTRA_STREAM, contentUri);
                shareIntent.setClipData(ClipData.newRawUri("", contentUri));
                shareIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                launchShareChooser(shareIntent, safeName);
                res.put("ok", true);
            } catch (Exception e) {
                Log.e(TAG, "shareMediaBase64 failed", e);
                try {
                    res.put("ok", false);
                    res.put("error", e.getMessage());
                } catch (JSONException ignored) {
                    // ignore
                }
            }
            return res.toString();
        }

        @JavascriptInterface
        public String consumePendingAction() {
            if (!isCallerTrustedBff()) {
                return "";
            }
            JSONObject payload = pendingActionRef.getAndSet(null);
            return payload != null ? payload.toString() : "";
        }

        @JavascriptInterface
        public String readSharedFileChunk(String fileId, int offset, int length) {
            if (!isCallerTrustedBff() || fileId == null) {
                return "";
            }
            StagedShareFile staged = stagedShareFiles.get(fileId);
            if (staged == null || !staged.file.exists()) {
                return "";
            }
            int safeOffset = Math.max(0, offset);
            int safeLen = Math.min(Math.max(1, length), 512 * 1024);
            try (RandomAccessFile raf = new RandomAccessFile(staged.file, "r")) {
                long fileLength = raf.length();
                if (safeOffset >= fileLength) {
                    return "";
                }
                raf.seek(safeOffset);
                int toRead = (int) Math.min(safeLen, fileLength - safeOffset);
                byte[] buf = new byte[toRead];
                int totalRead = 0;
                while (totalRead < toRead) {
                    int n = raf.read(buf, totalRead, toRead - totalRead);
                    if (n == -1) {
                        break;
                    }
                    totalRead += n;
                }
                if (totalRead <= 0) {
                    return "";
                }
                return Base64.encodeToString(buf, 0, totalRead, Base64.NO_WRAP);
            } catch (IOException e) {
                Log.w(TAG, "Failed reading shared file chunk", e);
                return "";
            }
        }

        @JavascriptInterface
        public void releaseSharedFile(String fileId) {
            if (!isCallerTrustedBff() || fileId == null) {
                return;
            }
            StagedShareFile staged = stagedShareFiles.remove(fileId);
            if (staged != null && staged.file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                staged.file.delete();
            }
        }

        @JavascriptInterface
        public void retryBootstrap() {
            if (!isTrustedLoaderOrBff()) {
                return;
            }
            runOnUiThread(() -> {
                pendingStartupError = null;
                ensureNodeServerAndNavigate();
            });
        }
    }

    private PackageInfo getPackageInfoCompat() throws PackageManager.NameNotFoundException {
        PackageManager pm = getPackageManager();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return pm.getPackageInfo(getPackageName(), PackageManager.PackageInfoFlags.of(0));
        }
        return getLegacyPackageInfo(pm);
    }

    @SuppressWarnings("deprecation")
    private PackageInfo getLegacyPackageInfo(PackageManager pm) throws PackageManager.NameNotFoundException {
        return pm.getPackageInfo(getPackageName(), 0);
    }

    private void syncNodeProjectAssetsIfNeeded(File nodeProjectDir)
        throws PackageManager.NameNotFoundException, IOException {
        long currentUpdateTime = getApkLastUpdateTime();
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        long savedUpdateTime = prefs.getLong(PREF_LAST_UPDATE_TIME, -1L);
        File serverJs = new File(nodeProjectDir, "server.js");

        if (savedUpdateTime == currentUpdateTime && serverJs.exists()) {
            return;
        }

        if (nodeProjectDir.exists()) {
            deleteDirectoryPreserving(nodeProjectDir, PRESERVED_DATA_DIRS);
        }
        if (!nodeProjectDir.exists() && !nodeProjectDir.mkdirs()) {
            throw new IOException("Failed to create Node project directory: " + nodeProjectDir);
        }

        copyAssetFolder(getAssets(), ASSET_NODE_DIR, nodeProjectDir);
        if (!prefs.edit().putLong(PREF_LAST_UPDATE_TIME, currentUpdateTime).commit()) {
            Log.w(TAG, "Failed to persist node project update timestamp");
        }
    }

    private long getApkLastUpdateTime() throws PackageManager.NameNotFoundException {
        return getPackageInfoCompat().lastUpdateTime;
    }

    private static void deleteDirectoryPreserving(File dir, String... preservedChildNames) throws IOException {
        File[] children = dir.listFiles();
        if (children == null) {
            return;
        }
        for (File child : children) {
            boolean preserved = false;
            for (String name : preservedChildNames) {
                if (name != null && name.equals(child.getName())) {
                    preserved = true;
                    break;
                }
            }
            if (!preserved) {
                deleteRecursively(child);
            }
        }
    }

    private static boolean isSymbolicLink(File target) throws IOException {
        try {
            StructStat stat = Os.lstat(target.getAbsolutePath());
            return OsConstants.S_ISLNK(stat.st_mode);
        } catch (ErrnoException e) {
            if (e.errno == OsConstants.ENOENT) {
                return false;
            }
            throw new IOException("Failed to inspect path: " + target, e);
        }
    }

    private static void deleteRecursively(File target) throws IOException {
        // Never follow symlinks during upgrade cleanup: delete the link
        // itself instead of recursively deleting its target's contents.
        if (isSymbolicLink(target)) {
            if (!target.delete()) {
                throw new IOException("Failed to delete old asset path: " + target);
            }
            return;
        }
        if (target.isDirectory()) {
            File[] children = target.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursively(child);
                }
            }
        }
        if (!target.delete()) {
            throw new IOException("Failed to delete old asset path: " + target);
        }
    }

    private static void copyAssetFolder(AssetManager assets, String assetPath, File destDir)
        throws IOException {
        String[] entries = assets.list(assetPath);
        if (entries == null || entries.length == 0) {
            InputStream assetStream = null;
            try {
                assetStream = assets.open(assetPath);
            } catch (IOException notAFile) {
                if (!destDir.exists() && !destDir.mkdirs()) {
                    throw new IOException("Failed to create asset directory: " + destDir, notAFile);
                }
                return;
            }
            try (InputStream in = assetStream) {
                File parent = destDir.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs()) {
                    throw new IOException("Failed to create parent directory: " + parent);
                }
                copyStream(in, destFileForAsset(destDir));
            }
            return;
        }

        if (!destDir.exists() && !destDir.mkdirs()) {
            throw new IOException("Failed to create directory: " + destDir);
        }
        for (String entry : entries) {
            copyAssetFolder(assets, assetPath + "/" + entry, new File(destDir, entry));
        }
    }

    private static File destFileForAsset(File destDir) {
        return destDir;
    }

    private static void copyStream(InputStream in, File destFile) throws IOException {
        byte[] buffer = new byte[16 * 1024];
        try (OutputStream out = new FileOutputStream(destFile)) {
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            out.flush();
        }
    }
}
