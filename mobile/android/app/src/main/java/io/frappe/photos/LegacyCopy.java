package io.frappe.photos;

import android.content.Context;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.util.Base64;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.text.SimpleDateFormat;
import java.util.Locale;
import java.util.function.BooleanSupplier;
import org.json.JSONArray;
import org.json.JSONObject;
import static io.frappe.photos.BackupClient.put;

final class LegacyCopy {
    // Yield to camera backups between pages. Only the server's verified marker
    // is authoritative. The cursor lets a bad file yield to later items.
    static boolean batch(Context context, BackupStore store, BackupClient client, BooleanSupplier stopped)
            throws IOException {
        long deadline = SystemClock.elapsedRealtime() + 45_000;
        client.checkVault();
        JSONObject query = new JSONObject();
        synchronized (BackupStore.class) {
            client.checkAccount();
            put(query, "user", store.user());
            put(query, "streaming", 1);
            put(query, "after", store.copyCursor());
        }
        JSONArray rows = client.legacy("pending", query).optJSONArray("message");
        if (rows == null || rows.length() > 24) throw new IOException("Invalid copy list");
        if (rows.length() == 0) {
            synchronized (BackupStore.class) {
                client.checkAccount();
                store.copyCursor("");
            }
            if (!query.optString("after").isEmpty()) throw new IOException("Retry missed copies");
            return false;
        }
        byte[] key = Base64.decode(client.vaultKey, Base64.NO_WRAP);
        int failures = 0;
        try {
            for (int i = 0; i < rows.length(); ++i) {
                if (stopped.getAsBoolean()) throw new IOException("Stopped");
                JSONObject row = rows.optJSONObject(i);
                if (row == null || row.optString("name").isEmpty()) throw new IOException("Invalid copy");
                try {
                    copy(context, client, key, query.optString("user"), row);
                } catch (BackupClient.SignedOut | BackupClient.ServerError e) {
                    throw e;
                } catch (IOException | RuntimeException error) {
                    synchronized (BackupStore.class) {
                        client.checkAccount();
                        store.copyCursor(row.optString("name"));
                    }
                    if (++failures == 3) throw error;
                }
                if (BackupWorker.running || SystemClock.elapsedRealtime() >= deadline) break;
            }
            if (failures > 0) throw new IOException("Retry skipped originals");
            return true;
        } finally {
            java.util.Arrays.fill(key, (byte) 0);
        }
    }

    // Unlink before writing any plaintext. Independent readers are sequential,
    // including the seekable descriptor required for video thumbnail extraction.
    static VaultPhoto.Source source(RandomAccessFile file) {
        return () -> {
            file.seek(0);
            return new ParcelFileDescriptor.AutoCloseInputStream(ParcelFileDescriptor.dup(file.getFD()));
        };
    }

    private static void copy(Context context, BackupClient client, byte[] key, String user, JSONObject row)
            throws IOException {
        long size = row.optLong("size");
        String mime = row.optString("mime");
        String parent = row.optString("parent_node");
        if (size <= 0 || size > (1L << 30) || !VaultPhoto.supported(mime) || parent.isEmpty())
            throw new IOException("Unsupported original");
        JSONObject source = new JSONObject();
        put(source, "user", user);
        put(source, "node", row.optString("name"));
        put(source, "blob", row.optString("blob"));
        File cache = context.getCacheDir();
        // Reserve space for both the unlinked original and the authenticated
        // upload, with room for the preview, stream tags and other app writes.
        if (cache.getUsableSpace() < size * 2 + (128L << 20))
            throw new IOException("Insufficient storage for encrypted copy");
        File temp = File.createTempFile("copy-", ".tmp", cache);
        try (RandomAccessFile file = new RandomAccessFile(temp, "rw")) {
            if (!temp.delete()) throw new IOException("Cannot secure temporary file");
            client.original(source, file, size);
            VaultPhoto.Source input = source(file);
            String title = VaultPhoto.filename(key, BackupWorker.sha256(input.open()));
            String node = client.verifiedNode(title, size);
            if (node == null) {
                long taken;
                try {
                    taken = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).parse(row.optString("taken")).getTime();
                } catch (java.text.ParseException e) {
                    throw new IOException("Invalid date", e);
                }
                File encrypted = File.createTempFile("copy-", ".penc", cache);
                try {
                    VaultPhoto.encrypt(encrypted, key, title, input, row.optString("title"), mime, size, taken);
                    client.uploadOnce(parent, title, encrypted.length(),
                        (offset, length) -> BackupWorker.readFile(encrypted, offset, length), new JSONObject(source.toString()));
                } catch (org.json.JSONException e) {
                    throw new IOException(e);
                } finally {
                    encrypted.delete();
                }
                node = client.verifiedNode(title, size);
                if (node == null) throw new IOException("Copy missing");
            }
            put(source, "copy", node);
            put(source, "title", title);
            if (!client.legacy("verified", source).optBoolean("message")) throw new IOException("Copy not acknowledged");
        }
    }
}
