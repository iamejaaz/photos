package io.frappe.photos;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.ContextWrapper;
import android.content.SharedPreferences;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.Collections;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.After;
import org.junit.Test;

public class BackupStoreTest {
    private final Context target = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final String prefix = "test_" + UUID.randomUUID() + "_";
    private final Context app = new ContextWrapper(target) {
        @Override public SharedPreferences getSharedPreferences(String name, int mode) {
            return target.getSharedPreferences(prefix + name, mode);
        }
    };
    private final SharedPreferences fixture = app.getSharedPreferences("fixture", Context.MODE_PRIVATE);
    private final BackupStore.Provider provider = new BackupStore.Provider();

    @After public void removeFixtures() {
        target.deleteSharedPreferences(prefix + "fixture");
        target.deleteSharedPreferences(prefix + "photos_backup_stops");
    }

    @Test public void reconcileIncompleteMediaSnapshotBeforeReportingSuccess() throws Exception {
        BackupStore store = provider.get(app, () -> fixture);
        AtomicInteger generation = new AtomicInteger();
        AtomicInteger scans = new AtomicInteger();
        store.progress(2, 1);
        BackupWorker.scanGallery(store, generation::get, () -> {
            int visible = scans.incrementAndGet();
            store.progress(visible, visible);
        });
        assertEquals(2, store.total());
        assertEquals(2, store.done());

        scans.set(0);
        BackupWorker.scanGallery(store, generation::get, () -> {
            scans.incrementAndGet();
            generation.incrementAndGet();
        });
        assertEquals(2, scans.get());
        BackupWorker.scanGallery(store, generation::get, scans::incrementAndGet);
        assertEquals(3, scans.get());
    }

    @Test public void concurrentStartsShareOneSuccessfulRetry() throws Exception {
        AtomicInteger opens = new AtomicInteger();
        Callable<BackupStore> start = () -> provider.get(app, () -> {
            if (opens.incrementAndGet() == 1) throw new KeyPermanentlyInvalidatedException();
            return fixture;
        });
        ExecutorService pool = Executors.newFixedThreadPool(4);
        try {
            for (Future<BackupStore> result : pool.invokeAll(Collections.nCopies(8, start))) {
                assertNotNull(result.get());
                assertSame(result.get(), start.call());
            }
            assertEquals(2, opens.get());
        } finally {
            pool.shutdownNow();
        }
    }

    @Test public void deferredLogoutStopsOnlyTheMatchingAccountBeforeRecovery() {
        String site = "https://fixture.invalid";
        assertTrue(fixture.edit().putString("site", site).putString("refresh_token", "fixture-only")
            .putString("vault_key", "fixture-only").putBoolean("enabled", true).commit());
        assertTrue(provider.deferSignOut(app, "https://other.invalid"));
        assertTrue(provider.get(app, () -> fixture).signedIn());
        BackupStore.Provider restarted = new BackupStore.Provider();
        assertTrue(restarted.deferSignOut(app, site));
        BackupStore recovered = restarted.get(app, () -> fixture);
        assertFalse(recovered.signedIn());
        assertFalse(recovered.enabled());
        assertTrue(recovered.vaultKey().isEmpty());
    }

    @Test public void unavailableStorageNeverResetsAnAccountOrCachesFailure() {
        assertTrue(fixture.edit().putString("vault_key", "fixture-only").putBoolean("enabled", true).commit());
        AtomicInteger opens = new AtomicInteger();
        assertNull(provider.get(app, () -> {
            opens.incrementAndGet();
            throw new KeyPermanentlyInvalidatedException();
        }));
        assertEquals(2, opens.get());
        BackupStore recovered = provider.get(app, () -> fixture);
        assertEquals("fixture-only", recovered.vaultKey());
        assertTrue(recovered.enabled());
    }
}
