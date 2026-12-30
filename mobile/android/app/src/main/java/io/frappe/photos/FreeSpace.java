package io.frappe.photos;

import android.app.PendingIntent;
import android.content.Context;
import android.net.Uri;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.annotation.RequiresApi;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.json.JSONArray;

@RequiresApi(31)
final class FreeSpace {
    private static final int BATCH = 24;
    static final int MOST = 1000;

    interface Progress { void at(int done, int total); }

    private final Context context;
    private final BackupStore store;
    private final String account;
    private final Map<String, BackupWorker.Item> found = new HashMap<>();
    private final Map<String, String> confirmed = new HashMap<>();
    volatile boolean stopped;

    FreeSpace(Context context, BackupStore store) {
        this.context = context;
        this.store = store;
        this.account = store.account();
    }

    private void check() throws IOException {
        if (stopped || !account.equals(store.account())) throw new IOException("Stopped");
    }

    JSArray find(Progress progress) throws IOException {
        BackupClient client = new BackupClient(store);
        if (client.vaultKey.isEmpty()) throw new IOException("Locked");
        byte[] key = Base64.decode(client.vaultKey, Base64.NO_WRAP);
        List<BackupWorker.Item> items = new ArrayList<>();
        for (BackupWorker.Item item : BackupWorker.items(context, store)) if (store.isDone(item.key)) items.add(item);
        JSArray result = new JSArray();
        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            for (int start = 0; start < items.size(); start += BATCH) {
                check();
                progress.at(start, items.size());
                List<BackupWorker.Item> batch = items.subList(start, Math.min(items.size(), start + BATCH));
                List<Callable<String>> hashing = new ArrayList<>();
                for (BackupWorker.Item item : batch) hashing.add(() -> stopped ? null : BackupWorker.hashOf(context, item));
                List<Future<String>> hashes = pool.invokeAll(hashing);
                Map<String, Long> sizes = new HashMap<>();
                List<String> titles = new ArrayList<>();
                for (int i = 0; i < batch.size(); i++) {
                    String hash = hashes.get(i).get();
                    String title = hash == null ? null : VaultPhoto.filename(key, hash);
                    titles.add(title);
                    if (title != null) sizes.put(title, batch.get(i).size);
                }
                check();
                Set<String> proven = client.proven(sizes);
                for (int i = 0; i < batch.size(); i++) {
                    if (titles.get(i) == null) continue;
                    BackupWorker.Item item = batch.get(i);
                    boolean stored = proven.contains(titles.get(i));
                    synchronized (this) {
                        found.put(item.key, item);
                        if (stored) confirmed.put(item.key, titles.get(i));
                    }
                    JSObject row = new JSObject();
                    row.put("id", item.key);
                    row.put("size", item.size);
                    row.put("taken", item.modified);
                    row.put("stored", stored);
                    result.put(row);
                }
            }
            check();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("Stopped");
        } catch (ExecutionException e) {
            throw new IOException(e);
        } finally {
            pool.shutdownNow();
        }
        return result;
    }

    boolean match(String id, byte[] key, byte[] header, byte[] macs) throws IOException {
        check();
        BackupWorker.Item item;
        synchronized (this) { item = found.get(id); }
        if (item == null) return false;
        try (InputStream in = BackupWorker.open(context, item)) {
            if (in == null || !VaultPhoto.sameContent(in, item.size, key, header, macs)) return false;
        }
        check();
        synchronized (this) { confirmed.put(id, ""); }
        return true;
    }

    List<BackupWorker.Item> removable(Set<String> ids) throws IOException {
        check();
        Map<BackupWorker.Item, String> known = new LinkedHashMap<>();
        for (BackupWorker.Item item : BackupWorker.items(context, store)) {
            String title;
            synchronized (this) { title = confirmed.get(item.key); }
            if (title != null && ids.contains(item.key) && known.size() < MOST) known.put(item, title);
        }
        JSONArray titles = new JSONArray();
        for (String title : known.values()) if (!title.isEmpty()) titles.put(title);
        Set<String> gone = new HashSet<>();
        if (titles.length() > 0) {
            JSONArray missing = new BackupClient(store).missing(titles);
            for (int i = 0; i < missing.length(); i++) gone.add(missing.optString(i));
        }
        check();
        known.values().removeAll(gone);
        return new ArrayList<>(known.keySet());
    }

    PendingIntent request(List<BackupWorker.Item> items) {
        List<Uri> uris = new ArrayList<>();
        for (BackupWorker.Item item : items) uris.add(item.uri);
        return MediaStore.createDeleteRequest(context.getContentResolver(), uris);
    }
}
