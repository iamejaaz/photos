package io.frappe.photos;

import static org.junit.Assert.*;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.List;
import javax.crypto.Cipher;
import javax.crypto.spec.SecretKeySpec;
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

    private void seal(DataOutputStream out, byte[] key, String aad, byte[] plain) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"));
        cipher.updateAAD(("PHE2:" + aad).getBytes(StandardCharsets.UTF_8));
        out.write(cipher.getIV());
        out.write(cipher.doFinal(plain));
    }

    private byte[] fixture(String title) throws Exception {
        byte[] fileKey = new byte[32];
        Arrays.fill(fileKey, (byte) 5);
        String id = title.substring(0, 64);
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        DataOutputStream out = new DataOutputStream(bytes);
        byte[] preview = ("{\"size\":" + media.length + "}").getBytes(StandardCharsets.UTF_8);
        out.writeBytes("PHE2");
        out.writeInt(152 + preview.length);
        out.writeBytes(id);
        seal(out, master, "key:" + id, fileKey);
        seal(out, fileKey, "preview:" + id, preview);
        seal(out, fileKey, "chunk:" + id + ":0:" + media.length, Arrays.copyOf(media, 4 << 20));
        seal(out, fileKey, "chunk:" + id + ":1:" + media.length, Arrays.copyOfRange(media, 4 << 20, media.length));
        return bytes.toByteArray();
    }

    private void reject(String name, byte[] bytes) throws Exception {
        try {
            VaultPhoto.verify(new ByteArrayInputStream(bytes), master, name, media.length);
            fail("Invalid remote copy accepted");
        } catch (IOException expected) {}
    }

    @Test public void matchingNameStillRequiresAuthenticatedCompleteOriginal() throws Exception {
        String name = VaultPhoto.filename(master, VaultPhoto.hex(MessageDigest.getInstance("SHA-256").digest(media)));
        byte[] valid = fixture(name);
        VaultPhoto.verify(new ByteArrayInputStream(valid), master, name, media.length);
        for (int offset : new int[]{0, 8, 80, 150, 512, valid.length - 1}) {
            valid[offset] ^= 1;
            reject(name, valid);
            valid[offset] ^= 1;
        }
        reject(name, Arrays.copyOf(valid, valid.length - 1));
        reject(name, Arrays.copyOf(valid, valid.length + 1));
        media[0] ^= 1;
        reject(name, fixture(name));
    }
}
