package io.frappe.photos;

import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.graphics.ImageDecoder;
import android.os.Build;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;

@CapacitorPlugin(name = "PhotosMedia")
public class PhotosMediaPlugin extends Plugin {
    private static final int PHOTO_EDGE = 4096;

    @PluginMethod
    public void setSession(PluginCall call) {
        String origin = call.getString("origin", "");
        if (!origin.isEmpty() && !SecureTransport.isOrigin(origin)) {
            call.reject("Secure media site required");
            return;
        }
        String token = call.getString("token", "");
        boolean ended = token.isEmpty() || !origin.equals(PhotosMediaHandler.origin);
        synchronized (PhotosMediaHandler.class) {
            PhotosMediaHandler.origin = origin;
            PhotosMediaHandler.token = token;
        }
        if (ended) PhotosVideoReader.closeAll();
        call.resolve();
    }

    @PluginMethod
    public void openVideo(PluginCall call) {
        String path = call.getString("path", ""), mime = call.getString("mime", ""), id = UUID.randomUUID().toString();
        byte[] key = {};
        try {
            key = bytes(call, "key");
            if (!path.matches("/api/method/photos\\.api\\.[\\w.]+(\\?[^#\\s]*)?") || number(call, "chunk") != PhotosVideoReader.CHUNK) throw new IOException("Invalid video");
            PhotosVideoReader video = new PhotosVideoReader(PhotosMediaHandler.origin + path, mime.matches("video/[\\w.+-]+") ? mime : "application/octet-stream",
                key, bytes(call, "header"), bytes(call, "macs"), number(call, "start"), number(call, "size"),
                keptFolder(call), call.getObject("kept", new JSObject()).optBoolean("fresh"));
            PhotosVideoReader.add(id, video);
            PhotosVideoReader.POOL.execute(() -> {
                try {
                    video.open();
                    call.resolve(new JSObject().put("id", id).put("url", getBridge().getLocalUrl() + PhotosMediaHandler.PATH + "~video/" + id));
                } catch (IOException e) {
                    PhotosVideoReader.close(id);
                    call.reject("Unreadable video");
                }
            });
        } catch (IOException | IllegalArgumentException e) {
            call.reject("Invalid video");
        } finally {
            Arrays.fill(key, (byte) 0);
        }
    }

    @PluginMethod
    public void readVideo(PluginCall call) {
        PhotosVideoReader video = PhotosVideoReader.get(call.getString("id", ""));
        long from = number(call, "from"), to = number(call, "to");
        if (video == null || from < 0 || from >= to || to > video.size || to - from > PhotosVideoReader.CHUNK + (1 << 20)) {
            call.reject("Invalid range");
            return;
        }
        PhotosVideoReader.POOL.execute(() -> {
            try {
                byte[] data = new byte[(int) (to - from)];
                for (int at = 0; at < data.length; ) at += video.read(from + at, data, at, data.length - at);
                call.resolve(new JSObject().put("data", Base64.encodeToString(data, Base64.NO_WRAP)));
            } catch (IOException e) {
                call.reject("Unreadable video");
            }
        });
    }

    @PluginMethod
    public void wakeVideo(PluginCall call) {
        PhotosVideoReader video = PhotosVideoReader.get(call.getString("id", ""));
        if (video != null) video.wake();
        call.resolve();
    }

    @PluginMethod
    public void closeVideo(PluginCall call) {
        PhotosVideoReader.close(call.getString("id", ""));
        call.resolve();
    }

    @PluginMethod
    public void closeVideos(PluginCall call) {
        PhotosVideoReader.closeAll();
        call.resolve();
    }

    @PluginMethod
    public void decodePhoto(PluginCall call) {
        if (Build.VERSION.SDK_INT < 28) {
            call.reject("Unreadable photo");
            return;
        }
        PhotosVideoReader.POOL.execute(() -> {
            Bitmap photo = null;
            try {
                int[] size = new int[2];
                photo = ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes(call, "data"))), (decoder, info, source) -> {
                    size[0] = info.getSize().getWidth();
                    size[1] = info.getSize().getHeight();
                    double scale = Math.min(1, (double) PHOTO_EDGE / Math.max(size[0], size[1]));
                    decoder.setTargetSize(Math.max(1, (int) (size[0] * scale)), Math.max(1, (int) (size[1] * scale)));
                    decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB));
                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                });
                ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
                if (!photo.compress(Bitmap.CompressFormat.JPEG, 90, jpeg)) throw new IOException("Unreadable photo");
                call.resolve(new JSObject().put("data", Base64.encodeToString(jpeg.toByteArray(), Base64.NO_WRAP)).put("width", size[0]).put("height", size[1]));
            } catch (IOException | RuntimeException | OutOfMemoryError e) {
                call.reject("Unreadable photo");
            } finally {
                if (photo != null) photo.recycle();
            }
        });
    }

    private File keptFolder(PluginCall call) throws IOException {
        JSObject kept = call.getObject("kept");
        if (kept == null) return null;
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest((kept.optString("key") + "|" + kept.optString("stamp")).getBytes(StandardCharsets.UTF_8));
            return new File(new File(getContext().getCacheDir(), "media"), "video-" + Base64.encodeToString(hash, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING));
        } catch (NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
    }

    private static byte[] bytes(PluginCall call, String name) {
        return Base64.decode(call.getString(name, ""), Base64.NO_WRAP);
    }

    private static long number(PluginCall call, String name) {
        Object value = call.getData().opt(name);
        return value instanceof Integer || value instanceof Long ? ((Number) value).longValue() : -1;
    }

    @PluginMethod
    public void trim(PluginCall call) {
        Object rawBudget = call.getData().opt("budgetBytes");
        long budget = rawBudget instanceof Number ? ((Number) rawBudget).longValue() : Long.MAX_VALUE;
        File media = new File(getContext().getCacheDir(), "media");
        File[] folders = media.listFiles();
        if (folders == null) { call.resolve(); return; }
        long total = 0;
        List<File> others = new ArrayList<>();
        for (File folder : folders) {
            total += size(folder);
            others.add(folder);
        }
        others.sort((a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        for (File folder : others) {
            if (total <= budget) break;
            total -= size(folder);
            delete(folder);
        }
        call.resolve();
    }

    private static long size(File file) {
        if (!file.isDirectory()) return file.length();
        long total = 0;
        File[] children = file.listFiles();
        if (children != null) for (File child : children) total += size(child);
        return total;
    }

    private static void delete(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) delete(child);
        file.delete();
    }
}
