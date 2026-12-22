package io.frappe.photos;

import static org.junit.Assert.*;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class BackupRecoveryTest {
    @Rule public TemporaryFolder folder = new TemporaryFolder();
    private final byte[] master = new byte[32];
    private final byte[] media = new byte[(4 << 20) + 10];

    @Test public void legacyQueueRequiresMatchingAccountAndPreservesExistingFiles() throws Exception {
        File root = folder.getRoot();
        File share = folder.newFile("pending__image.jpg");
        File partial = folder.newFile("waiting__video.mp4.part");
        File nested = folder.newFolder("other-account");
        List<File> files = SharedItems.queued(root);
        assertEquals(Arrays.asList(share), files);
        assertEquals(0, SharedItems.claim(root, files, "first", "second"));
        assertTrue(share.exists());
        assertEquals(1, SharedItems.claim(root, files, "first", "first"));
        assertTrue(SharedItems.queued(root).isEmpty());
        assertTrue(partial.exists());
        assertTrue(nested.exists());
        File collision = folder.newFile(share.getName());
        assertEquals(0, SharedItems.claim(root, SharedItems.queued(root), "first", "first"));
        assertTrue(collision.exists());
    }

    @Test public void legacySourceIsSeekableAndLeavesNoPlaintextPath() throws Exception {
        File original = folder.newFile();
        File encrypted = folder.newFile();
        try (java.io.RandomAccessFile file = new java.io.RandomAccessFile(original, "rw")) {
            assertTrue(original.delete());
            android.graphics.Bitmap image = android.graphics.Bitmap.createBitmap(64, 64, android.graphics.Bitmap.Config.ARGB_8888);
            java.io.ByteArrayOutputStream jpeg = new java.io.ByteArrayOutputStream();
            assertTrue(image.compress(android.graphics.Bitmap.CompressFormat.JPEG, 80, jpeg));
            file.write(jpeg.toByteArray());
            VaultPhoto.Source source = LegacyCopy.source(file);
            String title = VaultPhoto.filename(master, BackupWorker.sha256(source.open()));
            VaultPhoto.encrypt(encrypted, master, title, source, "image.jpg", "image/jpeg", file.length(), 1);
            try (java.io.InputStream in = new java.io.FileInputStream(encrypted)) {
                VaultPhoto.verify(in, master, title, file.length());
            }
            assertFalse(original.exists());
        }
    }

    private JSONArray previews() throws Exception {
        try (java.io.InputStream input = getClass().getResourceAsStream("/phs1-previews.json");
                java.util.Scanner scanner = new java.util.Scanner(input, "UTF-8")) {
            return new JSONArray(scanner.useDelimiter("\\A").next());
        }
    }

    @Test public void previewContract() throws Exception {
        JSONArray fixtures = previews();
        for (int i = 0; i < fixtures.length(); i++) {
            JSONObject row = fixtures.getJSONObject(i);
            assertEquals("case " + i, row.getBoolean("valid"), VaultPhoto.validPreview(row.getJSONObject("metadata"), 1));
        }
    }

    private void reject(String name, byte[] bytes) throws Exception {
        try {
            VaultPhoto.verify(new ByteArrayInputStream(bytes), master, name, media.length);
            fail("Invalid remote copy accepted");
        } catch (IOException expected) {}
    }

    @Test public void matchingNameStillRequiresAuthenticatedCompleteOriginal() throws Exception {
        String name = VaultPhoto.filename(master, VaultPhoto.hex(MessageDigest.getInstance("SHA-256").digest(media)));
        File file = folder.newFile();
        JSONObject metadata = previews().getJSONObject(0).getJSONObject("metadata").put("size", media.length);
        VaultPhoto.Source source = () -> new ByteArrayInputStream(media);
        VaultPhoto.write(file, master, name, source, metadata, media.length);
        byte[] valid = java.nio.file.Files.readAllBytes(file.toPath());
        VaultPhoto.verify(new ByteArrayInputStream(valid), master, name, media.length);
        for (int offset : new int[]{0, 8, 80, 150, 512, valid.length - 1}) {
            valid[offset] ^= 1;
            reject(name, valid);
            valid[offset] ^= 1;
        }
        reject(name, Arrays.copyOf(valid, valid.length - 1));
        reject(name, Arrays.copyOf(valid, valid.length + 1));
        media[0] ^= 1;
        try {
            VaultPhoto.write(file, master, name, source, metadata, media.length);
            fail("Changed original accepted");
        } catch (IOException expected) {}
    }
}
