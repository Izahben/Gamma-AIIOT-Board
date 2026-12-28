package com.gamma.iot.dev;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.webkit.JavascriptInterface;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.PublicKey;
import java.security.cert.CertificateFactory;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Keeps the app current.
 *
 * Screens (the app/ folder) are downloaded as a zip that must carry a signature made with the same key this
 * app is signed with, so only the app's owner can publish them. They take effect at the next start. Screens
 * that fail to start three times are dropped and the ones inside the APK come back.
 *
 * The Android part itself is updated by downloading the new APK and letting Android ask the user.
 */
final class Updates {
    interface Events { void send(JSONObject event); }

    /** Raise this when screens need something new from the Java side; see MIN_NATIVE in scripts/build_screens.py. */
    private static final int NATIVE_LEVEL = 1;
    private static final String SOURCE = "https://github.com/Izahben/Gamma-AIIOT-Board/releases/latest/download/";
    private static final String INSTALL_RESULT = "com.gamma.iot.dev.INSTALL_RESULT";
    private static final String FILE_NAME = "[a-z0-9_-]+\\.(html|js|css|json)|vendor/[A-Za-z0-9_-]+(\\.[A-Za-z0-9_-]+)*|fonts/[a-z0-9-]+\\.woff2";
    private static final long HOUR = 3600_000L;

    private final Activity activity;
    private final Events events;
    private final SharedPreferences saved;
    private final File store;
    private final ExecutorService work = Executors.newSingleThreadExecutor();
    private final String testSource;
    private final File active;         // the downloaded screens in use, or null for the ones inside the APK
    private final int activeBuild;
    private long lastCheck;
    private volatile boolean closed;
    private volatile String newApk = "", newScreens = "";     // kept, because a page may load after the news arrived

    private final BroadcastReceiver installResult = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent result) {
            int status = result.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
            if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                Intent confirm = result.getParcelableExtra(Intent.EXTRA_INTENT);
                if (confirm != null) activity.startActivity(confirm);
            } else if (status == PackageInstaller.STATUS_FAILURE_ABORTED) {
                say("error", "The update was cancelled.");
            } else if (status != PackageInstaller.STATUS_SUCCESS) {
                say("error", "Android refused the update: " + result.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE));
            }
        }
    };

    Updates(Activity activity, Events events) {
        this.activity = activity;
        this.events = events;
        saved = activity.getSharedPreferences("updates", Context.MODE_PRIVATE);
        store = new File(activity.getFilesDir(), "screens");
        boolean debuggable = (activity.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        testSource = debuggable ? activity.getIntent().getStringExtra("updates") : null;   // automated tests only

        int bundled = 0;
        try (InputStream in = activity.getAssets().open("screens.json")) {
            bundled = new JSONObject(text(in)).optInt("build");
        } catch (IOException | JSONException none) { /* a local build without a number */ }

        int build = saved.getInt("build", 0);
        int starts = saved.getInt("starts", 0);
        File folder = new File(store, String.valueOf(build));
        if (build > bundled && starts < 3 && new File(folder, "index.html").isFile()) {
            saved.edit().putInt("starts", starts + 1).commit();
            active = folder;
            activeBuild = build;
        } else {
            if (starts >= 3) saved.edit().putInt("bad", build).commit();
            saved.edit().putInt("build", 0).putInt("starts", 0).commit();
            active = null;
            activeBuild = bundled;
        }
        IntentFilter filter = new IntentFilter(INSTALL_RESULT);
        if (Build.VERSION.SDK_INT >= 33) activity.registerReceiver(installResult, filter, Context.RECEIVER_NOT_EXPORTED);
        else activity.registerReceiver(installResult, filter);
    }

    void close() {
        closed = true;
        work.shutdownNow();
        activity.unregisterReceiver(installResult);
    }

    /** One of the app's own files, without a leading slash. */
    InputStream open(String name) throws IOException {
        if (active != null && name.matches(FILE_NAME)) return new FileInputStream(new File(active, name));
        return activity.getAssets().open(name);
    }

    void checkIfDue() {
        if (System.currentTimeMillis() - lastCheck > HOUR) start(false);
    }

    private void start(boolean asked) {
        lastCheck = System.currentTimeMillis();
        run(() -> {
            try {
                check(asked);
            } catch (Exception problem) {
                if (asked) say("error", "Could not check for updates. " + problem.getMessage());
            }
        });
    }

    private void run(Runnable job) {
        try { work.execute(job); } catch (RejectedExecutionException closing) { /* the app is closing */ }
    }

    // ---------------------------------------------------------------- called by the page

    @JavascriptInterface
    public String info() throws JSONException {
        PackageInfo me = me(0);
        return new JSONObject().put("version", me == null ? "" : me.versionName).put("build", activeBuild)
                .put("downloaded", active != null)
                .put("apk", newApk).put("screens", newScreens).toString();
    }

    /** The screens started properly, so they are good to keep. */
    @JavascriptInterface
    public void ready() {
        saved.edit().putInt("starts", 0).apply();
    }

    @JavascriptInterface
    public void check() { start(true); }

    /** Start again with the newest screens. */
    @JavascriptInterface
    public void restart() { activity.runOnUiThread(() -> { if (!closed) activity.recreate(); }); }

    /** Download the new APK and hand it to Android, which asks the user. */
    @JavascriptInterface
    public void install() {
        if (Build.VERSION.SDK_INT >= 26 && !activity.getPackageManager().canRequestPackageInstalls()) {
            say("error", "Allow Gamma to install updates on the screen that opens, then tap Update again.");
            activity.runOnUiThread(() -> activity.startActivity(
                    new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.getPackageName()))));
            return;
        }
        run(() -> {
            File apk = new File(activity.getCacheDir(), "update.apk");
            try {
                say("progress", "Downloading the update…");
                try (OutputStream out = new FileOutputStream(apk)) { copy("Gamma.apk", out, 64 << 20); }
                PackageInfo found = activity.getPackageManager().getPackageArchiveInfo(apk.getPath(), 0);
                PackageInfo mine = me(0);
                if (found == null || mine == null || !activity.getPackageName().equals(found.packageName)) throw new IOException("The download is damaged.");
                if (found.versionCode <= mine.versionCode) { say("none", "Gamma is up to date."); return; }
                say("progress", "Android will ask you to confirm.");
                hand(apk);
            } catch (IOException | RuntimeException problem) {
                say("error", "The update did not work. " + problem.getMessage());
            } finally {
                apk.delete();
            }
        });
    }

    private void hand(File apk) throws IOException {
        PackageInstaller installer = activity.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(activity.getPackageName());
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        int id = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(id)) {
            try (InputStream in = new FileInputStream(apk); OutputStream out = session.openWrite("gamma", 0, apk.length())) {
                pipe(in, out, Integer.MAX_VALUE);
                session.fsync(out);
            }
            Intent result = new Intent(INSTALL_RESULT).setPackage(activity.getPackageName());
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            session.commit(PendingIntent.getBroadcast(activity, id, result, flags).getIntentSender());
        }
    }

    // ---------------------------------------------------------------- screens

    private void check(boolean asked) throws IOException, JSONException, GeneralSecurityException {
        // This small file only says what exists. What counts is checked again on the signed zip.
        JSONObject latest = new JSONObject(new String(fetch("Gamma-screens.json", 4096), StandardCharsets.UTF_8));
        PackageInfo mine = me(0);
        boolean found = false;
        if (mine != null && latest.optInt("versionCode") > mine.versionCode) {
            say("apk", latest.optString("versionName"));
            found = true;
        }
        int have = Math.max(activeBuild, saved.getInt("build", 0));
        int offered = latest.optInt("build");
        if (offered > have && offered != saved.getInt("bad", 0) && latest.optInt("minNative") <= NATIVE_LEVEL) {
            int build = unpack(fetch("Gamma-screens.zip", 8 << 20), fetch("Gamma-screens.zip.sig", 4096), have);
            say("screens", String.valueOf(build));
            found = true;
        } else if (saved.getInt("build", 0) > activeBuild) {
            say("screens", String.valueOf(saved.getInt("build", 0)));      // downloaded earlier, waiting for a restart
            found = true;
        }
        if (asked && !found) say("none", "Gamma is up to date.");
    }

    private int unpack(byte[] zip, byte[] signature, int have) throws IOException, JSONException, GeneralSecurityException {
        java.security.Signature check = java.security.Signature.getInstance("SHA256withRSA");
        check.initVerify(ownKey());
        check.update(zip);
        if (!check.verify(signature)) throw new GeneralSecurityException("The update is not signed by Gamma's owner.");

        File fresh = new File(store, "new");
        delete(fresh);
        try (ZipInputStream in = new ZipInputStream(new ByteArrayInputStream(zip))) {
            for (ZipEntry entry; (entry = in.getNextEntry()) != null; ) {
                if (!entry.getName().matches(FILE_NAME)) throw new IOException("Unexpected file in the update.");
                File target = new File(fresh, entry.getName());
                target.getParentFile().mkdirs();
                try (OutputStream out = new FileOutputStream(target)) { pipe(in, out, 8 << 20); }
            }
        }
        JSONObject inside;
        try (InputStream in = new FileInputStream(new File(fresh, "screens.json"))) { inside = new JSONObject(text(in)); }
        int build = inside.getInt("build");
        if (build <= have || inside.optInt("minNative") > NATIVE_LEVEL || !new File(fresh, "index.html").isFile()) {
            throw new IOException("The update does not fit this app.");
        }
        File folder = new File(store, String.valueOf(build));
        delete(folder);
        if (!fresh.renameTo(folder)) throw new IOException("Could not store the update.");
        saved.edit().putInt("build", build).putInt("starts", 0).commit();
        File[] old = store.listFiles();
        if (old != null) for (File f : old) if (!f.equals(folder) && !f.equals(active)) delete(f);
        return build;
    }

    @SuppressWarnings("deprecation")
    private PublicKey ownKey() throws GeneralSecurityException {
        Signature[] signers = null;
        if (Build.VERSION.SDK_INT >= 28) {
            PackageInfo me = me(PackageManager.GET_SIGNING_CERTIFICATES);
            if (me != null && me.signingInfo != null) signers = me.signingInfo.getApkContentsSigners();
        } else {
            PackageInfo me = me(PackageManager.GET_SIGNATURES);
            if (me != null) signers = me.signatures;
        }
        if (signers == null || signers.length != 1) throw new GeneralSecurityException("This app has no single signer.");
        return CertificateFactory.getInstance("X.509").generateCertificate(new ByteArrayInputStream(signers[0].toByteArray())).getPublicKey();
    }

    // ---------------------------------------------------------------- helpers

    private PackageInfo me(int flags) {
        try {
            return activity.getPackageManager().getPackageInfo(activity.getPackageName(), flags);
        } catch (PackageManager.NameNotFoundException impossible) {
            return null;
        }
    }

    private void say(String type, String text) {
        if (type.equals("apk")) newApk = text;
        if (type.equals("screens")) newScreens = text;
        try { events.send(new JSONObject().put("type", type).put("text", text)); } catch (JSONException impossible) { throw new AssertionError(impossible); }
    }

    private byte[] fetch(String name, int limit) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        copy(name, out, limit);
        return out.toByteArray();
    }

    private void copy(String name, OutputStream out, int limit) throws IOException {
        if (testSource != null) {
            try (InputStream in = new FileInputStream(new File(testSource, name))) { pipe(in, out, limit); }
            return;
        }
        HttpURLConnection connection = (HttpURLConnection) new URL(SOURCE + name).openConnection();
        try {
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(30000);
            connection.setUseCaches(false);
            if (connection.getResponseCode() != 200) throw new IOException("The download server answered " + connection.getResponseCode() + ".");
            try (InputStream in = connection.getInputStream()) { pipe(in, out, limit); }
        } finally {
            connection.disconnect();
        }
    }

    private static void pipe(InputStream in, OutputStream out, int limit) throws IOException {
        byte[] buffer = new byte[16384];
        long total = 0;
        for (int n; (n = in.read(buffer)) != -1; ) {
            total += n;
            if (total > limit) throw new IOException("The download is too large.");
            out.write(buffer, 0, n);
        }
    }

    private static String text(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        pipe(in, out, 65536);
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static void delete(File file) {
        File[] inside = file.listFiles();
        if (inside != null) for (File f : inside) delete(f);
        file.delete();
    }
}
