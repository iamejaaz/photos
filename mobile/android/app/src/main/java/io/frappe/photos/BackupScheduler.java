package io.frappe.photos;

import android.content.Context;
import android.os.Build;
import android.provider.MediaStore;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.OutOfQuotaPolicy;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import java.util.concurrent.TimeUnit;

final class BackupScheduler {
    static final String COPY = "photos-library-copy";
    static final String PERIODIC = "photos-backup-periodic";
    static final String NOW = "photos-backup-now";
    static final String WATCH = "photos-backup-watch";
    static final String SOON = "photos-backup-soon";
    private static final long RETRY_SECONDS = 30;

    static void schedule(Context context, BackupStore store) {
        WorkManager work = WorkManager.getInstance(context);
        if (store.legacyWorker()) {
            copy(context, ExistingWorkPolicy.KEEP);
        } else {
            work.cancelUniqueWork(COPY);
        }
        if (!store.signedIn() || !store.enabled()) {
            work.cancelUniqueWork(PERIODIC);
            work.cancelUniqueWork(WATCH);
            work.cancelUniqueWork(SOON);
            if (store.signedIn() && !SharedItems.list(context, store.account()).isEmpty()) runNow(context, store, false);
            return;
        }
        PeriodicWorkRequest periodic = new PeriodicWorkRequest.Builder(BackupWorker.class, 15, TimeUnit.MINUTES)
            .addTag(PERIODIC).setConstraints(network(store))
            .build();
        work.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.UPDATE, periodic);
        watch(context, store, ExistingWorkPolicy.REPLACE);
        runNow(context, store, false);
    }

    static void copy(Context context, ExistingWorkPolicy policy) {
        Constraints constraints = new Constraints.Builder().setRequiredNetworkType(NetworkType.UNMETERED)
            .setRequiresBatteryNotLow(true).setRequiresStorageNotLow(true).build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(BackupWorker.class)
            .addTag(COPY).setConstraints(constraints).build();
        WorkManager.getInstance(context).enqueueUniqueWork(COPY, policy, request);
    }

    static void runNow(Context context, BackupStore store, boolean anyNetwork) {
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(BackupWorker.class)
            .setConstraints(anyNetwork ? new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build() : network(store))
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(NOW, ExistingWorkPolicy.APPEND_OR_REPLACE, request);
    }

    static void runSoon(Context context, BackupStore store) {
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(BackupWorker.class)
            .setConstraints(network(store))
            .setInitialDelay(RETRY_SECONDS, TimeUnit.SECONDS)
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(SOON, ExistingWorkPolicy.APPEND_OR_REPLACE, request);
    }

    // A content trigger is one-shot. Queue its successor before handing the
    // scan to NOW so changes during upload can trigger another scan.
    static void mediaChanged(Context context, BackupStore store) {
        if (!store.signedIn() || !store.enabled()) return;
        watch(context, store, ExistingWorkPolicy.APPEND_OR_REPLACE);
        runNow(context, store, false);
    }

    private static void watch(Context context, BackupStore store, ExistingWorkPolicy policy) {
        if (!store.signedIn() || !store.enabled()) return;
        Constraints.Builder constraints = new Constraints.Builder()
            .setRequiredNetworkType(store.wifiOnly() ? NetworkType.UNMETERED : NetworkType.CONNECTED)
            .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
            .setTriggerContentUpdateDelay(10, TimeUnit.SECONDS)
            .setTriggerContentMaxDelay(2, TimeUnit.MINUTES);
        if (store.includeVideos()) constraints.addContentUriTrigger(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true);
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(BackupWorker.class)
            .addTag(WATCH).setConstraints(constraints.build()).build();
        WorkManager.getInstance(context).enqueueUniqueWork(WATCH, policy, request);
    }

    private static Constraints network(BackupStore store) {
        return new Constraints.Builder()
            .setRequiredNetworkType(store.wifiOnly() ? NetworkType.UNMETERED : NetworkType.CONNECTED)
            .build();
    }

    private BackupScheduler() {}
}
