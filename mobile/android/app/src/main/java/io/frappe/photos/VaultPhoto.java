package io.frappe.photos;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.util.Base64;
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
            return hex(mac.doFinal(("PHE1:dedup:" + digest).getBytes(StandardCharsets.UTF_8))) + ".penc";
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
        if (size <= 0 || size > Math.min(Runtime.getRuntime().maxMemory() / 5, Integer.MAX_VALUE - 32L))
            throw new IOException("Photo too large to encrypt on this device");
        byte[] plain = new byte[(int) size];
        try (DataInputStream in = new DataInputStream(source.open())) {
            in.readFully(plain);
            if (in.read() != -1) throw new IOException("Photo changed during backup");
        }
        try (DataOutputStream out = new DataOutputStream(new FileOutputStream(target))) {
            byte[] preview = new JSONObject().put("name", name).put("mime", mime).put("size", size)
                .put("date", date).put("thumb", thumbnail(() -> new ByteArrayInputStream(plain))).toString().getBytes(StandardCharsets.UTF_8);
            if (preview.length + 28 > 524288) throw new IOException("Thumbnail too large");
            out.writeBytes("PHE1");
            out.writeInt(preview.length + 28);
            out.write(packet(key, "preview", filename, out).doFinal(preview));
            Cipher cipher = packet(key, "original", filename, out);
            MessageDigest digest = MessageDigest.getInstance("SHA-1");
            if (!filename.equals(filename(key, hex(digest.digest(plain)))))
                throw new IOException("Photo changed during backup");
            out.write(cipher.doFinal(plain));
        } catch (GeneralSecurityException | JSONException e) {
            throw new IOException("Could not encrypt photo", e);
        }
    }

    private static Cipher packet(byte[] key, String kind, String filename, DataOutputStream out)
            throws GeneralSecurityException, IOException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"));
        cipher.updateAAD(("PHE1:" + kind + ":" + filename).getBytes(StandardCharsets.UTF_8));
        byte[] nonce = cipher.getIV();
        if (nonce.length != 12) throw new IOException("Unsupported encryption provider");
        out.write(nonce);
        return cipher;
    }

    private static String thumbnail(Source source) throws IOException {
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        try (InputStream in = source.open()) { BitmapFactory.decodeStream(in, null, options); }
        int edge = Math.max(options.outWidth, options.outHeight);
        if (edge <= 0) throw new IOException("Unsupported image format");
        options.inJustDecodeBounds = false;
        options.inSampleSize = Math.max(1, Integer.highestOneBit(edge / 480));
        Bitmap image;
        try (InputStream in = source.open()) { image = BitmapFactory.decodeStream(in, null, options); }
        if (image == null) throw new IOException("Could not read photo");
        Matrix transform = new Matrix();
        float scale = Math.min(1f, 480f / Math.max(image.getWidth(), image.getHeight()));
        transform.setScale(scale, scale);
        try (InputStream in = source.open()) {
            int orientation = new ExifInterface(in).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1);
            if (orientation == 2 || orientation == 4 || orientation == 5 || orientation == 7)
                transform.postScale(-1, 1);
            if (orientation == 3 || orientation == 4) transform.postRotate(180);
            if (orientation == 6 || orientation == 7) transform.postRotate(90);
            if (orientation == 5 || orientation == 8) transform.postRotate(270);
        } catch (IOException ignored) {}
        Bitmap small = Bitmap.createBitmap(image, 0, 0, image.getWidth(), image.getHeight(), transform, true);
        if (image != small) image.recycle();
        ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
        if (!small.compress(Bitmap.CompressFormat.JPEG, 80, jpeg)) throw new IOException("Thumbnail failed");
        small.recycle();
        return Base64.encodeToString(jpeg.toByteArray(), Base64.NO_WRAP);
    }

    private VaultPhoto() {}
}
