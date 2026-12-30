package io.frappe.photos;

import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKeys;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.Callable;

final class BackupStore {
    private static final String PREFS = "photos_backup";
    private static final Provider provider = new Provider();
    private static Database database;
    private final SharedPreferences prefs;
    private final Context context;

    private BackupStore(Context context, SharedPreferences prefs) {
        this.context = context;
        this.prefs = prefs;
    }

    static BackupStore get(Context context) {
        Context app = context.getApplicationContext();
        return provider.get(app, () -> {
            String key = MasterKeys.getOrCreate(MasterKeys.AES256_GCM_SPEC);
            return EncryptedSharedPreferences.create(PREFS, key, app,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
        });
    }

    static boolean deferSignOut(Context context, String site) {
        return provider.deferSignOut(context.getApplicationContext(), site);
    }

    // Startup, network callbacks and WorkManager can race to create the same keysets.
    static final class Provider {
        private BackupStore store;

        // Only a site-specific stop flag is stored outside the Keystore. A pending
        // logout must take effect before any worker can use recovered credentials.
        private SharedPreferences stops(Context app) {
            return app.getSharedPreferences("photos_backup_stops", Context.MODE_PRIVATE);
        }

        private String siteId(String site) {
            return java.util.UUID.nameUUIDFromBytes(site.getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString();
        }

        synchronized boolean deferSignOut(Context app, String site) {
            return store == null && stops(app).edit().putBoolean(siteId(site), true).commit();
        }

        synchronized BackupStore get(Context app, Callable<SharedPreferences> open) {
            if (store != null) return store;
            for (int attempt = 0; attempt < 2; attempt++) {
                try {
                    BackupStore ready = new BackupStore(app, open.call());
                    SharedPreferences pending = stops(app);
                    if (pending.getBoolean(siteId(ready.site()), false) && !ready.signOut()) return null;
                    if (!pending.getAll().isEmpty()) pending.edit().clear().apply();
                    store = ready;
                    return ready;
                } catch (Exception unavailable) {
                    // Retry a transient Keystore failure once. Never reset keys or preferences.
                }
            }
            return null;
        }
    }

    boolean signedIn() { return !refreshToken().isEmpty() && !site().isEmpty(); }
    String site() { return prefs.getString("site", ""); }
    String user() { return prefs.getString("user", ""); }
    String clientId() { return prefs.getString("client_id", ""); }
    String accessToken() { return prefs.getString("access_token", ""); }
    String refreshToken() { return prefs.getString("refresh_token", ""); }
    long expiresAt() { return prefs.getLong("expires_at", 0); }
    boolean enabled() { return prefs.getBoolean("enabled", false); }
    boolean wifiOnly() { return prefs.getBoolean("wifi_only", true); }
    boolean includeVideos() { return prefs.getBoolean("include_videos", true); }
    Set<String> skippedFolders() { return new HashSet<>(prefs.getStringSet("skipped_folders", Collections.emptySet())); }
    long lastRun() { return prefs.getLong("last_run", 0); }
    String lastError() { return prefs.getString("last_error", ""); }
    int total() { return prefs.getInt("total", 0); }
    int done() { return prefs.getInt("done", 0); }
    int attention() { return prefs.getInt("attention", 0); }
    String attentionReason() { return prefs.getString("attention_reason", ""); }

    String vaultKey() { return prefs.getString("vault_key", ""); }

    boolean setVaultKey(String site, String user, String key) {
        synchronized (BackupStore.class) {
            if (!signedIn() || !site.equals(site()) || !user.equals(user()) || user.isEmpty()) return false;
            if (!vaultKey().isEmpty()) return vaultKey().equals(key);
            return prefs.edit().putString("vault_key", key).commit();
        }
    }

    void signIn(String site, String user, String clientId, String accessToken, String refreshToken, long expiresIn) {
        SharedPreferences.Editor editor = prefs.edit().putString("site", site).putString("user", user).putString("client_id", clientId);
        if (!signedIn()) editor.remove("last_error");
        if (!site.equals(site()) || !user.equals(user())) editor.remove("vault_key");
        if ((site + " " + user).equals(prefs.getString("paused_for", ""))) editor.putBoolean("enabled", true).remove("paused_for");
        editor.apply();
        saveTokens(accessToken, refreshToken, expiresIn);
    }

    void saveTokens(String accessToken, String refreshToken, long expiresIn) {
        prefs.edit()
            .putString("access_token", accessToken)
            .putString("refresh_token", refreshToken)
            .putLong("expires_at", System.currentTimeMillis() + expiresIn * 1000)
            .apply();
    }

    boolean signOut() {
        BackupWorker.dropUploads(context, Long.MAX_VALUE);
        SharedPreferences.Editor editor = prefs.edit();
        if (enabled()) editor.putString("paused_for", account());
        return editor.remove("vault_key").remove("site").remove("user").remove("client_id").remove("access_token").remove("refresh_token")
            .remove("expires_at").putBoolean("enabled", false).putInt("total", 0).putInt("done", 0).putInt("attention", 0).commit();
    }

    void setOptions(Boolean enabled, Boolean wifiOnly, Boolean includeVideos, Set<String> skippedFolders) {
        SharedPreferences.Editor editor = prefs.edit();
        if (enabled != null) editor.putBoolean("enabled", enabled);
        if (wifiOnly != null) editor.putBoolean("wifi_only", wifiOnly);
        if (includeVideos != null) editor.putBoolean("include_videos", includeVideos);
        if (skippedFolders != null) editor.putStringSet("skipped_folders", skippedFolders);
        editor.apply();
    }

    void progress(int total, int done) { prefs.edit().putInt("total", total).putInt("done", done).apply(); }

    void attention(int count, String reason) {
        prefs.edit().putInt("attention", count).putString("attention_reason", reason == null ? "" : reason).apply();
    }

    void finished(String error) {
        prefs.edit().putLong("last_run", System.currentTimeMillis()).putString("last_error", error == null ? "" : error).apply();
    }

    private Database db() {
        synchronized (BackupStore.class) {
            if (database == null) database = new Database(context, account());
            return database;
        }
    }

    String account() { return site() + " " + user(); }

    boolean isDone(String key) {
        try (Cursor cursor = db().getReadableDatabase().rawQuery("select 1 from done where account = ? and key = ?", new String[]{account(), key})) {
            return cursor.moveToFirst();
        }
    }

    void markDone(String key, String sha1) {
        ContentValues values = new ContentValues();
        values.put("account", account());
        values.put("key", key);
        values.put("sha1", sha1);
        db().getWritableDatabase().insertWithOnConflict("done", null, values, SQLiteDatabase.CONFLICT_REPLACE);
    }

    String held(String key) {
        try (Cursor cursor = db().getReadableDatabase().rawQuery(
                "select reason, at, attempts from held where account = ? and key = ? and version = ?",
                new String[]{account(), key, version()})) {
            if (!cursor.moveToFirst()) return null;
            long waited = System.currentTimeMillis() - cursor.getLong(1);
            long wait = Math.min(24, 1L << Math.min(5, cursor.getInt(2) - 1)) * 3600_000;
            return waited >= 0 && waited < wait ? cursor.getString(0) : null;
        }
    }

    void hold(String key, String reason) {
        SQLiteDatabase db = db().getWritableDatabase();
        int attempts = 1;
        try (Cursor cursor = db.rawQuery("select attempts from held where account = ? and key = ? and version = ?",
                new String[]{account(), key, version()})) {
            if (cursor.moveToFirst()) attempts = cursor.getInt(0) + 1;
        }
        ContentValues values = new ContentValues();
        values.put("account", account());
        values.put("key", key);
        values.put("reason", reason);
        values.put("at", System.currentTimeMillis());
        values.put("attempts", attempts);
        values.put("version", version());
        db.insertWithOnConflict("held", null, values, SQLiteDatabase.CONFLICT_REPLACE);
    }

    void releaseHeld() { db().getWritableDatabase().delete("held", "account = ?", new String[]{account()}); }

    private String version() {
        try {
            return String.valueOf(context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionCode);
        } catch (android.content.pm.PackageManager.NameNotFoundException e) {
            return "";
        }
    }

    int backedUp() {
        try (Cursor cursor = db().getReadableDatabase().rawQuery("select count(*) from done where account = ?", new String[]{account()})) {
            return cursor.moveToFirst() ? cursor.getInt(0) : 0;
        }
    }

    String hashOf(String key) {
        try (Cursor cursor = db().getReadableDatabase().rawQuery("select sha1 from done where account = ? and key = ?", new String[]{account(), key})) {
            return cursor.moveToFirst() ? cursor.getString(0) : null;
        }
    }

    private static final class Database extends SQLiteOpenHelper {
        private final String account;

        Database(Context context, String account) {
            super(context, "photos_backup.db", null, 3);
            this.account = account;
        }

        @Override public void onCreate(SQLiteDatabase db) {
            db.execSQL("create table done (account text not null, key text not null, sha1 text, primary key (account, key))");
        }

        @Override public void onOpen(SQLiteDatabase db) {
            db.execSQL("create table if not exists held (account text not null, key text not null, reason text, at integer, attempts integer, version text, primary key (account, key))");
        }

        @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
            if (oldVersion < 2) db.execSQL("alter table done add column sha1 text");
            db.execSQL("alter table done rename to done_old");
            onCreate(db);
            db.execSQL("insert into done (account, key, sha1) select ?, key, sha1 from done_old", new Object[]{account});
            db.execSQL("drop table done_old");
        }
    }
}
