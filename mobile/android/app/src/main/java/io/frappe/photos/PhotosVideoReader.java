package io.frappe.photos;

import com.goterl.lazysodium.interfaces.SecretStream;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

final class PhotosVideoReader {
    static final int CHUNK = 4 << 20;
    static final ExecutorService POOL = Executors.newCachedThreadPool();
    private static final int VIDEOS = 3, KEEP = 8, AHEAD = 2, RETRIES = 2, KEEP_BYTES = 200 << 20;
    private static final int MAC = 16, PREFIX = 8, STRIDE = CHUNK + SecretStream.ABYTES;
    private static final Map<String, PhotosVideoReader> OPEN = new LinkedHashMap<>(VIDEOS, 0.75f, true);

    final String mime;
    final long size;
    private final String url;
    private final byte[] key = new byte[SecretStream.KEYBYTES], macs, chain;
    private final long start, total;
    private final int last;
    private final File kept;
    private final boolean fresh;
    private final Map<Integer, Slot> slots = new LinkedHashMap<>(KEEP, 0.75f, true);
    private Set<Integer> wanted, copying = new HashSet<>();
    private boolean awake, closed;

    private static final class Slot {
        Future<?> job;
        byte[] bytes;
        int waiting;
        boolean failed;
        volatile boolean dropped;
    }

    static void add(String id, PhotosVideoReader video) {
        synchronized (OPEN) {
            while (OPEN.size() >= VIDEOS) close(OPEN.keySet().iterator().next());
            OPEN.put(id, video);
        }
    }

    static PhotosVideoReader get(String id) {
        synchronized (OPEN) { return OPEN.get(id); }
    }

    static void close(String id) {
        synchronized (OPEN) {
            PhotosVideoReader video = OPEN.remove(id);
            if (video != null) video.close();
        }
    }

    static void closeAll() {
        synchronized (OPEN) {
            for (PhotosVideoReader video : OPEN.values()) video.close();
            OPEN.clear();
        }
    }

    PhotosVideoReader(String url, String mime, byte[] key, byte[] header, byte[] macs, long start, long size, File kept, boolean fresh) throws IOException {
        long chunks = (size + CHUNK - 1) / CHUNK;
        if (size <= 0 || size > 1L << 53 || start < 0 || start > Integer.MAX_VALUE || key.length != SecretStream.KEYBYTES
                || header.length != SecretStream.HEADERBYTES || macs.length != chunks * PREFIX) throw new IOException("Invalid media stream");
        this.url = url;
        this.mime = mime;
        this.macs = macs;
        this.start = start;
        this.size = size;
        last = (int) chunks - 1;
        total = start + size + chunks * SecretStream.ABYTES;
        this.kept = total <= KEEP_BYTES ? kept : null;
        this.fresh = fresh;
        wanted = new HashSet<>(Arrays.asList(0, last));
        chain = new byte[macs.length];
        System.arraycopy(header, MAC, chain, 0, PREFIX);
        for (int at = PREFIX; at < chain.length; at++) chain[at] = (byte) (chain[at - PREFIX] ^ macs[at - PREFIX]);
        SecretStream.State state = new SecretStream.State();
        try {
            if (VaultPhoto.SODIUM.crypto_secretstream_xchacha20poly1305_init_pull(state, header, key) != 0) throw new IOException("Invalid media stream");
            System.arraycopy(state.k, 0, this.key, 0, this.key.length);
        } finally {
            wipe(state);
        }
    }

    void open() throws IOException {
        synchronized (this) { for (int index : wanted) slotFor(index); }
        read(0, new byte[1], 0, 1);
        read(size - 1, new byte[1], 0, 1);
    }

    synchronized void wake() {
        awake = true;
        notifyAll();
    }

    private synchronized void close() {
        closed = true;
        for (Slot slot : slots.values()) drop(slot);
        slots.clear();
        Arrays.fill(key, (byte) 0);
        notifyAll();
    }

    synchronized int read(long at, byte[] out, int off, int len) throws IOException {
        if (at < 0 || at >= size) throw new IOException("Invalid range");
        Slot slot = slotFor((int) (at / CHUNK));
        slot.waiting++;
        try {
            prune();
            while (slot.bytes == null && !slot.failed && !closed) wait();
            if (closed || slot.failed) throw new IOException("Unreadable video");
            int from = (int) (at % CHUNK), count = Math.min(len, slot.bytes.length - from);
            System.arraycopy(slot.bytes, from, out, off, count);
            return count;
        } catch (InterruptedException e) {
            throw new InterruptedIOException();
        } finally {
            slot.waiting--;
            prune();
        }
    }

    void copy(OutputStream out) throws IOException {
        byte[] buffer = new byte[1 << 16];
        try {
            for (long at = 0; at < size; ) {
                if (at % CHUNK == 0) copyFrom((int) (at / CHUNK));
                int read = read(at, buffer, 0, buffer.length);
                out.write(buffer, 0, read);
                at += read;
            }
        } finally {
            Arrays.fill(buffer, (byte) 0);
            synchronized (this) { copying = new HashSet<>(); }
        }
    }

    private synchronized void copyFrom(int index) throws IOException {
        copying = new HashSet<>();
        for (int each = index; each <= Math.min(index + AHEAD, last); each++) {
            copying.add(each);
            slotFor(each);
        }
    }

    InputStream play(long from) {
        return new InputStream() {
            private long at = from;
            private int index = -1;
            @Override public int read() throws IOException { byte[] one = new byte[1]; return read(one, 0, 1) < 0 ? -1 : one[0] & 255; }
            @Override public int read(byte[] buffer, int off, int len) throws IOException {
                if (at >= size) return -1;
                if (index != (int) (at / CHUNK)) seek(index = (int) (at / CHUNK));
                int read = PhotosVideoReader.this.read(at, buffer, off, len);
                at += read;
                return read;
            }
        };
    }

    private synchronized void seek(int index) throws IOException {
        try {
            while (index != 0 && index != last && !awake && !closed) wait();
        } catch (InterruptedException e) {
            throw new InterruptedIOException();
        }
        List<Integer> next = new ArrayList<>();
        next.add(index);
        for (int step = 1; index != 0 && step <= AHEAD && index + step <= last; step++) next.add(index + step);
        wanted = new HashSet<>(next);
        wanted.add(last);
        for (int each : next) slotFor(each);
        prune();
    }

    private Slot slotFor(int index) throws IOException {
        if (closed) throw new IOException("Closed");
        Slot found = slots.get(index);
        if (found != null) return found;
        Slot slot = new Slot();
        slot.job = POOL.submit(() -> load(index, slot));
        slots.put(index, slot);
        return slot;
    }

    private void prune() {
        for (Iterator<Map.Entry<Integer, Slot>> all = slots.entrySet().iterator(); all.hasNext(); ) {
            Map.Entry<Integer, Slot> entry = all.next();
            Slot slot = entry.getValue();
            if (slot.waiting > 0 || (slot.bytes == null ? wanted.contains(entry.getKey()) || copying.contains(entry.getKey()) : slots.size() <= KEEP)) continue;
            all.remove();
            drop(slot);
        }
    }

    private void drop(Slot slot) {
        slot.dropped = true;
        slot.job.cancel(true);
        if (slot.bytes != null) Arrays.fill(slot.bytes, (byte) 0);
    }

    private void load(int index, Slot slot) {
        byte[] bytes = null;
        try {
            bytes = decrypt(index, sealed(index, slot));
        } catch (IOException | InterruptedException | RuntimeException | OutOfMemoryError ignored) {}
        synchronized (this) {
            if (!slot.dropped) {
                slot.bytes = bytes;
                slot.failed = bytes == null;
                if (slot.failed) slots.remove(index);
                notifyAll();
            } else if (bytes != null) Arrays.fill(bytes, (byte) 0);
        }
    }

    private byte[] sealed(int index, Slot slot) throws IOException, InterruptedException {
        long from = start + (long) index * STRIDE;
        if (kept == null) return download(from, slot);
        File file = new File(kept, String.valueOf(index));
        int length = (int) (Math.min(from + STRIDE, total) - from);
        if (!fresh && file.length() == length) {
            try (DataInputStream in = new DataInputStream(new FileInputStream(file))) {
                byte[] saved = new byte[length];
                in.readFully(saved);
                kept.setLastModified(System.currentTimeMillis());
                return saved;
            } catch (IOException ignored) {}
        }
        byte[] bytes = download(from, slot);
        keep(file, bytes);
        return bytes;
    }

    private void keep(File file, byte[] bytes) {
        File part = null;
        try {
            if (!kept.isDirectory() && !kept.mkdirs()) return;
            part = File.createTempFile("part", null, kept);
            try (FileOutputStream out = new FileOutputStream(part)) { out.write(bytes); }
            if (part.renameTo(file)) part = null;
        } catch (IOException ignored) {
        } finally {
            if (part != null) part.delete();
        }
    }

    private byte[] download(long from, Slot slot) throws IOException, InterruptedException {
        byte[] bytes = new byte[(int) (Math.min(from + STRIDE, total) - from)];
        String range = from + "-" + (from + bytes.length - 1);
        for (int left = RETRIES; ; left--) {
            HttpURLConnection connection = null;
            boolean done = false;
            try {
                connection = SecureTransport.download(url, null, "bytes=" + range);
                if (connection.getResponseCode() != 206 || !("bytes " + range + "/" + total).equals(connection.getHeaderField("Content-Range")))
                    throw new IllegalStateException("Invalid media range");
                try (DataInputStream in = new DataInputStream(connection.getInputStream())) {
                    for (int at = 0; at < bytes.length; at += 65536) {
                        if (slot.dropped) throw new InterruptedException();
                        in.readFully(bytes, at, Math.min(65536, bytes.length - at));
                    }
                    if (in.read() != -1) throw new IllegalStateException("Invalid media length");
                }
                done = true;
                return bytes;
            } catch (IOException e) {
                if (left == 0 || slot.dropped) throw e;
            } finally {
                if (connection != null && !done) connection.disconnect();
            }
            Thread.sleep(1000);
        }
    }

    private byte[] decrypt(int index, byte[] sealed) throws IOException {
        for (int i = 0; i < PREFIX; i++)
            if (sealed[sealed.length - MAC + i] != macs[index * PREFIX + i]) throw new IOException("Invalid media stream");
        byte[] plain = new byte[sealed.length - SecretStream.ABYTES], tag = new byte[1];
        SecretStream.State state = new SecretStream.State();
        try {
            System.arraycopy(key, 0, state.k, 0, key.length);
            for (int i = 0; i < 4; i++) state.nonce[i] = (byte) (index + 1 >>> 8 * i);
            System.arraycopy(chain, index * PREFIX, state.nonce, 4, PREFIX);
            if (VaultPhoto.SODIUM.crypto_secretstream_xchacha20poly1305_pull(state, plain, null, tag, sealed, sealed.length, null, 0) != 0
                    || tag[0] != (index == last ? SecretStream.TAG_FINAL : SecretStream.TAG_MESSAGE)) throw new IOException("Invalid media stream");
            return plain;
        } finally {
            wipe(state);
        }
    }

    private static void wipe(SecretStream.State state) {
        state.clear();
        Arrays.fill(state.k, (byte) 0);
    }
}
