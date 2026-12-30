package io.frappe.photos;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.util.Base64;
import android.media.MediaMetadataRetriever;
import java.io.FileInputStream;
import java.security.SecureRandom;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import com.goterl.lazysodium.SodiumAndroid;
import com.goterl.lazysodium.interfaces.SecretStream;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONException;
import org.json.JSONObject;

final class VaultPhoto {
    static final SodiumAndroid SODIUM = new SodiumAndroid();
    private static final int CHUNK = 4 << 20;
    private static final int NONCE = 24, MAC = 16;
    private static final int WRAP = NONCE + 32 + MAC;
    private static final int OVERHEAD = 64 + WRAP + NONCE + MAC;

    interface Source { InputStream open() throws IOException; }

    static String filename(byte[] key, String digest) throws IOException {
        if (key.length != 32) throw new IOException("Invalid backup key");
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return hex(mac.doFinal(("PHS1:dedup:" + digest).getBytes(StandardCharsets.UTF_8))) + ".penc";
        } catch (GeneralSecurityException e) {
            throw new IOException(e);
        }
    }

    static String hex(byte[] bytes) {
        StringBuilder value = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) value.append(Character.forDigit((b & 255) >> 4, 16)).append(Character.forDigit(b & 15, 16));
        return value.toString();
    }

    static void encrypt(File target, byte[] key, String filename, Source source, String name, String mime,
                        long size, long date) throws IOException {
        try {
            JSONObject metadata = new JSONObject().put("name", name).put("mime", mime).put("size", size)
                .put("date", date).put("duration", 0);
            String thumbnail = mime.startsWith("video/") ? videoThumbnail(source, metadata) : thumbnail(source, metadata);
            metadata.put("thumb", thumbnail);
            write(target, key, filename, source, metadata, size);
        } catch (JSONException e) {
            throw new IOException("Could not create backup metadata", e);
        }
    }

    static void write(File target, byte[] key, String filename, Source source, JSONObject metadata, long size)
            throws IOException {
        if (key.length != 32 || size <= 0 || !filename.matches("[0-9a-f]{64}\\.penc") || !validPreview(metadata, size))
            throw new IOException("Invalid backup input");
        String id = filename.substring(0, 64);
        byte[] preview = metadata.toString().getBytes(StandardCharsets.UTF_8);
        if (preview.length > 524288 - OVERHEAD) throw new IOException("Thumbnail too large");
        byte[] fileKey = new byte[32];
        SecretStream.State state = new SecretStream.State();
        new SecureRandom().nextBytes(fileKey);
        try (DataOutputStream out = new DataOutputStream(new FileOutputStream(target))) {
            out.writeBytes("PHS1");
            out.writeInt(OVERHEAD + preview.length);
            out.writeBytes(id);
            seal(out, key, "key:" + id, fileKey);
            seal(out, fileKey, "preview:" + id, preview);
            byte[] header = new byte[SecretStream.HEADERBYTES];
            if (SODIUM.crypto_secretstream_xchacha20poly1305_init_push(state, header, fileKey) != 0)
                throw new IOException("Could not start backup encryption");
            out.write(header);
            try (DataInputStream in = new DataInputStream(source.open())) {
                stream(in, out, state, size, filename, key);
            }
        } finally {
            state.clear();
            java.util.Arrays.fill(state.k, (byte) 0);
            java.util.Arrays.fill(fileKey, (byte) 0);
        }
    }

    static final class InvalidBackup extends IOException {
        InvalidBackup(String reason) { super(reason); }
        InvalidBackup(Exception cause) { super(cause); }
    }

    private static boolean integer(Object value, long minimum) {
        if (!(value instanceof Number)) return false;
        double number = ((Number) value).doubleValue();
        return number >= minimum && number <= 9007199254740991L && number == Math.rint(number);
    }

    static boolean supported(String mime) {
        return mime.matches("image/(jpeg|jpg|png|gif|bmp|webp|avif|heic|heif|heic-sequence|heif-sequence|tiff|x-adobe-dng|dng)")
            || mime.matches("video/(mp4|quicktime|webm|x-matroska|x-m4v|mpeg|3gpp|3gpp2|x-msvideo|mp2t)");
    }

    static boolean validPreview(JSONObject data, long size) {
        if (!(data.opt("name") instanceof String) || !(data.opt("mime") instanceof String)
                || !(data.opt("thumb") instanceof String) || !(data.opt("duration") instanceof Number)
                || !integer(data.opt("size"), 1) || data.optLong("size") != size
                || !integer(data.opt("width"), 1) || !integer(data.opt("height"), 1)
                || !integer(data.opt("date"), -9007199254740991L)) return false;
        String name = data.optString("name"), mime = data.optString("mime"), thumb = data.optString("thumb");
        if (name.isEmpty() || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.indexOf(0) >= 0
                || !thumb.startsWith("/9j/")) return false;
        double duration = data.optDouble("duration");
        if (!Double.isFinite(duration)) return false;
        if (!supported(mime) || (mime.startsWith("video/") ? duration <= 0 : duration != 0)) return false;
        try {
            byte[] jpeg = Base64.decode(thumb, Base64.NO_WRAP);
            int n = jpeg.length;
            return n >= 4 && jpeg[n-2] == (byte) 0xff && jpeg[n-1] == (byte) 0xd9
                && Base64.encodeToString(jpeg, Base64.NO_WRAP).equals(thumb);
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }

    static void verify(InputStream input, byte[] key, String title, long size) throws IOException {
        DataInputStream in = new DataInputStream(input);
        if (key.length != 32 || size <= 0 || in.readInt() != 0x50485331) throw new InvalidBackup("Invalid backup header");
        int length = in.readInt();
        if (length <= OVERHEAD || length > 524288) throw new InvalidBackup("Invalid backup preview");
        byte[] identity = new byte[64];
        in.readFully(identity);
        String id = new String(identity, StandardCharsets.US_ASCII);
        if (!(id + ".penc").equals(title)) throw new InvalidBackup("Incorrect backup identity");
        SecretStream.State state = new SecretStream.State();
        byte[] fileKey = null;
        try {
            fileKey = open(in, key, "key:" + id, WRAP);
            checkPreview(in, fileKey, id, length, size);
            byte[] header = new byte[SecretStream.HEADERBYTES];
            in.readFully(header);
            if (SODIUM.crypto_secretstream_xchacha20poly1305_init_pull(state, header, fileKey) != 0)
                throw new InvalidBackup("Invalid stream header");
            stream(in, null, state, size, title, key);
        } finally {
            state.clear();
            java.util.Arrays.fill(state.k, (byte) 0);
            if (fileKey != null) java.util.Arrays.fill(fileKey, (byte) 0);
        }
    }

    static String details(Source source, String mime) {
        if (!mime.startsWith("image/")) return null;
        try (InputStream in = source.open()) {
            ExifInterface exif = new ExifInterface(in);
            JSONObject details = new JSONObject();
            String camera = camera(exif.getAttribute(ExifInterface.TAG_MAKE), exif.getAttribute(ExifInterface.TAG_MODEL));
            if (!camera.isEmpty()) details.put("camera", camera);
            float[] point = new float[2];
            if (exif.getLatLong(point) && (point[0] != 0 || point[1] != 0)) {
                details.put("latitude", Math.round(point[0] * 1e6) / 1e6);
                details.put("longitude", Math.round(point[1] * 1e6) / 1e6);
            }
            return details.length() == 0 ? null : details.toString();
        } catch (IOException | JSONException | RuntimeException unreadable) {
            return null;
        }
    }

    static String camera(String make, String model) {
        String[] words = ((make == null ? "" : make) + " " + (model == null ? "" : model)).trim().split("\\s+");
        int start = 0;
        for (int i = words.length - 1; i > 0; i--) if (words[i].equalsIgnoreCase(words[0])) start = i;
        StringBuilder camera = new StringBuilder(words[start]);
        for (int i = start + 1; i < words.length; i++) camera.append(' ').append(words[i]);
        return camera.substring(0, Math.min(140, camera.length()));
    }

    static String index(byte[] key, String node, String details) throws IOException {
        ByteArrayOutputStream packet = new ByteArrayOutputStream();
        seal(new DataOutputStream(packet), key, "index:" + node, details.getBytes(StandardCharsets.UTF_8));
        return Base64.encodeToString(packet.toByteArray(), Base64.NO_WRAP);
    }

    static boolean proves(byte[] packet, long stored, byte[] key, String title, long size) {
        if (size <= 0 || packet.length <= OVERHEAD || !title.equals(new String(packet, 0, 64, StandardCharsets.US_ASCII) + ".penc")
                || stored != 8 + packet.length + SecretStream.HEADERBYTES + size + SecretStream.ABYTES * ((size + CHUNK - 1) / CHUNK)) return false;
        String id = title.substring(0, 64);
        byte[] fileKey = null;
        try (DataInputStream in = new DataInputStream(new ByteArrayInputStream(packet, 64, packet.length - 64))) {
            fileKey = open(in, key, "key:" + id, WRAP);
            checkPreview(in, fileKey, id, packet.length, size);
            return true;
        } catch (IOException e) {
            return false;
        } finally {
            if (fileKey != null) java.util.Arrays.fill(fileKey, (byte) 0);
        }
    }

    static boolean sameContent(InputStream input, long size, byte[] key, byte[] header, byte[] macs) throws IOException {
        if (size <= 0 || key.length != 32 || header.length != SecretStream.HEADERBYTES || macs.length != 8 * ((size + CHUNK - 1) / CHUNK)) return false;
        SecretStream.State state = new SecretStream.State();
        byte[] plain = new byte[(int) Math.min(size, CHUNK)], cipher = new byte[plain.length + SecretStream.ABYTES];
        try (DataInputStream in = new DataInputStream(input)) {
            if (SODIUM.crypto_secretstream_xchacha20poly1305_init_pull(state, header, key) != 0) return false;
            int at = 0;
            for (long left = size; left > 0; left -= CHUNK, at += 8) {
                int n = (int) Math.min(CHUNK, left);
                in.readFully(plain, 0, n);
                byte tag = left == n ? SecretStream.TAG_FINAL : SecretStream.TAG_MESSAGE;
                if (SODIUM.crypto_secretstream_xchacha20poly1305_push(state, cipher, null, plain, n, null, 0, tag) != 0) return false;
                for (int i = 0; i < 8; i++) if (cipher[n + 1 + i] != macs[at + i]) return false;
            }
            return in.read() == -1;
        } catch (java.io.EOFException changed) {
            return false;
        } finally {
            state.clear();
            java.util.Arrays.fill(state.k, (byte) 0);
            java.util.Arrays.fill(key, (byte) 0);
        }
    }

    private static void checkPreview(DataInputStream in, byte[] fileKey, String id, int length, long size) throws IOException {
        byte[] preview = open(in, fileKey, "preview:" + id, length - 64 - WRAP);
        String json = new String(preview, StandardCharsets.UTF_8);
        try {
            if (!java.util.Arrays.equals(preview, json.getBytes(StandardCharsets.UTF_8)) ||
                    !validPreview(new JSONObject(json), size)) throw new InvalidBackup("Invalid backup metadata");
        } catch (JSONException e) {
            throw new InvalidBackup(e);
        }
    }

    // Verify-only reads authenticate the same chunk boundaries and original digest as writes.
    private static void stream(DataInputStream in, DataOutputStream out, SecretStream.State state, long size,
                               String title, byte[] key) throws IOException {
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (GeneralSecurityException e) {
            throw new IOException(e);
        }
        byte[] plain = new byte[(int) Math.min(size, CHUNK)];
        byte[] cipher = new byte[plain.length + SecretStream.ABYTES];
        byte[] tag = new byte[1];
        for (long left = size; left > 0; left -= CHUNK) {
            if (Thread.currentThread().isInterrupted()) throw new IOException("Backup interrupted");
            int n = (int) Math.min(CHUNK, left), sealed = n + SecretStream.ABYTES;
            byte expected = left == n ? SecretStream.TAG_FINAL : SecretStream.TAG_MESSAGE;
            if (out != null) {
                in.readFully(plain, 0, n);
                if (SODIUM.crypto_secretstream_xchacha20poly1305_push(state, cipher, null, plain, n, null, 0, expected) != 0)
                    throw new IOException("Could not encrypt backup");
                out.write(cipher, 0, sealed);
            } else {
                in.readFully(cipher, 0, sealed);
                if (SODIUM.crypto_secretstream_xchacha20poly1305_pull(state, plain, null, tag, cipher, sealed, null, 0) != 0
                        || tag[0] != expected) throw new InvalidBackup("Invalid backup stream");
            }
            digest.update(plain, 0, n);
        }
        if (in.read() != -1 || !title.equals(filename(key, hex(digest.digest())))) {
            if (out != null) throw new IOException("Media changed during backup");
            throw new InvalidBackup("Incorrect backup contents");
        }
    }

    private static byte[] open(DataInputStream in, byte[] key, String context, int length) throws IOException {
        byte[] aad = ("PHS1:" + context).getBytes(StandardCharsets.UTF_8);
        byte[] nonce = new byte[NONCE], cipher = new byte[length - NONCE], plain = new byte[cipher.length - MAC];
        in.readFully(nonce);
        in.readFully(cipher);
        if (SODIUM.crypto_aead_xchacha20poly1305_ietf_decrypt(plain, null, null, cipher, cipher.length,
                aad, aad.length, nonce, key) != 0) throw new InvalidBackup("Invalid backup packet");
        return plain;
    }

    private static void seal(DataOutputStream out, byte[] key, String context, byte[] plain) throws IOException {
        byte[] aad = ("PHS1:" + context).getBytes(StandardCharsets.UTF_8);
        byte[] nonce = new byte[NONCE], cipher = new byte[plain.length + MAC];
        new SecureRandom().nextBytes(nonce);
        if (SODIUM.crypto_aead_xchacha20poly1305_ietf_encrypt(cipher, null, plain, plain.length,
                aad, aad.length, null, nonce, key) != 0) throw new IOException("Could not seal backup");
        out.write(nonce);
        out.write(cipher);
    }

    private static int dimension(String value) throws IOException {
        if (value == null) throw new IOException("Missing video metadata");
        try { return Integer.parseInt(value); }
        catch (NumberFormatException e) { throw new IOException("Invalid video metadata"); }
    }

    private static String videoThumbnail(Source source, JSONObject metadata) throws IOException, JSONException {
        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        try (InputStream in = source.open()) {
            if (!(in instanceof FileInputStream)) throw new IOException("Video not seekable");
            retriever.setDataSource(((FileInputStream) in).getFD());
            int width = dimension(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH));
            int height = dimension(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT));
            int duration = dimension(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION));
            if (width <= 0 || height <= 0 || duration <= 0) throw new IOException("Invalid video metadata");
            String rotation = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION);
            boolean rotated = "90".equals(rotation) || "270".equals(rotation);
            metadata.put("width", rotated ? height : width).put("height", rotated ? width : height)
                .put("duration", duration / 1000.0);
            Bitmap frame = android.os.Build.VERSION.SDK_INT >= 27
                ? retriever.getScaledFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 480, 480)
                : retriever.getFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
            if (frame == null) throw new IOException("Could not read video");
            return Base64.encodeToString(encode(frame, new Matrix(), 480, 80), Base64.NO_WRAP);
        } finally {
            retriever.release();
        }
    }

    private static String thumbnail(Source source, JSONObject metadata) throws IOException, JSONException {
        return Base64.encodeToString(shrink(source, metadata, 480, 80), Base64.NO_WRAP);
    }

    static String screen(File sealed, byte[] key, String filename, Source source, String mime, long size) throws IOException {
        boolean jpeg = mime.equals("image/jpeg") || mime.equals("image/jpg");
        if (jpeg ? size <= 1048576 : !mime.matches("image/(hei[cf]|tiff|dng|x-adobe-dng)")) return null;
        byte[] image;
        try { image = shrink(source, new JSONObject(), 2048, 85); }
        catch (JSONException e) { throw new IOException(e); }
        if (image.length > 2097088 || (jpeg && image.length >= size)) return null;
        byte[] plain = new byte[image.length + 1];
        plain[0] = (byte) (moves(source) ? 1 : 0);
        System.arraycopy(image, 0, plain, 1, image.length);
        String id = filename.substring(0, 64);
        byte[] fileKey;
        try (DataInputStream in = new DataInputStream(new FileInputStream(sealed))) {
            in.readFully(new byte[72]);
            fileKey = open(in, key, "key:" + id, 72);
        }
        try {
            ByteArrayOutputStream packet = new ByteArrayOutputStream();
            seal(new DataOutputStream(packet), fileKey, "screen:" + id, plain);
            return Base64.encodeToString(packet.toByteArray(), Base64.NO_WRAP);
        } finally {
            java.util.Arrays.fill(fileKey, (byte) 0);
        }
    }

    private static boolean moves(Source source) throws IOException {
        byte[] buffer = new byte[65536 + 16];
        int kept = 0;
        try (InputStream in = source.open()) {
            for (int read; (read = in.read(buffer, kept, 65536)) > 0; ) {
                String text = new String(buffer, 0, kept + read, StandardCharsets.ISO_8859_1);
                if (text.contains("MotionPhoto") || text.contains("MicroVideo")) return true;
                int end = kept + read;
                kept = Math.min(16, end);
                System.arraycopy(buffer, end - kept, buffer, 0, kept);
            }
        }
        return false;
    }

    private static byte[] shrink(Source source, JSONObject metadata, int limit, int quality) throws IOException, JSONException {
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        try (InputStream in = source.open()) { BitmapFactory.decodeStream(in, null, options); }
        int edge = Math.max(options.outWidth, options.outHeight);
        if (edge <= 0) throw new IOException("Unsupported image format");
        int width = options.outWidth, height = options.outHeight;
        options.inJustDecodeBounds = false;
        options.inSampleSize = Math.max(1, Integer.highestOneBit(edge / limit));
        Bitmap image;
        try (InputStream in = source.open()) { image = BitmapFactory.decodeStream(in, null, options); }
        if (image == null) throw new IOException("Could not read photo");
        Matrix transform = new Matrix();
        boolean rotated = false;
        try (InputStream in = source.open()) {
            int orientation = new ExifInterface(in).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1);
            rotated = orientation >= 5 && orientation <= 8;
            if (orientation == 2 || orientation == 4 || orientation == 5 || orientation == 7)
                transform.postScale(-1, 1);
            if (orientation == 3 || orientation == 4) transform.postRotate(180);
            if (orientation == 6 || orientation == 7) transform.postRotate(90);
            if (orientation == 5 || orientation == 8) transform.postRotate(270);
        } catch (IOException ignored) {}
        metadata.put("width", rotated ? height : width).put("height", rotated ? width : height);
        return encode(image, transform, limit, quality);
    }

    private static byte[] encode(Bitmap image, Matrix transform, int limit, int quality) throws IOException {
        float scale = Math.min(1f, (float) limit / Math.max(image.getWidth(), image.getHeight()));
        transform.postScale(scale, scale);
        Bitmap small = Bitmap.createBitmap(image, 0, 0, image.getWidth(), image.getHeight(), transform, true);
        if (image != small) image.recycle();
        ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
        if (!small.compress(Bitmap.CompressFormat.JPEG, quality, jpeg)) throw new IOException("Thumbnail failed");
        small.recycle();
        return jpeg.toByteArray();
    }

    private VaultPhoto() {}
}
