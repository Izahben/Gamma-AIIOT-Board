package com.gamma.iot.dev;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.RouteInfo;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

public final class MainActivity extends Activity {
    private static final String APP_HOST = "appassets.androidplatform.net";
    private static final String HOME = "https://" + APP_HOST + "/index.html";
    private static final String BOARD_HOST = "192.168.4.1";
    private static final int MAX_RESPONSE_BYTES = 32 * 1024;
    // The page may talk only to itself, the Supabase project and the Gamma backend named in
    // assets/config.json (both must be https). The board at 192.168.4.1 is reached through the
    // native bridge, never from page scripts.
    private String contentPolicy = buildPolicy("'self'");
    private final Set<String> onlineHosts = new HashSet<>();   // filled before the page loads, then only read

    private final ExecutorService boardRequests = Executors.newFixedThreadPool(2);
    private volatile Network boardNetwork;
    private ConnectivityManager connectivity;
    private WebView webView;
    private UsbBridge usbBridge;
    private Updates updates;
    private PermissionRequest microphoneRequest;      // waiting for the user to answer Android

    private final ConnectivityManager.NetworkCallback wifiMonitor = new ConnectivityManager.NetworkCallback() {
        @Override
        public void onLinkPropertiesChanged(Network network, LinkProperties links) {
            for (RouteInfo route : links.getRoutes()) {
                if (!route.hasGateway() && route.getDestination().contains(boardAddress())) {
                    if (!network.equals(boardNetwork)) {
                        boardNetwork = network;
                        dispatchNetworkEvent("online");
                    }
                    return;
                }
            }
            onLost(network);
        }

        @Override
        public void onLost(Network network) {
            if (network.equals(boardNetwork)) {
                boardNetwork = null;
                dispatchNetworkEvent("gamma-board-network-lost");
            }
        }
    };

    @Override
    protected void onCreate(Bundle savedState) {
        super.onCreate(savedState);

        updates = new Updates(this, event -> runOnUiThread(() -> {
            if (webView != null) webView.evaluateJavascript("window.gammaUpdateEvent&&window.gammaUpdateEvent(" + event + ")", null);
        }));
        webView = new WebView(this);
        webView.setBackgroundColor(0xff0f1117);
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);   // keeps the user signed in
        webView.getSettings().setAllowFileAccess(false);
        webView.getSettings().setAllowContentAccess(false);
        webView.setWebViewClient(new DashboardClient());
        webView.setWebChromeClient(new Microphone());
        webView.addJavascriptInterface(new BoardBridge(), "GammaBoard");
        usbBridge = new UsbBridge(this, event -> runOnUiThread(() -> {
            if (webView != null) webView.evaluateJavascript("window.gammaUsbEvent&&window.gammaUsbEvent(" + event + ")", null);
        }));
        webView.addJavascriptInterface(usbBridge, "GammaUsb");
        webView.addJavascriptInterface(updates, "GammaApp");
        setContentView(webView);

        contentPolicy = buildPolicy(connectSources());
        connectivity = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        NetworkRequest wifi = new NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .build();
        connectivity.registerNetworkCallback(wifi, wifiMonitor);
        webView.loadUrl(HOME);
    }

    @Override
    protected void onResume() {
        super.onResume();
        dispatchNetworkEvent("online");
        updates.checkIfDue();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        connectivity.unregisterNetworkCallback(wifiMonitor);
        boardRequests.shutdownNow();
        usbBridge.destroy();
        updates.close();
        WebView view = webView;
        webView = null;
        if (view != null) {
            view.removeJavascriptInterface("GammaBoard");
            view.removeJavascriptInterface("GammaUsb");
            view.removeJavascriptInterface("GammaApp");
            setContentView(new android.widget.FrameLayout(this));
            view.destroy();
        }
        super.onDestroy();
    }

    private void dispatchNetworkEvent(String event) {
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript("window.dispatchEvent(new Event(" + JSONObject.quote(event) + "))", null);
            }
        });
    }

    /** Lets the Voice page record, after Android has asked the user. Nothing else (camera, location) is ever granted. */
    private final class Microphone extends WebChromeClient {
        @Override
        public void onPermissionRequest(PermissionRequest request) {
            boolean ours = dashboardOrigin(request.getOrigin()) && request.getResources().length == 1
                    && PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(request.getResources()[0]);
            if (!ours) {
                request.deny();
            } else if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                request.grant(request.getResources());
            } else {
                if (microphoneRequest != null) microphoneRequest.deny();
                microphoneRequest = request;
                requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, 1);
            }
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest request) {
            if (request.equals(microphoneRequest)) microphoneRequest = null;
        }
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        PermissionRequest waiting = microphoneRequest;
        microphoneRequest = null;
        if (waiting == null) return;
        if (results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED) waiting.grant(waiting.getResources());
        else waiting.deny();
    }

    private static InetAddress boardAddress() {
        try {
            return InetAddress.getByAddress(new byte[] { (byte) 192, (byte) 168, 4, 1 });
        } catch (UnknownHostException impossible) {
            throw new AssertionError(impossible);
        }
    }

    private static String buildPolicy(String connect) {
        return "default-src 'self'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; "
                + "style-src 'self' 'unsafe-inline'; connect-src " + connect + "; frame-src 'none'; object-src 'none'; "
                + "base-uri 'none'; form-action 'none'";
    }

    private String connectSources() {
        StringBuilder sources = new StringBuilder("'self'");
        try (InputStream input = updates.open("config.json")) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            byte[] buffer = new byte[1024];
            int count;
            while ((count = input.read(buffer)) != -1 && bytes.size() < 8192) bytes.write(buffer, 0, count);
            JSONObject config = new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
            addSource(sources, config.optString("projectUrl"), false);
            addSource(sources, config.optString("backendUrl"), true);
        } catch (Exception unreadable) {
            // Without a readable config the page can reach nothing, which is the safe default.
        }
        return sources.toString();
    }

    private void addSource(StringBuilder sources, String url, boolean websocket) {
        Uri uri = Uri.parse(url == null ? "" : url);
        String host = uri.getHost();
        if (!"https".equals(uri.getScheme()) || host == null || !host.matches("[A-Za-z0-9.-]+")) return;
        String authority = host + (uri.getPort() == -1 ? "" : ":" + uri.getPort());
        sources.append(" https://").append(authority);
        onlineHosts.add(authority);
        if (websocket) sources.append(" wss://").append(authority);
    }

    private static boolean dashboardOrigin(Uri uri) {
        return "https".equals(uri.getScheme()) && APP_HOST.equals(uri.getHost()) && uri.getPort() == -1;
    }

    private final class DashboardClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri target = request.getUrl();
            if (dashboardOrigin(target)) return false;
            if ("https".equals(target.getScheme()) && request.hasGesture()) {   // outside links open in the browser
                try { startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW, target)); } catch (RuntimeException noBrowser) { /* nothing to open it */ }
            }
            return true;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            String path = url.getPath();
            // Sign-in and the Gamma server go out to the internet as normal. Everything else stays blocked.
            if ("https".equals(url.getScheme()) && onlineHosts.contains(url.getAuthority())) return null;
            if (!dashboardOrigin(url) || !"GET".equals(request.getMethod()) || path == null) {
                return missingAsset();
            }
            if ("/".equals(path)) path = "/index.html";
            String mime;
            if ("/index.html".equals(path)) {
                mime = "text/html";
            } else if (path.matches("/([a-z0-9_-]+|vendor/[a-z0-9_-]+)\\.js")) {
                mime = "application/javascript";
            } else if (path.matches("/[a-z0-9_-]+\\.css")) {
                mime = "text/css";
            } else if (path.matches("/([a-z0-9_-]+|firmware/manifest)\\.json")) {
                mime = "application/json";
            } else if (path.matches("/firmware/[a-z0-9_]+\\.bin")) {
                mime = "application/octet-stream";
            } else if (path.matches("/fonts/[a-z0-9-]+\\.woff2")) {
                mime = "font/woff2";
            } else {
                return missingAsset();
            }
            try {
                InputStream asset = updates.open(path.substring(1));
                return new WebResourceResponse(mime, mime.startsWith("font/") || mime.endsWith("octet-stream") ? null : "UTF-8",
                        200, "OK", Collections.singletonMap("Content-Security-Policy", contentPolicy), asset);
            } catch (IOException missing) {
                return missingAsset();
            }
        }

        private WebResourceResponse missingAsset() {
            return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                    Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
        }
    }

    private final class BoardBridge {
        @JavascriptInterface
        public void request(int id, String path, String form) {
            boolean state = "/api/state".equals(path);
            boolean command = "/api/devices".equals(path) || "/api/remove".equals(path)
                    || "/api/toggle".equals(path) || "/api/servo".equals(path);
            if (id < 1 || form == null || form.length() > 1024
                    || !(state && form.isEmpty() || command && !form.isEmpty())) {
                reply(id, 400, "{\"error\":\"Unsupported board request\"}");
                return;
            }

            Network network = boardNetwork;
            if (network == null) {
                reply(id, 0, "");
                return;
            }
            try {
                boardRequests.execute(() -> {
                    if (network.equals(boardNetwork)) sendToBoard(network, id, path, form);
                    else reply(id, 0, "");
                });
            } catch (RejectedExecutionException closing) {
                reply(id, 0, "");
            }
        }
    }

    private void sendToBoard(Network network, int id, String path, String form) {
        HttpURLConnection connection = null;
        try {
            URL url = new URL("http", BOARD_HOST, path);
            connection = (HttpURLConnection) network.openConnection(url, Proxy.NO_PROXY);
            connection.setConnectTimeout(1400);
            connection.setReadTimeout(1400);
            connection.setUseCaches(false);
            connection.setInstanceFollowRedirects(false);
            if (!form.isEmpty()) {
                byte[] body = form.getBytes(StandardCharsets.UTF_8);
                connection.setRequestMethod("POST");
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                connection.setFixedLengthStreamingMode(body.length);
                try (OutputStream output = connection.getOutputStream()) {
                    output.write(body);
                }
            }
            int status = connection.getResponseCode();
            try (InputStream body = status < 400 ? connection.getInputStream() : connection.getErrorStream()) {
                if (network.equals(boardNetwork)) reply(id, status, readResponse(body));
                else reply(id, 0, "");
            }
        } catch (IOException error) {
            reply(id, 0, "");
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String readResponse(InputStream body) throws IOException {
        if (body == null) return "";
        ByteArrayOutputStream text = new ByteArrayOutputStream();
        byte[] buffer = new byte[2048];
        int bytes;
        while ((bytes = body.read(buffer)) != -1) {
            if (text.size() + bytes > MAX_RESPONSE_BYTES) throw new IOException("Board reply too large");
            text.write(buffer, 0, bytes);
        }
        return new String(text.toByteArray(), StandardCharsets.UTF_8);
    }

    private void reply(int id, int status, String text) {
        String script = "window.gammaBoardReply && window.gammaBoardReply("
                + id + "," + status + "," + JSONObject.quote(text) + ")";
        runOnUiThread(() -> {
            if (webView != null) webView.evaluateJavascript(script, null);
        });
    }
}
