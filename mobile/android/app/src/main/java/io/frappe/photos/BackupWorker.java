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
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.provider.MediaStore;
import androidx.annotation.NonNull;
import androidx.annotation.RequiresApi;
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
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.LongSupplier;
import org.json.JSONArray;

public class BackupWorker extends Worker {
    private static final String CHANNEL = "photos_backup";
    private static final int NOTIFICATION_ID = 4120;
    private static final int BATCH = 24;
    private static final int MAX_DROPS_IN_ROW = 3;
    private static final int PARALLEL = 3;
    private static final Semaphore ENCRYPTING = new Semaphore(2);
    private static final long LARGE_VIDEO = 50L << 20;
    private static final long RESUMABLE = 8L << 20;
    private static final long UPLOAD_LIFE = 24L * 60 * 60 * 1000;
    private static final long LARGE_RUN = 100L << 20;
    private byte[] key;
    static volatile boolean running;
    private static final ReentrantLock LOCK = new ReentrantLock();
    private volatile String skipped;
    private volatile String heldReason;
    private int heldShared;

    private final BackupStore store;
    private final BackupClient client;

    public BackupWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
        store = BackupStore.get(context);
        client = store == null ? null : new BackupClient(store);
    }

    static final class Item {
        final Uri uri;
        final String key, name, mime, folder, folderName;
        final long size, modified;
        Item(Uri uri, String key, String name, String mime, long size, long modified, String folder, String folderName) {
            this.uri = uri; this.key = key; this.name = name; this.mime = mime; this.size = size; this.modified = modified;
            this.folder = folder == null ? "" : folder; this.folderName = folderName == null ? "" : folderName;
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
        if (!LOCK.tryLock()) return Result.retry();
        skipped = null;
        running = true;
        try {
            PhotosBackupPlugin.emit(getApplicationContext());
            if (client.vaultKey.isEmpty()) {
                store.finished("Unlock encrypted photos to start backup");
                return Result.success();
            }
            key = android.util.Base64.decode(client.vaultKey, android.util.Base64.NO_WRAP);
            dropUploads(getApplicationContext(), System.currentTimeMillis() - UPLOAD_LIFE);
            String folder = client.uploadFolder();
            uploadShared(folder);
            store.attention(heldShared, heldReason);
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
        } catch (BackupClient.StorageFull e) {
            if (client.account.equals(store.account())) store.finished(e.getMessage());
            return Result.success();
        } catch (IOException | RuntimeException e) {
            if (!client.account.equals(store.account())) return Result.success();
            store.finished(e instanceof LowBattery ? e.getMessage() : "Encrypted backup interrupted. Will retry.");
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
                    || store.done() + store.attention() >= store.total()) return;
            store.finished("Encrypted backup interrupted. Will retry.");
        }
        BackupScheduler.runSoon(getApplicationContext(), store);
    }

    private void uploadShared(String folder) throws IOException {
        for (File file : SharedItems.list(getApplicationContext(), client.account)) {
            if (isStopped()) return;
            String name = SharedItems.originalName(file);
            String held = store.held("shared:" + file.getName());
            if (held != null) {
                heldShared++;
                heldReason = held;
                continue;
            }
            String mime = mimeOf(name);
            if (!(mime.startsWith("image/") || mime.startsWith("video/"))) {
                holdShared(file, name + ": Unsupported media format");
                continue;
            }
            String filename = VaultPhoto.filename(key, sha256(new FileInputStream(file)));
            try {
                if (client.verified(filename, file.length()) == null) {
                    uploadPhoto(folder, filename, () -> new FileInputStream(file), name, mime, file.length(), file.lastModified());
                }
            } catch (BackupClient.Rejected e) {
                holdShared(file, name + ": " + e.getMessage());
                continue;
            }
            client.checkAccount();
            file.delete();
        }
    }

    private void holdShared(File file, String reason) {
        store.hold("shared:" + file.getName(), reason);
        heldShared++;
        heldReason = reason;
    }

    private void uploadPhoto(String folder, String filename, VaultPhoto.Source source, String name, String mime,
                             long size, long modified) throws IOException {
        client.checkAccount();
        if (!VaultPhoto.supported(mime))
            throw new BackupClient.Rejected("Unsupported media format");
        boolean keep = size >= RESUMABLE && mime.startsWith("video/");
        File file = keep ? new File(uploads(getApplicationContext()), filename) : File.createTempFile("vault", ".penc", getApplicationContext().getCacheDir());
        File ticket = new File(file.getPath() + ".id");
        try {
            if (!keep || !file.exists()) {
                ticket.delete();
                encrypt(file, filename, source, name, mime, size, modified);
            }
            file.setLastModified(System.currentTimeMillis());
            String node = client.upload(folder, filename, file.length(), size, modified, ticket, (offset, length) -> readFile(file, offset, length));
            keep = false;
            sendDetails(node, VaultPhoto.details(source, mime));
            sendScreen(node, file, filename, source, mime, size);
        } catch (BackupClient.Rejected | BackupClient.StorageFull e) {
            keep = false;
            throw e;
        } finally {
            if (!keep) {
                file.delete();
                ticket.delete();
            }
        }
    }

    static File uploads(Context context) {
        File folder = new File(context.getCacheDir(), "uploads");
        folder.mkdirs();
        return folder;
    }

    static void dropUploads(Context context, long olderThan) {
        File[] files = uploads(context).listFiles();
        if (files != null) for (File file : files) if (file.lastModified() < olderThan) file.delete();
    }

    private void encrypt(File target, String filename, VaultPhoto.Source source, String name, String mime, long size, long modified) throws IOException {
        File file = new File(target.getPath() + ".part");
        try {
            try {
                ENCRYPTING.acquireUninterruptibly();
                try {
                    VaultPhoto.encrypt(file, key, filename, source, name, mime, size, modified);
                } finally {
                    ENCRYPTING.release();
                }
            } catch (IOException | RuntimeException e) {
                throw new BackupClient.Rejected("Could not encrypt this media file");
            }
            if (!file.renameTo(target)) throw new IOException("Could not prepare the upload");
        } finally {
            file.delete();
        }
    }

    private void sendScreen(String node, File sealed, String filename, VaultPhoto.Source source, String mime, long size) {
        try {
            String packet;
            ENCRYPTING.acquireUninterruptibly();
            try {
                packet = VaultPhoto.screen(sealed, key, filename, source, mime, size);
            } finally {
                ENCRYPTING.release();
            }
            if (packet != null) client.screen(node, packet);
        } catch (IOException | RuntimeException | OutOfMemoryError e) {
            android.util.Log.w("PhotosBackup", "The smaller copy was not saved");
        }
    }

    private void sendDetails(String node, String details) {
        if (details == null) return;
        try {
            client.index(node, details);
        } catch (IOException | RuntimeException e) {
            android.util.Log.w("PhotosBackup", "Place and camera were not saved");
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

    static List<Item> items(Context context, BackupStore store) {
        List<Item> items = new ArrayList<>();
        if (Build.VERSION.SDK_INT < 33 || granted(context, Manifest.permission.READ_MEDIA_IMAGES)
                || (Build.VERSION.SDK_INT >= 34 && granted(context, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)))
            items.addAll(query(context, MediaStore.Images.Media.EXTERNAL_CONTENT_URI, "image"));
        if (store.includeVideos() && (Build.VERSION.SDK_INT < 33 || granted(context, Manifest.permission.READ_MEDIA_VIDEO)
                || (Build.VERSION.SDK_INT >= 34 && granted(context, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED))))
            items.addAll(query(context, MediaStore.Video.Media.EXTERNAL_CONTENT_URI, "video"));
        return items;
    }

    private void backupGallery(String folder) throws IOException {
        List<Item> items = items(getApplicationContext(), store);
        Set<String> off = store.skippedFolders();
        items.removeIf(item -> off.contains(item.folder));
        items.sort((a, b) -> Long.compare(b.modified, a.modified));
        List<Item> pending = new ArrayList<>();
        AtomicInteger held = new AtomicInteger();
        for (Item item : items) {
            if (store.isDone(item.key)) continue;
            String reason = store.held(item.key);
            if (reason == null) {
                pending.add(item);
                continue;
            }
            held.incrementAndGet();
            heldReason = reason;
        }
        boolean large = largeRun(pending);
        AtomicInteger done = new AtomicInteger(items.size() - pending.size() - held.get());
        AtomicInteger dropsInRow = new AtomicInteger();
        AtomicReference<BackupClient.Dropped> dropped = new AtomicReference<>();
        AtomicReference<IOException> fatal = new AtomicReference<>();
        store.progress(items.size(), done.get());
        store.attention(heldShared + held.get(), heldReason);
        PhotosBackupPlugin.emit(getApplicationContext());
        if (large) setForegroundAsync(foregroundInfo(done.get(), items.size()));

        ExecutorService hashers = Executors.newFixedThreadPool(2);
        ExecutorService photos = Executors.newFixedThreadPool(PARALLEL);
        ExecutorService videos = Executors.newSingleThreadExecutor();
        List<Future<Void>> sending = new ArrayList<>();
        List<Future<Void>> sendingVideos = new ArrayList<>();
        try {
            for (int start = 0; start < pending.size(); start += BATCH) {
                if (isStopped() || !store.enabled()) break;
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
                List<String> hashes = results(hashers.invokeAll(hashing));
                List<String> wanted = missing(hashes);
                if (!wanted.isEmpty() && readsLocation(getApplicationContext())) useStoredCopies(hashers, batch, hashes, wanted);
                Map<String, Long> present = new HashMap<>();
                for (int i = 0; i < batch.size(); i++) {
                    String hash = hashes.get(i);
                    if (hash != null && !wanted.contains(hash)) present.put(hash, batch.get(i).size);
                }
                Set<String> proven = client.proven(present);
                List<Future<Void>> previous = sending;
                sending = new ArrayList<>();
                for (int i = 0; i < batch.size(); i++) {
                    Item item = batch.get(i);
                    String hash = hashes.get(i);
                    if (hash == null) continue;
                    boolean video = item.mime.startsWith("video/");
                    (video ? sendingVideos : sending).add((video ? videos : photos).submit(() -> {
                        if (batteryLow()) fatal.compareAndSet(null, new LowBattery());
                        if (isStopped() || !store.enabled() || fatal.get() != null || store.skippedFolders().contains(item.folder)) return null;
                        try {
                            if (wanted.contains(hash) || !proven.contains(hash) && client.verified(hash, item.size) == null) {
                                uploadPhoto(folder, hash, () -> {
                                    InputStream stream = open(getApplicationContext(), item);
                                    if (stream == null) throw new IOException("Could not read photo");
                                    return stream;
                                }, item.name, item.mime, item.size, item.modified);
                                dropsInRow.set(0);
                            }
                        } catch (BackupClient.Rejected e) {
                            synchronized (BackupStore.class) {
                                client.checkAccount();
                                heldReason = item.name + ": " + e.getMessage();
                                store.hold(item.key, heldReason);
                                store.attention(heldShared + held.incrementAndGet(), heldReason);
                            }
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
                        if (large) setForegroundAsync(foregroundInfo(now, items.size()));
                        return null;
                    }));
                }
                results(previous);
                if (fatal.get() != null) throw fatal.get();
            }
            results(sending);
            results(sendingVideos);
            if (fatal.get() != null) throw fatal.get();
            // Finish unrelated items first, then schedule a retry even for a single drop.
            if (dropped.get() != null) throw dropped.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            stop(hashers, photos, videos);
        }
    }

    private static final class LowBattery extends IOException {
        LowBattery() { super("Battery is low. Backup continues after charging."); }
    }

    private boolean batteryLow() {
        if (Build.VERSION.SDK_INT < 28 || getTags().contains(BackupScheduler.ASKED)) return false;
        Intent battery = getApplicationContext().registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        return battery != null && battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) == 0
            && battery.getBooleanExtra(BatteryManager.EXTRA_BATTERY_LOW, false);
    }

    private static void stop(ExecutorService... pools) {
        for (ExecutorService pool : pools) pool.shutdownNow();
        try {
            for (ExecutorService pool : pools) pool.awaitTermination(2, TimeUnit.MINUTES);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static boolean largeRun(List<Item> pending) {
        long bytes = 0;
        for (Item item : pending) {
            if (item.size > LARGE_VIDEO && item.mime.startsWith("video/")) return true;
            bytes += item.size;
        }
        return pending.size() > 50 || bytes > LARGE_RUN;
    }

    private List<String> missing(List<String> hashes) throws IOException {
        JSONArray request = new JSONArray();
        for (String hash : hashes) if (hash != null) request.put(hash);
        JSONArray missing = request.length() > 0 ? client.missing(request) : new JSONArray();
        List<String> names = new ArrayList<>();
        for (int i = 0; i < missing.length(); i++) names.add(missing.optString(i));
        return names;
    }

    @RequiresApi(31)
    private void useStoredCopies(ExecutorService pool, List<Item> batch, List<String> hashes, List<String> wanted)
            throws IOException, InterruptedException {
        List<Callable<String>> hashing = new ArrayList<>();
        for (int i = 0; i < batch.size(); i++) {
            Item item = batch.get(i);
            String original = hashes.get(i);
            hashing.add(() -> {
                if (original == null || !wanted.contains(original)) return original;
                String hash = hashWithoutLocation(getApplicationContext(), item);
                if (hash == null) return original;
                return VaultPhoto.filename(key, hash);
            });
        }
        List<String> redacted = results(pool.invokeAll(hashing));
        List<String> changed = new ArrayList<>();
        for (int i = 0; i < redacted.size(); i++) {
            if (redacted.get(i) != null && !redacted.get(i).equals(hashes.get(i))) changed.add(redacted.get(i));
        }
        List<String> missing = missing(changed);
        for (int i = 0; i < redacted.size(); i++) {
            if (!missing.contains(redacted.get(i))) hashes.set(i, redacted.get(i));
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

    static List<Item> query(Context context, Uri collection, String kind) {
        List<Item> items = new ArrayList<>();
        String[] columns = {
            MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.DATE_MODIFIED, MediaStore.MediaColumns.DATE_TAKEN,
            MediaStore.MediaColumns.BUCKET_ID, MediaStore.MediaColumns.BUCKET_DISPLAY_NAME,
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
                    taken > 0 ? taken : modified * 1000, cursor.getString(6), cursor.getString(7)));
            }
        }
        return items;
    }

    private String hashOf(Item item) { return hashOf(getApplicationContext(), item); }

    static boolean readsLocation(Context context) {
        return Build.VERSION.SDK_INT >= 31 && granted(context, Manifest.permission.ACCESS_MEDIA_LOCATION);
    }

    static InputStream open(Context context, Item item) throws IOException {
        ContentResolver resolver = context.getContentResolver();
        if (readsLocation(context)) {
            try {
                return resolver.openInputStream(MediaStore.setRequireOriginal(item.uri));
            } catch (UnsupportedOperationException ignored) {
            }
        }
        return resolver.openInputStream(item.uri);
    }

    @RequiresApi(31)
    private static String hashWithoutLocation(Context context, Item item) {
        try {
            ContentResolver resolver = context.getContentResolver();
            Uri uri = MediaStore.getRedactedUri(resolver, item.uri);
            InputStream in = uri == null ? null : resolver.openInputStream(uri);
            return in == null ? null : sha256(in);
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    static String hashOf(Context context, Item item) {
        try {
            InputStream in = open(context, item);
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

    private static byte[] readFile(File file, long offset, int length) throws IOException {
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
