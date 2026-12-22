package io.frappe.photos;

import static org.junit.Assert.*;

import android.content.Context;
import android.util.Base64;
import androidx.test.platform.app.InstrumentationRegistry;
import java.security.SecureRandom;
import java.util.UUID;
import org.junit.Test;

public class VaultDeviceTest {
    @Test public void rememberWithoutBiometricsAndForget() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String scope = UUID.randomUUID().toString().replace("-", "").repeat(2);
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        String encoded = Base64.encodeToString(key, Base64.NO_WRAP);
        VaultTrust device = new VaultTrust(app, scope, false);
        try {
            device.save(device.prepare(true), encoded);
            VaultTrust reopened = new VaultTrust(app, scope);
            assertTrue(reopened.saved());
            assertFalse(reopened.biometric());
            assertEquals(encoded, reopened.unlock(reopened.prepare(false)));
        } finally {
            device.forget();
        }
        assertFalse(new VaultTrust(app, scope).saved());
    }
}
