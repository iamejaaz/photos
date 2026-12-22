package io.frappe.photos;

import static org.junit.Assert.*;

import java.security.GeneralSecurityException;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.junit.Test;

public class VaultTrustTest {
    private static final String SCOPE = "a".repeat(64);
    private static final String MODE = "AES/GCM/NoPadding";
    private final SecretKey wrapping;
    private final Cipher cipher;

    public VaultTrustTest() throws Exception {
        wrapping = KeyGenerator.getInstance("AES").generateKey();
        cipher = Cipher.getInstance(MODE);
        cipher.init(Cipher.ENCRYPT_MODE, wrapping);
    }

    private byte[] unlock(String scope, byte[] record) throws Exception {
        Cipher reader = Cipher.getInstance(MODE);
        reader.init(Cipher.DECRYPT_MODE, wrapping, VaultTrust.parameters(record));
        return VaultTrust.open(reader, scope, record);
    }

    @Test public void sealedKeyIsBoundToScopeAndEntireRecord() throws Exception {
        byte[] key = new byte[32];
        byte[] record = VaultTrust.seal(cipher, SCOPE, key);
        assertEquals(60, record.length);
        assertArrayEquals(key, unlock(SCOPE, record));
        assertThrows(GeneralSecurityException.class, () -> unlock("b".repeat(64), record));
        for (int i = 0; i < record.length; i++) {
            byte[] altered = record.clone();
            altered[i] ^= 1;
            assertThrows(GeneralSecurityException.class, () -> unlock(SCOPE, altered));
        }
    }

    @Test public void changingModeCannotDowngradeOrReinterpretARecord() throws Exception {
        String automatic = VaultTrust.binding(SCOPE, false);
        String biometric = VaultTrust.binding(SCOPE, true);
        assertEquals(SCOPE, biometric);
        byte[] key = new byte[32];
        byte[] locked = VaultTrust.seal(cipher, biometric, key);
        assertThrows(GeneralSecurityException.class, () -> unlock(automatic, locked));
        cipher.init(Cipher.ENCRYPT_MODE, wrapping);
        byte[] saved = VaultTrust.seal(cipher, automatic, key);
        assertArrayEquals(key, unlock(automatic, saved));
        assertThrows(GeneralSecurityException.class, () -> unlock(biometric, saved));
    }

    @Test public void rejectsInvalidSizesAndScopes() {
        assertThrows(IllegalArgumentException.class, () -> VaultTrust.seal(cipher, SCOPE, new byte[31]));
        assertThrows(IllegalArgumentException.class, () -> VaultTrust.parameters(new byte[59]));
        assertThrows(IllegalArgumentException.class, () -> VaultTrust.parameters(new byte[61]));
        assertThrows(IllegalArgumentException.class, () -> new VaultTrust(null, "../"));
        assertThrows(IllegalArgumentException.class, () -> new VaultTrust(null, SCOPE.toUpperCase()));
    }
}
