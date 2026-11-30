package com.topitech.oneminai;

import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private enum NodeState {
        NOT_STARTED,
        STARTING,
        READY,
        EXITED,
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

    // node::Start() relies on process-wide V8 singletons that cannot be restarted cleanly once exited.
    private static final AtomicReference<NodeState> nodeState = new AtomicReference<>(NodeState.NOT_STARTED);
    private static volatile int nodeExitCode = 0;

    private final AtomicBoolean webViewListenerRegistered = new AtomicBoolean(false);
    private volatile String pendingStartupError = null;

    static {
        System.loadLibrary("native-lib");
        System.loadLibrary("node");
    }

    public native int startNodeWithArguments(
        String[] arguments,
        String nodeProjectDir,
        String cacheDir,
        String workspaceDir
    );

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        registerWebViewListener();
        ensureNodeServerAndNavigate();
    }

    private void registerWebViewListener() {
        Bridge bridge = getBridge();
        if (bridge == null || !webViewListenerRegistered.compareAndSet(false, true)) {
            return;
        }
        bridge.addWebViewListener(
            new WebViewListener() {
                @Override
                public void onPageLoaded(WebView webView) {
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

                        Thread nodeThread = new Thread(
                            () -> {
                                try {
                                    nodeExitCode = startNodeWithArguments(
                                        new String[] { "node", serverJs.getAbsolutePath() },
                                        nodeProjectDir.getAbsolutePath(),
                                        getCacheDir().getAbsolutePath(),
                                        workspaceDir.getAbsolutePath()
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
            Thread waitThread = new Thread(
                () -> {
                    try {
                        waitForBffAndNavigate();
                    } catch (Exception e) {
                        Log.e(TAG, "Failed waiting for local Node.js BFF", e);
                        showStartupError(e.getMessage());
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
            if (nodeState.get() == NodeState.EXITED) {
                throw new IOException("Local Node.js BFF exited prematurely with code " + nodeExitCode);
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
        prefs.edit().putLong(PREF_LAST_UPDATE_TIME, currentUpdateTime).apply();
    }

    private long getApkLastUpdateTime() throws PackageManager.NameNotFoundException {
        PackageManager pm = getPackageManager();
        PackageInfo info;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            info = pm.getPackageInfo(getPackageName(), PackageManager.PackageInfoFlags.of(0));
        } else {
            info = pm.getPackageInfo(getPackageName(), 0);
        }
        return info.lastUpdateTime;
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

    private static void deleteRecursively(File target) throws IOException {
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
                copyStream(in, destDir);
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
