package io.frappe.photos;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import androidx.biometric.BiometricManager;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Foreground only. Never reads or writes backup credentials. */
final class VaultTrust {
    static final int STRONG = BiometricManager.Authenticators.BIOMETRIC_STRONG;
    private static final String STORE = "AndroidKeyStore";
    private static final int IV_BYTES = 12;
    private static final int KEY_BYTES = 32;
    private static final int RECORD_BYTES = IV_BYTES + KEY_BYTES + 16;
    private final SharedPreferences records;
    private final String scope;
    private static final String DEVICE = "device:";
    private final boolean biometric;
    private final String binding;
    private final String alias;
    private final KeyStore store;

    VaultTrust(Context context, String scope) throws Exception {
        this(context, scope, null);
    }

    VaultTrust(Context context, String scope, Boolean savingMode) throws Exception {
        if (scope == null || !scope.matches("[0-9a-f]{64}")) throw new IllegalArgumentException();
        this.scope = scope;
        records = context.getSharedPreferences("photos_vault", Context.MODE_PRIVATE);
        biometric = savingMode != null ? savingMode : !records.getString(scope, "").startsWith(DEVICE);
        binding = binding(scope, biometric);
        alias = "photos.vault." + binding;
        store = KeyStore.getInstance(STORE);
        store.load(null);
    }

    static boolean available(Context context) {
        return BiometricManager.from(context).canAuthenticate(STRONG) == BiometricManager.BIOMETRIC_SUCCESS;
    }

    // Preserve existing biometric aliases and associated data. The marker only
    // selects a mode, it cannot change a Keystore key's authentication policy.
    static String binding(String scope, boolean biometric) {
        return biometric ? scope : DEVICE + scope;
    }

    boolean biometric() {
        return biometric;
    }

    private void deleteAlternate() throws Exception {
        String other = "photos.vault." + binding(scope, !biometric);
        if (store.containsAlias(other)) store.deleteEntry(other);
    }

    boolean saved() {
        try {
            return record().length == RECORD_BYTES && store.containsAlias(alias);
        } catch (Exception ignored) {
            return false;
        }
    }

    private byte[] record() {
        String value = records.getString(scope, "");
        return Base64.decode(biometric ? value : value.substring(DEVICE.length()), Base64.NO_WRAP);
    }

    void forget() throws Exception {
        boolean removed = records.edit().remove(scope).commit();
        store.deleteEntry(alias);
        deleteAlternate();
        if (!removed) throw new IllegalStateException();
    }

    private SecretKey generate() throws Exception {
        KeyGenParameterSpec.Builder spec = new KeyGenParameterSpec.Builder(alias,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setUserAuthenticationRequired(biometric);
        if (biometric) spec.setInvalidatedByBiometricEnrollment(true);
        // API 24–29 default to biometric authentication for every operation.
        if (biometric && Build.VERSION.SDK_INT >= 30) {
            spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG);
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
        generator.init(spec.build());
        return generator.generateKey();
    }

    Cipher prepare(boolean saving) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        SecretKey key = (SecretKey) store.getKey(alias, null);
        try {
            if (saving) cipher.init(Cipher.ENCRYPT_MODE, key == null ? generate() : key);
            else cipher.init(Cipher.DECRYPT_MODE, key, parameters(record()));
        } catch (KeyPermanentlyInvalidatedException e) {
            store.deleteEntry(alias);
            if (!saving) throw e;
            cipher.init(Cipher.ENCRYPT_MODE, generate());
        }
        return cipher;
    }

    void save(Cipher cipher, String encoded) throws Exception {
        byte[] key = Base64.decode(encoded, Base64.NO_WRAP);
        try {
            String wrapped = Base64.encodeToString(seal(cipher, binding, key), Base64.NO_WRAP);
            if (!records.edit().putString(scope, biometric ? wrapped : DEVICE + wrapped).commit())
                throw new IllegalStateException();
            // Invalidate old records only after the new one is durably saved.
            deleteAlternate();
        } finally {
            Arrays.fill(key, (byte) 0);
        }
    }

    String unlock(Cipher cipher) throws Exception {
        byte[] key = open(cipher, binding, record());
        try {
            return Base64.encodeToString(key, Base64.NO_WRAP);
        } finally {
            Arrays.fill(key, (byte) 0);
        }
    }

    static GCMParameterSpec parameters(byte[] record) {
        if (record.length != RECORD_BYTES) throw new IllegalArgumentException();
        return new GCMParameterSpec(128, record, 0, IV_BYTES);
    }

    static byte[] seal(Cipher cipher, String scope, byte[] key) throws GeneralSecurityException {
        if (key.length != KEY_BYTES || cipher.getIV().length != IV_BYTES) throw new IllegalArgumentException();
        cipher.updateAAD(scope.getBytes(StandardCharsets.US_ASCII));
        return ByteBuffer.allocate(RECORD_BYTES).put(cipher.getIV()).put(cipher.doFinal(key)).array();
    }

    static byte[] open(Cipher cipher, String scope, byte[] record) throws GeneralSecurityException {
        cipher.updateAAD(scope.getBytes(StandardCharsets.US_ASCII));
        return cipher.doFinal(record, IV_BYTES, RECORD_BYTES - IV_BYTES);
    }
}
