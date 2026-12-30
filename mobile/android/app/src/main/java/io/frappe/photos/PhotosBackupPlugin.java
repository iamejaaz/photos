package io.frappe.photos;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.webkit.URLUtil;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.RequiresApi;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

@CapacitorPlugin(
    name = "PhotosBackup",
    permissions = {
        @Permission(alias = "media", strings = {Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO}),
        @Permission(alias = "mediaSelected", strings = {Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED}),
        @Permission(alias = "mediaLocation", strings = {Manifest.permission.ACCESS_MEDIA_LOCATION}),
        @Permission(alias = "mediaLegacy", strings = {Manifest.permission.READ_EXTERNAL_STORAGE}),
        @Permission(alias = "notifications", strings = {Manifest.permission.POST_NOTIFICATIONS}),
    }
)
public class PhotosBackupPlugin extends Plugin {
    private boolean scheduled;
    private static WeakReference<PhotosBackupPlugin> instance = new WeakReference<>(null);
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ExecutorService freeing = Executors.newSingleThreadExecutor();
    private ActivityResultLauncher<IntentSenderRequest> removal;
    private PluginCall removing;
    private volatile FreeSpace freeSpace;

    @Override
    public void load() {
        instance = new WeakReference<>(this);
        removal = bridge.registerForActivityResult(new ActivityResultContracts.StartIntentSenderForResult(), (result) -> {
            AppLock.trip(false);
            PluginCall call = removing;
            removing = null;
            if (call == null) return;
            JSObject answer = new JSObject();
            answer.put("removed", result.getResultCode() == android.app.Activity.RESULT_OK);
            call.resolve(answer);
        });
        io.execute(() -> deleteChildren(new File(getContext().getCacheDir(), "share")));
        ConnectivityManager connectivity = getContext().getSystemService(ConnectivityManager.class);
        connectivity.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
            @Override
            public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) { emit(getContext()); }

            @Override
            public void onLost(Network network) { emit(getContext()); }
        });
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        io.execute(() -> {
            BackupStore store = BackupStore.get(getContext());
            if (store != null && !scheduled) {
                BackupScheduler.schedule(getContext(), store);
                scheduled = true;
            }
            notifyListeners("status", current(store));
        });
    }

    static void emit(Context context) {
        PhotosBackupPlugin plugin = instance.get();
        if (plugin != null) plugin.notifyListeners("status", plugin.current(BackupStore.get(context)));
    }

    private BackupStore requireStore(PluginCall call) {
        BackupStore store = BackupStore.get(getContext());
        if (store == null) call.reject(getContext().getString(R.string.backup_storage_unavailable));
        return store;
    }

    private JSObject current(BackupStore store) {
        Context context = getContext();
        JSObject status = new JSObject();
        if (store == null) {
            status.put("storageUnavailable", true);
            status.put("lastError", context.getString(R.string.backup_storage_unavailable));
            return status;
        }
        status.put("enabled", store.enabled());
        status.put("wifiOnly", store.wifiOnly());
        status.put("network", network(context));
        status.put("includeVideos", store.includeVideos());
        status.put("skippedFolders", new JSArray(store.skippedFolders()));
        status.put("permission", permission(context, store));
        status.put("running", BackupWorker.running);
        status.put("total", store.total());
        status.put("done", store.done());
        status.put("backedUp", store.backedUp());
        status.put("canFree", Build.VERSION.SDK_INT >= 31);
        status.put("lastRun", store.lastRun() > 0 ? store.lastRun() : null);
        status.put("lastError", store.lastError().isEmpty() ? null : store.lastError());
        status.put("attention", store.attention());
        status.put("attentionReason", store.attentionReason());
        status.put("signedIn", store.signedIn());
        status.put("site", store.site());
        status.put("user", store.user());
        String alias = Build.VERSION.SDK_INT >= 33 ? "media" : "mediaLegacy";
        if ("prompt".equals(status.getString("permission")) && getPermissionState(alias) == PermissionState.DENIED) {
            status.put("permission", "denied");
        }
        status.put("asksNotifications", Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") == PermissionState.PROMPT);
        return status;
    }

    private static String network(Context context) {
        ConnectivityManager connectivity = context.getSystemService(ConnectivityManager.class);
        NetworkCapabilities capabilities = connectivity.getNetworkCapabilities(connectivity.getActiveNetwork());
        if (capabilities == null || !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return "none";
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) ? "wifi" : "mobile";
    }

    private static String permission(Context context, BackupStore store) {
        if (Build.VERSION.SDK_INT >= 33) {
            boolean images = granted(context, Manifest.permission.READ_MEDIA_IMAGES);
            boolean videos = granted(context, Manifest.permission.READ_MEDIA_VIDEO);
            if (images && (videos || !store.includeVideos())) return "granted";
            if (images || videos) return "partial";
            if (Build.VERSION.SDK_INT >= 34 && granted(context, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)) return "partial";
            return "prompt";
        }
        return granted(context, Manifest.permission.READ_EXTERNAL_STORAGE) ? "granted" : "prompt";
    }

    private static boolean granted(Context context, String permission) {
        return ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod
    public void configure(PluginCall call) {
        BackupStore store = requireStore(call);
        if (store == null) return;
        String site = call.getString("site", "");
        String clientId = call.getString("clientId", "");
        String accessToken = call.getString("accessToken", "");
        String refreshToken = call.getString("refreshToken", "");
        if (!SecureTransport.isOrigin(site) || call.getString("user", "").isEmpty() || accessToken.isEmpty() || clientId.isEmpty() || refreshToken.isEmpty()) {
            call.reject("A secure site and authenticated account are required");
            return;
        }
        synchronized (BackupStore.class) {
            store.signIn(site, call.getString("user", ""), clientId, accessToken, refreshToken, call.getInt("expiresIn", 3600));
        }
        BackupScheduler.schedule(getContext(), store);
        call.resolve(current(store));
    }

    @PluginMethod
    public void getStatus(PluginCall call) { call.resolve(current(BackupStore.get(getContext()))); }

    @PluginMethod
    public void setOptions(PluginCall call) {
        BackupStore store = requireStore(call);
        if (store == null) return;
        JSArray folders = call.getArray("skippedFolders");
        Set<String> skipped = folders == null ? null : new HashSet<>();
        for (int i = 0; folders != null && i < folders.length(); i++) skipped.add(folders.optString(i));
        store.setOptions(call.getBoolean("enabled"), call.getBoolean("wifiOnly"), call.getBoolean("includeVideos"), skipped);
        BackupScheduler.schedule(getContext(), store);
        emit(getContext());
        call.resolve(current(store));
    }

    @PluginMethod
    public void getFolders(PluginCall call) {
        BackupStore store = requireStore(call);
        if (store == null) return;
        Map<String, String> names = new LinkedHashMap<>();
        Map<String, Integer> counts = new LinkedHashMap<>();
        for (BackupWorker.Item item : BackupWorker.items(getContext(), store)) {
            names.putIfAbsent(item.folder, item.folderName);
            counts.merge(item.folder, 1, Integer::sum);
        }
        JSArray folders = new JSArray();
        for (String id : names.keySet()) {
            JSObject folder = new JSObject();
            folder.put("id", id);
            folder.put("name", names.get(id));
            folder.put("count", counts.get(id));
            folders.put(folder);
        }
        JSObject result = new JSObject();
        result.put("folders", folders);
        call.resolve(result);
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        AppLock.trip(true);
        String[] aliases;
        if (Build.VERSION.SDK_INT >= 34) aliases = new String[]{"media", "mediaSelected", "mediaLocation"};
        else if (Build.VERSION.SDK_INT >= 33) aliases = new String[]{"media", "mediaLocation"};
        else if (Build.VERSION.SDK_INT >= 31) aliases = new String[]{"mediaLegacy", "mediaLocation"};
        else aliases = new String[]{"mediaLegacy"};
        requestPermissionForAliases(aliases, call, "permissionResult");
    }

    @PermissionCallback
    private void permissionResult(PluginCall call) {
        AppLock.trip(false);
        BackupStore store = requireStore(call);
        if (store == null) return;
        String access = permission(getContext(), store);
        boolean allowed = "granted".equals(access) || "partial".equals(access);
        if (allowed && Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") == PermissionState.PROMPT) {
            requestPermissionForAlias("notifications", call, "notificationResult");
            return;
        }
        notificationResult(call);
    }

    @PermissionCallback
    private void notificationResult(PluginCall call) {
        BackupStore store = requireStore(call);
        if (store == null) return;
        BackupScheduler.schedule(getContext(), store);
        call.resolve(current(store));
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        Intent intent = new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getContext().getPackageName(), null));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve();
    }

    @PluginMethod
    public void runNow(PluginCall call) {
        BackupStore store = requireStore(call);
        if (store == null) return;
        if (Build.VERSION.SDK_INT >= 31 && getPermissionState("mediaLocation") == PermissionState.PROMPT
                && getPermissionState(Build.VERSION.SDK_INT >= 33 ? "media" : "mediaLegacy") == PermissionState.GRANTED) {
            requestPermissionForAlias("mediaLocation", call, "locationResult");
            return;
        }
        locationResult(call);
    }

    @PermissionCallback
    private void locationResult(PluginCall call) {
        BackupStore store = requireStore(call);
        if (store == null) return;
        store.releaseHeld();
        BackupScheduler.runNow(getContext(), store, call.getBoolean("anyNetwork", false), true);
        call.resolve();
    }

    @PluginMethod
    public void findCopies(PluginCall call) {
        BackupStore store = requireStore(call);
        if (store == null) return;
        if (Build.VERSION.SDK_INT < 31) {
            call.reject("Not supported");
            return;
        }
        if (!BackupWorker.readsLocation(getContext())) {
            AppLock.trip(true);
            requestPermissionForAlias("mediaLocation", call, "findResult");
            return;
        }
        find(call, store);
    }

    @PermissionCallback
    private void findResult(PluginCall call) {
        AppLock.trip(false);
        BackupStore store = requireStore(call);
        if (store == null) return;
        if (Build.VERSION.SDK_INT < 31 || !BackupWorker.readsLocation(getContext())) {
            call.reject("Location access is off", "LOCATION");
            return;
        }
        find(call, store);
    }

    @RequiresApi(31)
    private void find(PluginCall call, BackupStore store) {
        FreeSpace previous = freeSpace;
        if (previous != null) previous.stopped = true;
        FreeSpace space = new FreeSpace(getContext(), store);
        freeSpace = space;
        freeing.execute(() -> {
            try {
                JSObject result = new JSObject();
                result.put("items", space.find((done, total) -> {
                    JSObject progress = new JSObject();
                    progress.put("done", done);
                    progress.put("total", total);
                    notifyListeners("freeProgress", progress);
                }));
                call.resolve(result);
            } catch (IOException | RuntimeException e) {
                call.reject("Could not check this phone");
            }
        });
    }

    @PluginMethod
    public void stopFinding(PluginCall call) {
        FreeSpace space = freeSpace;
        freeSpace = null;
        if (space != null && Build.VERSION.SDK_INT >= 31) space.stopped = true;
        call.resolve();
    }

    @PluginMethod
    public void matchCopy(PluginCall call) {
        FreeSpace space = freeSpace;
        if (space == null || Build.VERSION.SDK_INT < 31) {
            call.reject("Nothing to check");
            return;
        }
        freeing.execute(() -> {
            try {
                JSObject result = new JSObject();
                result.put("match", space.match(call.getString("id", ""), decode(call, "key"), decode(call, "header"), decode(call, "macs")));
                call.resolve(result);
            } catch (IOException | RuntimeException e) {
                call.reject("Could not check this item");
            }
        });
    }

    private static byte[] decode(PluginCall call, String name) {
        return android.util.Base64.decode(call.getString(name, ""), android.util.Base64.NO_WRAP);
    }

    @PluginMethod
    public void removeCopies(PluginCall call) {
        FreeSpace space = freeSpace;
        JSArray ids = call.getArray("ids");
        if (space == null || ids == null || removing != null || Build.VERSION.SDK_INT < 31) {
            call.reject("Nothing to remove");
            return;
        }
        Set<String> wanted = new HashSet<>();
        for (int i = 0; i < ids.length(); i++) wanted.add(ids.optString(i));
        freeing.execute(() -> {
            try {
                List<BackupWorker.Item> items = space.removable(wanted);
                if (items.size() != wanted.size()) {
                    call.reject("Some items changed", "CHANGED");
                    return;
                }
                PendingIntent request = space.request(items);
                getActivity().runOnUiThread(() -> {
                    removing = call;
                    AppLock.trip(true);
                    removal.launch(new IntentSenderRequest.Builder(request.getIntentSender()).build());
                });
            } catch (IOException | RuntimeException e) {
                call.reject("Could not remove these items");
            }
        });
    }

    @PluginMethod
    public void signOut(PluginCall call) {
        String requested = call.getString("site", "");
        if (!requested.isEmpty() && BackupStore.deferSignOut(getContext(), requested)) {
            call.resolve();
            return;
        }
        BackupStore store = requireStore(call);
        if (store == null) return;
        String site, token, clientId;
        synchronized (BackupStore.class) {
            site = store.site();
            if (!requested.isEmpty() && !requested.equals(site)) {
                call.resolve();
                return;
            }
            token = store.refreshToken();
            clientId = store.clientId();
            if (!store.signOut()) {
                call.reject(getContext().getString(R.string.backup_storage_unavailable));
                return;
            }
        }
        BackupScheduler.schedule(getContext(), store);
        if (!site.isEmpty() && !token.isEmpty()) new Thread(() -> BackupClient.revoke(site, clientId, token)).start();
        call.resolve();
    }

    @PluginMethod
    public void setVaultKey(PluginCall call) {
        BackupStore store = requireStore(call);
        if (store == null) return;
        String key = call.getString("key", "");
        boolean waiting = store.vaultKey().isEmpty();
        if (!key.matches("[A-Za-z0-9+/]{43}=") ||
            !store.setVaultKey(call.getString("site", ""), call.getString("user", ""), key)) {
            call.reject("Cannot enable encrypted backup for this account");
            return;
        }
        if (waiting) BackupScheduler.cancelNow(getContext());
        BackupScheduler.schedule(getContext(), store);
        offerRecovery(store, call.getString("site", ""), call.getString("user", ""));
        call.resolve();
    }

    private void offerRecovery(BackupStore store, String site, String user) {
        File root = new File(getContext().getFilesDir(), "shared");
        java.util.List<File> files = SharedItems.queued(root);
        if (files.isEmpty()) return;
        String approved = site + " " + user;
        android.app.Activity activity = getActivity();
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) return;
            new android.app.AlertDialog.Builder(activity)
                .setTitle(R.string.recover_shares)
                .setMessage(activity.getString(R.string.recover_shares_message, files.size(), user, site))
                .setNegativeButton(R.string.recover_later, null)
                .setPositiveButton(R.string.recover_upload, (dialog, which) -> io.execute(() -> {
                    int moved;
                    synchronized (BackupStore.class) {
                        if (!store.signedIn() || store.vaultKey().isEmpty()) return;
                        moved = SharedItems.claim(root, files, approved, store.account());
                    }
                    if (moved > 0) BackupScheduler.schedule(activity, store);
                    if (moved < files.size()) activity.runOnUiThread(() ->
                        android.widget.Toast.makeText(activity, R.string.recover_failed, android.widget.Toast.LENGTH_LONG).show());
                })).show();
        });
    }

    private File staged(int slot, String name) {
        return new File(new File(new File(getContext().getCacheDir(), "share"), String.valueOf(slot)), name);
    }

    @PluginMethod
    public void stageFile(PluginCall call) {
        File file = staged(call.getInt("slot", 0), new File(call.getString("name", "photo")).getName());
        String data = call.getString("data"), video = call.getString("video");
        io.execute(() -> {
            try {
                if (data == null) {
                    deleteChildren(file.getParentFile());
                    file.getParentFile().mkdirs();
                }
                try (OutputStream out = new FileOutputStream(file, data != null)) {
                    if (data != null) out.write(android.util.Base64.decode(data, android.util.Base64.DEFAULT));
                    if (video != null) {
                        PhotosVideoReader reader = PhotosVideoReader.get(video);
                        if (reader == null) throw new IOException("Closed");
                        reader.copy(out);
                    }
                }
                call.resolve();
            } catch (IOException | RuntimeException e) {
                if (video != null) file.delete();
                call.reject("Could not prepare the file");
            }
        });
    }

    @PluginMethod
    public void saveVaultPhoto(PluginCall call) {
        String name = new File(call.getString("name", "photo.jpg")).getName();
        String mime = call.getString("mime", "image/jpeg");
        if (Build.VERSION.SDK_INT < 29 || !(mime.startsWith("image/") || mime.startsWith("video/"))) {
            call.reject("Saving photos and videos needs Android 10 or later");
            return;
        }
        io.execute(() -> {
            try {
                File file = staged(call.getInt("slot", 0), name);
                try (InputStream in = new FileInputStream(file)) {
                    saveStream(in, name, mime, file.length(), 1, 1);
                } finally {
                    file.delete();
                }
                call.resolve();
            } catch (IOException | RuntimeException e) {
                call.reject("Could not save media");
            }
        });
    }

    @PluginMethod
    public void saveToDevice(PluginCall call) {
        String url = call.getString("url", "");
        String name = call.getString("name");
        JSObject headers = call.getObject("headers", new JSObject());
        if (Build.VERSION.SDK_INT < 29) {
            call.reject("Saving needs Android 10 or later");
            return;
        }
        int index = call.getInt("index", 1);
        int total = call.getInt("total", 1);
        io.execute(() -> {
            try {
                Saved saved = save(url, name, headers, index, total);
                if (index >= total) notifySaved(saved, total);
                call.resolve();
            } catch (IOException | RuntimeException e) {
                notifySave(new NotificationCompat.Builder(getContext(), SAVE_CHANNEL)
                    .setSmallIcon(android.R.drawable.stat_notify_error)
                    .setContentTitle(getContext().getString(R.string.save_failed))
                    .setAutoCancel(true));
                call.reject(e.getMessage() == null ? "Could not save" : e.getMessage());
            }
        });
    }

    private static final String SAVE_CHANNEL = "downloads";
    private static final int SAVE_NOTIFICATION = 4;

    private static final class Saved {
        final Uri uri;
        final String mime;

        Saved(Uri uri, String mime) {
            this.uri = uri;
            this.mime = mime;
        }
    }

    private void notifySave(NotificationCompat.Builder builder) {
        NotificationManagerCompat manager = NotificationManagerCompat.from(getContext());
        if (!manager.areNotificationsEnabled()) return;
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(SAVE_CHANNEL) == null) {
            manager.createNotificationChannel(new NotificationChannel(SAVE_CHANNEL, getContext().getString(R.string.downloads_channel), NotificationManager.IMPORTANCE_LOW));
        }
        try {
            manager.notify(SAVE_NOTIFICATION, builder.setSilent(true).build());
        } catch (SecurityException ignored) {
        }
    }

    private void saveProgress(String name, int index, int total, long done, long size) {
        int percent = size > 0 ? (int) Math.min(100, done * 100 / size) : -1;
        JSObject event = new JSObject();
        event.put("index", index);
        event.put("total", total);
        event.put("percent", percent);
        notifyListeners("saveProgress", event);
        String title = total > 1
            ? getContext().getString(R.string.saving_many, index, total)
            : getContext().getString(R.string.saving_one, name);
        notifySave(new NotificationCompat.Builder(getContext(), SAVE_CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(title)
            .setContentText(percent >= 0 ? percent + "%" : null)
            .setProgress(100, Math.max(percent, 0), percent < 0)
            .setOngoing(true)
            .setOnlyAlertOnce(true));
    }

    private void notifySaved(Saved saved, int total) {
        Intent view = new Intent(Intent.ACTION_VIEW).setDataAndType(saved.uri, saved.mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        notifySave(new NotificationCompat.Builder(getContext(), SAVE_CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(total > 1 ? getContext().getString(R.string.saved_many, total) : getContext().getString(R.string.saved_one))
            .setContentText(getContext().getString(R.string.saved_tap))
            .setContentIntent(PendingIntent.getActivity(getContext(), 0, view, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT))
            .setAutoCancel(true));
    }

    @PluginMethod
    public void shareFiles(PluginCall call) {
        JSArray files = call.getArray("files", new JSArray());
        JSObject headers = call.getObject("headers", new JSObject());
        io.execute(() -> {
            try {
                File folder = new File(getContext().getCacheDir(), "share");
                folder.mkdirs();
                ArrayList<Uri> uris = new ArrayList<>();
                String common = null;
                for (int i = 0; i < files.length(); i++) {
                    JSONObject file = files.getJSONObject(i);
                    String mime = file.optString("mime");
                    File target;
                    if (mime.isEmpty()) {
                        String name = file.optString("name", "photo").replaceAll("[/\\\\]", "_");
                        File slot = new File(folder, String.valueOf(i));
                        deleteChildren(slot);
                        slot.mkdirs();
                        target = new File(slot, name);
                        mime = download(file.getString("url"), headers, target, i + 1, files.length());
                    } else {
                        target = staged(i, new File(file.getString("name")).getName());
                        if (!target.isFile()) throw new IOException("Could not share");
                    }
                    uris.add(FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", target));
                    String kind = mime.contains("/") ? mime.substring(0, mime.indexOf('/')) + "/*" : "*/*";
                    common = common == null || common.equals(kind) ? kind : "*/*";
                }
                if (uris.isEmpty()) {
                    call.reject("Nothing to share");
                    return;
                }
                Intent send = new Intent(uris.size() == 1 ? Intent.ACTION_SEND : Intent.ACTION_SEND_MULTIPLE);
                send.setType(common == null ? "*/*" : common);
                if (uris.size() == 1) send.putExtra(Intent.EXTRA_STREAM, uris.get(0));
                else send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent chooser = Intent.createChooser(send, null);
                chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                getActivity().runOnUiThread(() -> {
                    AppLock.trip(true);
                    getActivity().startActivity(chooser);
                    call.resolve();
                });
            } catch (IOException | JSONException | RuntimeException e) {
                call.reject(e.getMessage() == null ? "Could not share" : e.getMessage());
            }
        });
    }

    private String download(String url, JSONObject headers, File target, int index, int total) throws IOException {
        HttpURLConnection connection = SecureTransport.download(url, headers, null);
        try {
            int status = connection.getResponseCode();
            if (status >= 400) throw new IOException("The site answered " + status);
            long size = connection.getContentLengthLong();
            shareProgress(index, total, 0, size);
            try (InputStream in = connection.getInputStream(); OutputStream out = new FileOutputStream(target)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                long done = 0;
                long shown = 0;
                while ((read = in.read(buffer)) > 0) {
                    out.write(buffer, 0, read);
                    done += read;
                    long now = System.currentTimeMillis();
                    if (now - shown > 300) {
                        shown = now;
                        shareProgress(index, total, done, size);
                    }
                }
            }
            String type = connection.getContentType();
            return type == null ? "application/octet-stream" : type.split(";")[0].trim();
        } finally {
            connection.disconnect();
        }
    }

    private void shareProgress(int index, int total, long done, long size) {
        JSObject event = new JSObject();
        event.put("index", index);
        event.put("total", total);
        event.put("percent", size > 0 ? (int) Math.min(100, done * 100 / size) : -1);
        notifyListeners("shareProgress", event);
    }

    private static void deleteChildren(File folder) {
        File[] children = folder.listFiles();
        if (children != null) for (File child : children) {
            if (child.isDirectory()) deleteChildren(child);
            child.delete();
        }
    }

    private Saved save(String url, String name, JSONObject headers, int index, int total) throws IOException {
        HttpURLConnection connection = SecureTransport.download(url, headers, null);
        int status = connection.getResponseCode();
        if (status >= 400) throw new IOException("The site answered " + status);
        String type = connection.getContentType();
        String mime = type == null ? "application/octet-stream" : type.split(";")[0].trim();
        if (name == null || name.isEmpty())
            name = URLUtil.guessFileName(url, connection.getHeaderField("Content-Disposition"), mime);
        try (InputStream in = connection.getInputStream()) {
            return saveStream(in, name, mime, connection.getContentLengthLong(), index, total);
        } finally {
            connection.disconnect();
        }
    }

    private Saved saveStream(InputStream in, String name, String mime, long size, int index, int total) throws IOException {
        Uri collection;
        String folder;
        if (mime.startsWith("image/")) {
            collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
            folder = Environment.DIRECTORY_PICTURES + "/Photos";
        } else if (mime.startsWith("video/")) {
            collection = MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
            folder = Environment.DIRECTORY_MOVIES + "/Photos";
        } else {
            collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI;
            folder = Environment.DIRECTORY_DOWNLOADS;
        }
        ContentResolver resolver = getContext().getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, folder);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri item = resolver.insert(collection, values);
        if (item == null) throw new IOException("Could not create the file");
        saveProgress(name, index, total, 0, size);
        try (OutputStream out = resolver.openOutputStream(item)) {
            if (out == null) throw new IOException("Could not write the file");
            byte[] buffer = new byte[64 * 1024];
            int read;
            long done = 0;
            long shown = 0;
            while ((read = in.read(buffer)) > 0) {
                out.write(buffer, 0, read);
                done += read;
                long now = System.currentTimeMillis();
                if (now - shown > 300) {
                    shown = now;
                    saveProgress(name, index, total, done, size);
                }
            }
            if (size > 0 && done != size) throw new IOException("Incomplete media");
        } catch (IOException | RuntimeException e) {
            resolver.delete(item, null, null);
            throw e;
        }
        values.clear();
        values.put(MediaStore.MediaColumns.IS_PENDING, 0);
        resolver.update(item, values, null, null);
        return new Saved(item, mime);
    }
}
