package io.frappe.photos;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import androidx.work.ForegroundInfo;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.LongSupplier;
import org.json.JSONArray;

public class BackupWorker extends Worker {
    private static final String CHANNEL = "photos_backup";
    private static final int NOTIFICATION_ID = 4120;
    private static final int BATCH = 25;
    private static final int MAX_DROPS_IN_ROW = 3;
    private static final int PARALLEL = 3;
    private byte[] key;
    static volatile boolean running;
    private static final ReentrantLock COPY_LOCK = new ReentrantLock();
    private static final ReentrantLock LOCK = new ReentrantLock();
    private volatile String skipped;

    private final BackupStore store;
    private final BackupClient client;

    public BackupWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
        store = BackupStore.get(context);
        client = store == null ? null : new BackupClient(store);
    }

    static final class Item {
        final Uri uri;
        final String key, name, mime;
        final long size, modified;
        Item(Uri uri, String key, String name, String mime, long size, long modified) {
            this.uri = uri; this.key = key; this.name = name; this.mime = mime; this.size = size; this.modified = modified;
        }
    }

    @NonNull
    @Override
    public Result doWork() {
        if (store == null) return Result.retry();
        if (!store.signedIn() || !client.account.equals(store.account())) return Result.success();
        if (getTags().contains(BackupScheduler.WATCH)) {
            BackupScheduler.mediaChanged(getApplicationContext(), store);
            return Result.success();
        }
        if (getTags().contains(BackupScheduler.COPY)) {
            if (running || !COPY_LOCK.tryLock()) return Result.retry();
            try {
                if (!store.legacyWorker()) return Result.success();
                client.copyCancelled = () -> isStopped() || !store.enabled();
                if (LegacyCopy.batch(getApplicationContext(), store, client, this::isStopped)) {
                    BackupScheduler.copy(getApplicationContext(), androidx.work.ExistingWorkPolicy.APPEND_OR_REPLACE);
                }
                return Result.success();
            } catch (IOException | RuntimeException e) {
                return getRunAttemptCount() < 4 ? Result.retry() : Result.success();
            } finally {
                COPY_LOCK.unlock();
            }
        }
        if (!LOCK.tryLock()) return Result.retry();
        skipped = null;
        running = true;
        try {
            if (getTags().contains(BackupScheduler.PERIODIC) && store.legacyWorker())
                BackupScheduler.copy(getApplicationContext(), androidx.work.ExistingWorkPolicy.KEEP);
            PhotosBackupPlugin.emit(getApplicationContext());
            if (client.vaultKey.isEmpty()) {
                store.finished("Unlock encrypted photos to start backup");
                return Result.success();
            }
            key = android.util.Base64.decode(client.vaultKey, android.util.Base64.NO_WRAP);
            String folder = client.uploadFolder();
            uploadShared(folder);
            if (store.enabled() && hasPermission(getApplicationContext())) {
                scanGallery(store, this::generation, () -> {
                    client.checkAccount();
                    if (!isStopped() && store.enabled()) backupGallery(folder);
                });
            }
            synchronized (BackupStore.class) {
                client.checkAccount();
                if (isStopped()) return Result.retry();
                store.finished(skipped);
            }
            return Result.success();
        } catch (BackupClient.SignedOut e) {
            return Result.success();
        } catch (IOException | RuntimeException e) {
            if (!client.account.equals(store.account())) return Result.success();
            store.finished("Encrypted backup interrupted. Will retry.");
            if (!isStopped()) BackupScheduler.runSoon(getApplicationContext(), store);
            return Result.success();
        } finally {
            try {
                if (isStopped() || Thread.currentThread().isInterrupted()) retryIncomplete();
            } finally {
                running = false;
                LOCK.unlock();
                PhotosBackupPlugin.emit(getApplicationContext());
            }
        }
    }

    private void retryIncomplete() {
        synchronized (BackupStore.class) {
            if (!store.signedIn() || !store.enabled() || !client.account.equals(store.account())
                    || store.done() >= store.total()) return;
            store.finished("Encrypted backup interrupted. Will retry.");
        }
        BackupScheduler.runSoon(getApplicationContext(), store);
    }

    private void uploadShared(String folder) throws IOException {
        for (File file : SharedItems.list(getApplicationContext(), client.account)) {
            if (isStopped()) return;
            String name = SharedItems.originalName(file);
            String mime = mimeOf(name);
            if (!(mime.startsWith("image/") || mime.startsWith("video/"))) {
                skipped = "Unsupported media format";
                continue;
            }
            String filename = VaultPhoto.filename(key, sha256(new FileInputStream(file)));
            try {
                if (!client.verified(filename, file.length())) {
                    uploadPhoto(folder, filename, () -> new FileInputStream(file), name, mime, file.length(), file.lastModified());
                }
            } catch (BackupClient.Rejected e) {
                skipped = name + ": " + e.getMessage();
                continue;
            }
            client.checkAccount();
            file.delete();
        }
    }

    private void uploadPhoto(String folder, String filename, VaultPhoto.Source source, String name, String mime,
                             long size, long modified) throws IOException {
        client.checkAccount();
        if (!VaultPhoto.supported(mime))
            throw new BackupClient.Rejected("Unsupported media format");
        File file = File.createTempFile("vault", ".penc", getApplicationContext().getCacheDir());
        try {
            try {
                VaultPhoto.encrypt(file, key, filename, source, name, mime, size, modified);
            } catch (IOException | RuntimeException e) {
                throw new BackupClient.Rejected("Could not encrypt this media file");
            }
            client.upload(folder, filename, file.length(), size, (offset, length) -> readFile(file, offset, length));
        } finally {
            file.delete();
        }
    }

    private long generation() {
        if (Build.VERSION.SDK_INT < 30) return 0;
        return MediaStore.getGeneration(getApplicationContext(), MediaStore.VOLUME_EXTERNAL_PRIMARY);
    }

    interface Scan { void run() throws IOException; }

    // MediaStore can temporarily omit a file while it is being indexed.
    // Reconcile once, even if the first snapshot looked complete. Further
    // changes are handled by the independent media watcher.
    static void scanGallery(BackupStore store, LongSupplier generation, Scan scan) throws IOException {
        int previous = store.total();
        long before = generation.getAsLong();
        scan.run();
        if (store.total() < previous || generation.getAsLong() != before) scan.run();
    }

    private void backupGallery(String folder) throws IOException {
        List<Item> items = new ArrayList<>();
        if (Build.VERSION.SDK_INT < 33 || granted(getApplicationContext(), Manifest.permission.READ_MEDIA_IMAGES)
                || (Build.VERSION.SDK_INT >= 34 && granted(getApplicationContext(), Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)))
            items.addAll(query(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, "image"));
        if (store.includeVideos() && (Build.VERSION.SDK_INT < 33 || granted(getApplicationContext(), Manifest.permission.READ_MEDIA_VIDEO)
                || (Build.VERSION.SDK_INT >= 34 && granted(getApplicationContext(), Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED))))
            items.addAll(query(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, "video"));
        items.sort((a, b) -> Long.compare(b.modified, a.modified));
        List<Item> pending = new ArrayList<>();
        for (Item item : items) if (!store.isDone(item.key)) pending.add(item);
        AtomicInteger done = new AtomicInteger(items.size() - pending.size());
        AtomicInteger dropsInRow = new AtomicInteger();
        AtomicReference<BackupClient.Dropped> dropped = new AtomicReference<>();
        AtomicReference<IOException> fatal = new AtomicReference<>();
        store.progress(items.size(), done.get());
        PhotosBackupPlugin.emit(getApplicationContext());
        if (pending.size() > 50) setForegroundAsync(foregroundInfo(done.get(), items.size()));

        ExecutorService pool = Executors.newFixedThreadPool(PARALLEL);
        try {
            for (int start = 0; start < pending.size(); start += BATCH) {
                if (isStopped() || !store.enabled()) return;
                client.checkAccount();
                List<Item> batch = pending.subList(start, Math.min(pending.size(), start + BATCH));
                List<Callable<String>> hashing = new ArrayList<>();
                for (Item item : batch) hashing.add(() -> {
                    String hash = hashOf(item);
                    if (hash == null) {
                        skipped = "Could not read a photo";
                        return null;
                    }
                    return VaultPhoto.filename(key, hash);
                });
                List<String> hashes = results(pool.invokeAll(hashing));
                JSONArray request = new JSONArray();
                for (String hash : hashes) if (hash != null) request.put(hash);
                JSONArray missing = request.length() > 0 ? client.missing(request) : new JSONArray();
                List<String> wanted = new ArrayList<>();
                for (int i = 0; missing != null && i < missing.length(); i++) wanted.add(missing.optString(i));
                List<Callable<Void>> uploads = new ArrayList<>();
                for (int i = 0; i < batch.size(); i++) {
                    Item item = batch.get(i);
                    String hash = hashes.get(i);
                    if (hash == null) continue;
                    uploads.add(() -> {
                        if (isStopped() || fatal.get() != null) return null;
                        try {
                            if (wanted.contains(hash) || !client.verified(hash, item.size)) {
                                uploadPhoto(folder, hash, () -> {
                                    InputStream stream = getApplicationContext().getContentResolver().openInputStream(item.uri);
                                    if (stream == null) throw new IOException("Could not read photo");
                                    return stream;
                                }, item.name, item.mime, item.size, item.modified);
                                dropsInRow.set(0);
                            }
                        } catch (BackupClient.Rejected e) {
                            skipped = item.name + ": " + e.getMessage();
                            return null;
                        } catch (BackupClient.Dropped e) {
                            if (BackupClient.siteDown(e) || dropsInRow.incrementAndGet() >= MAX_DROPS_IN_ROW) fatal.compareAndSet(null, e);
                            else dropped.compareAndSet(null, e);
                            return null;
                        } catch (IOException e) {
                            fatal.compareAndSet(null, e);
                            return null;
                        }
                        synchronized (BackupStore.class) {
                            client.checkAccount();
                            store.markDone(item.key, hash);
                            store.progress(items.size(), done.incrementAndGet());
                        }
                        int now = done.get();
                        PhotosBackupPlugin.emit(getApplicationContext());
                        if (pending.size() > 50) setForegroundAsync(foregroundInfo(now, items.size()));
                        return null;
                    });
                }
                results(pool.invokeAll(uploads));
                if (fatal.get() != null) throw fatal.get();
            }
            // Finish unrelated items first, then schedule a retry even for a single drop.
            if (dropped.get() != null) throw dropped.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            pool.shutdownNow();
        }
    }

    private static <T> List<T> results(List<Future<T>> futures) throws IOException, InterruptedException {
        List<T> values = new ArrayList<>();
        for (Future<T> future : futures) {
            try {
                values.add(future.get());
            } catch (ExecutionException e) {
                Throwable cause = e.getCause();
                if (cause instanceof IOException) throw (IOException) cause;
                if (cause instanceof RuntimeException) throw (RuntimeException) cause;
                throw new IOException(cause);
            }
        }
        return values;
    }

    private List<Item> query(Uri collection, String kind) { return query(getApplicationContext(), collection, kind); }

    static List<Item> query(Context context, Uri collection, String kind) {
        List<Item> items = new ArrayList<>();
        String[] columns = {
            MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.DATE_MODIFIED, MediaStore.MediaColumns.DATE_TAKEN,
        };
        ContentResolver resolver = context.getContentResolver();
        try (Cursor cursor = resolver.query(collection, columns, null, null, null)) {
            if (cursor == null) return items;
            while (cursor.moveToNext()) {
                long id = cursor.getLong(0);
                long size = cursor.getLong(3);
                if (size <= 0) continue;
                long modified = cursor.getLong(4);
                long taken = cursor.getLong(5);
                String name = cursor.getString(1);
                String mime = cursor.getString(2);
                if (mime == null || !mime.startsWith(kind + "/")) mime = name == null ? "" : mimeOf(name);
                if (!mime.startsWith(kind + "/")) mime = "application/octet-stream";
                items.add(new Item(ContentUris.withAppendedId(collection, id), kind + ":" + id + ":" + size + ":" + modified,
                    name == null ? kind + "-" + id : name, mime, size,
                    taken > 0 ? taken : modified * 1000));
            }
        }
        return items;
    }

    private String hashOf(Item item) { return hashOf(getApplicationContext(), item); }

    static String hashOf(Context context, Item item) {
        try {
            InputStream in = context.getContentResolver().openInputStream(item.uri);
            return in == null ? null : sha256(in);
        } catch (IOException | SecurityException e) {
            return null;
        }
    }

    static String sha256(InputStream in) throws IOException {
        try (InputStream stream = in) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[256 * 1024];
            int read;
            while ((read = stream.read(buffer)) > 0) digest.update(buffer, 0, read);
            return VaultPhoto.hex(digest.digest());
        } catch (NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
    }

    static byte[] readFile(File file, long offset, int length) throws IOException {
        try (FileInputStream in = new FileInputStream(file)) {
            return readChannel(in.getChannel(), offset, length);
        }
    }

    private static byte[] readChannel(FileChannel channel, long offset, int length) throws IOException {
        ByteBuffer buffer = ByteBuffer.allocate(length);
        channel.position(offset);
        while (buffer.hasRemaining()) if (channel.read(buffer) < 0) throw new IOException("Truncated encrypted photo");
        return buffer.array();
    }

    static boolean hasPermission(Context context) {
        if (Build.VERSION.SDK_INT >= 34 && granted(context, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)) return true;
        if (Build.VERSION.SDK_INT >= 33) return granted(context, Manifest.permission.READ_MEDIA_IMAGES) || granted(context, Manifest.permission.READ_MEDIA_VIDEO);
        return granted(context, Manifest.permission.READ_EXTERNAL_STORAGE);
    }

    private static boolean granted(Context context, String permission) {
        return ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED;
    }

    private static String mimeOf(String name) {
        String ext = name.contains(".") ? name.substring(name.lastIndexOf('.') + 1).toLowerCase() : "";
        String mime = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return mime == null ? "application/octet-stream" : mime;
    }

    static PendingIntent openBackup(Context context) {
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse("io.frappe.photos://open/settings/backup"), context, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    @NonNull
    @Override
    public ForegroundInfo getForegroundInfo() { return store == null ? foregroundInfo(0, 0) : foregroundInfo(store.done(), store.total()); }

    private ForegroundInfo foregroundInfo(int done, int total) {
        Context context = getApplicationContext();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL) == null) {
            manager.createNotificationChannel(new NotificationChannel(CHANNEL, context.getString(R.string.backup_channel), NotificationManager.IMPORTANCE_LOW));
        }
        Notification notification = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_backup)
            .setContentTitle(context.getString(R.string.backup_running))
            .setContentText(context.getString(R.string.backup_progress, done, total))
            .setProgress(Math.max(total, 1), done, total == 0)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openBackup(context))
            .build();
        if (Build.VERSION.SDK_INT >= 29) return new ForegroundInfo(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        return new ForegroundInfo(NOTIFICATION_ID, notification);
    }
}
