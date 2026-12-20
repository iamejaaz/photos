package io.frappe.photos;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.util.Base64;
import android.media.MediaMetadataRetriever;
import java.io.FileInputStream;
import java.security.SecureRandom;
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
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONException;
import org.json.JSONObject;

final class VaultPhoto {
    interface Source { InputStream open() throws IOException; }

    static String filename(byte[] key, String digest) throws IOException {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return hex(mac.doFinal(("PHE2:dedup:" + digest).getBytes(StandardCharsets.UTF_8))) + ".penc";
        } catch (GeneralSecurityException e) {
            throw new IOException(e);
        }
    }

    static String hex(byte[] bytes) {
        StringBuilder value = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) value.append(Character.forDigit((b & 255) >> 4, 16)).append(Character.forDigit(b & 15, 16));
        return value.toString();
    }

    static synchronized void encrypt(File target, byte[] key, String filename, Source source, String name, String mime,
                        long size, long date) throws IOException {
        if (size <= 0 || !filename.matches("[0-9a-f]{64}\\.penc")) throw new IOException("Invalid backup input");
        String id = filename.substring(0, 64);
        byte[] fileKey = new byte[32];
        new SecureRandom().nextBytes(fileKey);
        try (DataOutputStream out = new DataOutputStream(new FileOutputStream(target))) {
            JSONObject metadata = new JSONObject().put("name", name).put("mime", mime).put("size", size)
                .put("date", date).put("duration", 0);
            String thumbnail = mime.startsWith("video/") ? videoThumbnail(source, metadata) : thumbnail(source, metadata);
            metadata.put("thumb", thumbnail);
            if (!validPreview(metadata, size)) throw new IOException("Invalid preview metadata");
            byte[] preview = metadata.toString().getBytes(StandardCharsets.UTF_8);
            int length = 64 + 60 + preview.length + 28;
            if (length > 524288) throw new IOException("Thumbnail too large");
            out.writeBytes("PHE2");
            out.writeInt(length);
            out.writeBytes(id);
            out.write(packet(key, "key", id, out).doFinal(fileKey));
            out.write(packet(fileKey, "preview", id, out).doFinal(preview));
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] chunk = new byte[(int) Math.min(size, 4L << 20)];
            try (DataInputStream in = new DataInputStream(source.open())) {
                long index = 0;
                for (long left = size; left > 0; left -= chunk.length) {
                    if (Thread.currentThread().isInterrupted()) throw new IOException("Backup interrupted");
                    int count = (int) Math.min(chunk.length, left);
                    in.readFully(chunk, 0, count);
                    digest.update(chunk, 0, count);
                    out.write(packet(fileKey, "chunk", id + ":" + index++ + ":" + size, out).doFinal(chunk, 0, count));
                }
                if (in.read() != -1 || !filename.equals(filename(key, hex(digest.digest()))))
                    throw new IOException("Media changed during backup");
            }
        } catch (GeneralSecurityException | JSONException e) {
            throw new IOException("Could not encrypt media", e);
        } finally {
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
        if (size <= 0 || in.readInt() != 0x50484532) throw new InvalidBackup("Invalid backup header");
        int length = in.readInt();
        if (length <= 152 || length > 524288) throw new InvalidBackup("Invalid backup preview");
        byte[] identity = new byte[64];
        in.readFully(identity);
        String id = new String(identity, StandardCharsets.US_ASCII);
        if (!(id + ".penc").equals(title)) throw new InvalidBackup("Incorrect backup identity");
        byte[] fileKey = null;
        try {
            fileKey = open(in, key, "key:" + id, 60);
            byte[] preview = open(in, fileKey, "preview:" + id, length - 124);
            String json = new String(preview, StandardCharsets.UTF_8);
            if (!java.util.Arrays.equals(preview, json.getBytes(StandardCharsets.UTF_8)) ||
                    !validPreview(new JSONObject(json), size)) throw new InvalidBackup("Invalid backup metadata");
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long index = 0;
            for (long left = size; left > 0; left -= 4L << 20) {
                if (Thread.currentThread().isInterrupted()) throw new IOException("Backup interrupted");
                int count = (int) Math.min(left, 4L << 20);
                digest.update(open(in, fileKey, "chunk:" + id + ":" + index++ + ":" + size, count + 28));
            }
            if (in.read() != -1 || !title.equals(filename(key, hex(digest.digest()))))
                throw new InvalidBackup("Incorrect backup contents");
        } catch (GeneralSecurityException | JSONException e) {
            throw new InvalidBackup(e);
        } finally {
            if (fileKey != null) java.util.Arrays.fill(fileKey, (byte) 0);
        }
    }

    private static byte[] open(DataInputStream in, byte[] key, String context, int length)
            throws IOException, GeneralSecurityException {
        byte[] packet = new byte[length];
        in.readFully(packet);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"),
            new javax.crypto.spec.GCMParameterSpec(128, packet, 0, 12));
        cipher.updateAAD(("PHE2:" + context).getBytes(StandardCharsets.UTF_8));
        return cipher.doFinal(packet, 12, length - 12);
    }

    private static Cipher packet(byte[] key, String kind, String filename, DataOutputStream out)
            throws GeneralSecurityException, IOException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"));
        cipher.updateAAD(("PHE2:" + kind + ":" + filename).getBytes(StandardCharsets.UTF_8));
        byte[] nonce = cipher.getIV();
        if (nonce.length != 12) throw new IOException("Unsupported encryption provider");
        out.write(nonce);
        return cipher;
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
            return encode(frame, new Matrix());
        } finally {
            retriever.release();
        }
    }

    private static String thumbnail(Source source, JSONObject metadata) throws IOException, JSONException {
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        try (InputStream in = source.open()) { BitmapFactory.decodeStream(in, null, options); }
        int edge = Math.max(options.outWidth, options.outHeight);
        if (edge <= 0) throw new IOException("Unsupported image format");
        int width = options.outWidth, height = options.outHeight;
        options.inJustDecodeBounds = false;
        options.inSampleSize = Math.max(1, Integer.highestOneBit(edge / 480));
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
        return encode(image, transform);
    }

    private static String encode(Bitmap image, Matrix transform) throws IOException {
        float scale = Math.min(1f, 480f / Math.max(image.getWidth(), image.getHeight()));
        transform.postScale(scale, scale);
        Bitmap small = Bitmap.createBitmap(image, 0, 0, image.getWidth(), image.getHeight(), transform, true);
        if (image != small) image.recycle();
        ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
        if (!small.compress(Bitmap.CompressFormat.JPEG, 80, jpeg)) throw new IOException("Thumbnail failed");
        small.recycle();
        return Base64.encodeToString(jpeg.toByteArray(), Base64.NO_WRAP);
    }

    private VaultPhoto() {}
}
