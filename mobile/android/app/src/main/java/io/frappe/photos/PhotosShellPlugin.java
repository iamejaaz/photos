package io.frappe.photos;

import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Base64;
import android.view.PixelCopy;
import android.view.View;
import android.view.Window;
import androidx.core.content.pm.PackageInfoCompat;
import androidx.credentials.CreateCredentialResponse;
import androidx.credentials.CreatePublicKeyCredentialRequest;
import androidx.credentials.CreatePublicKeyCredentialResponse;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.GetPublicKeyCredentialOption;
import androidx.credentials.PublicKeyCredential;
import androidx.credentials.exceptions.CreateCredentialException;
import androidx.credentials.exceptions.GetCredentialException;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import org.json.JSONObject;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.FileProvider;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import javax.crypto.Cipher;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "PhotosShell")
public class PhotosShellPlugin extends Plugin {
    static final int AUTHENTICATORS = BiometricManager.Authenticators.BIOMETRIC_WEAK
        | BiometricManager.Authenticators.DEVICE_CREDENTIAL;
    static boolean darkWindow;
    private static PhotosShellPlugin loaded;
    private static int sharedWaiting;

    @Override
    public void load() {
        loaded = this;
        announceShared(0);
    }

    static synchronized void announceShared(int count) {
        sharedWaiting += count;
        if (loaded == null || sharedWaiting == 0) return;
        JSObject data = new JSObject();
        data.put("count", sharedWaiting);
        sharedWaiting = 0;
        loaded.notifyListeners("shared", data, true);
    }

    @PluginMethod
    public void passkey(PluginCall call) {
        getActivity().runOnUiThread(() -> AppLock.whenOpen(() -> {
            try {
                Uri page = Uri.parse(getBridge().getWebView().getUrl());
                if (!"https".equals(page.getScheme()) || !"localhost".equals(page.getHost()))
                    throw new SecurityException();
                String request = call.getString("request");
                AppLock.trip(true);
                CredentialManager manager = CredentialManager.create(getActivity());
                if (call.getBoolean("create", false)) {
                    manager.createCredentialAsync(getActivity(), new CreatePublicKeyCredentialRequest(request),
                        null, ContextCompat.getMainExecutor(getActivity()),
                        new CredentialManagerCallback<CreateCredentialResponse, CreateCredentialException>() {
                            public void onResult(CreateCredentialResponse result) {
                                if (result instanceof CreatePublicKeyCredentialResponse)
                                    passkeyResult(call, ((CreatePublicKeyCredentialResponse) result).getRegistrationResponseJson());
                                else call.reject("Passkey unavailable");
                            }
                            public void onError(CreateCredentialException error) {
                                AppLock.trip(false);
                                call.reject("Passkey unavailable");
                            }
                        });
                } else {
                    GetCredentialRequest options = new GetCredentialRequest.Builder()
                        .addCredentialOption(new GetPublicKeyCredentialOption(request)).build();
                    manager.getCredentialAsync(getActivity(), options, null, ContextCompat.getMainExecutor(getActivity()),
                        new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                            public void onResult(GetCredentialResponse result) {
                                if (result.getCredential() instanceof PublicKeyCredential)
                                    passkeyResult(call, ((PublicKeyCredential) result.getCredential()).getAuthenticationResponseJson());
                                else call.reject("Passkey unavailable");
                            }
                            public void onError(GetCredentialException error) {
                                AppLock.trip(false);
                                call.reject("Passkey unavailable");
                            }
                        });
                }
            } catch (Exception error) {
                AppLock.trip(false);
                call.reject("Passkey unavailable");
            }
        }));
    }

    private void passkeyResult(PluginCall call, String json) {
        AppLock.trip(false);
        try {
            JSONObject response = new JSONObject(json);
            JSObject out = new JSObject();
            out.put("id", response.getString("rawId"));
            JSONObject extensions = response.optJSONObject("clientExtensionResults");
            JSONObject prf = extensions == null ? null : extensions.optJSONObject("prf");
            JSONObject results = prf == null ? null : prf.optJSONObject("results");
            if (results != null) out.put("output", results.getString("first"));
            call.resolve(out);
        } catch (Exception error) {
            call.reject("Passkey unavailable");
        }
    }

    @PluginMethod
    public void screenLockAvailable(PluginCall call) {
        JSObject result = new JSObject();
        result.put("available", BiometricManager.from(getContext()).canAuthenticate(AUTHENTICATORS) == BiometricManager.BIOMETRIC_SUCCESS);
        call.resolve(result);
    }

    @PluginMethod
    public void confirmScreenLock(PluginCall call) {
        prompt(call, null, null, false);
    }

    @PluginMethod
    public void appLock(PluginCall call) {
        JSObject result = new JSObject();
        result.put("delay", AppLock.delay(getContext()));
        result.put("available", AppLock.secure(getContext()));
        result.put("blocksScreenshots", Build.VERSION.SDK_INT < 33);
        call.resolve(result);
    }

    @PluginMethod
    public void setAppLock(PluginCall call) {
        if (AppLock.secure(getContext())) {
            prompt(call, null, null, false);
            return;
        }
        boolean off = call.getInt("delay", -1) < 0;
        if (off) getActivity().runOnUiThread(() -> ((MainActivity) getActivity()).saveAppLock(-1));
        JSObject result = new JSObject();
        result.put("confirmed", off);
        call.resolve(result);
    }

    @PluginMethod
    public void vaultTrustStatus(PluginCall call) {
        JSObject result = new JSObject();
        try {
            VaultTrust vault = new VaultTrust(getContext(), call.getString("scope"));
            result.put("available", VaultTrust.available(getContext()));
            boolean saved = vault.saved();
            result.put("saved", saved);
            result.put("biometric", saved && vault.biometric());
        } catch (Exception e) {
            result.put("available", false);
            result.put("saved", false);
            result.put("biometric", false);
        }
        call.resolve(result);
    }

    @PluginMethod
    public void saveVaultKey(PluginCall call) {
        if (!call.getString("key", "").matches("[A-Za-z0-9+/]{43}=")) {
            call.reject("Invalid Photos key");
            return;
        }
        authenticateVault(call, true);
    }

    @PluginMethod
    public void unlockVaultKey(PluginCall call) {
        authenticateVault(call, false);
    }

    @PluginMethod
    public void forgetVaultKey(PluginCall call) {
        try {
            String scope = call.getString("scope");
            VaultTrust vault = new VaultTrust(getContext(), scope);
            if (pendingPrompt != null && scope.equals(pendingPrompt.getString("scope"))) {
                forgotten = true;
                getActivity().runOnUiThread(() -> {
                    BiometricPrompt current = activePrompt;
                    if (current != null) current.cancelAuthentication();
                });
            }
            vault.forget();
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not forget Photos key");
        }
    }

    private void authenticateVault(PluginCall call, boolean saving) {
        try {
            if (pendingPrompt != null) throw new IllegalStateException();
            VaultTrust vault = new VaultTrust(getContext(), call.getString("scope"),
                saving ? call.getBoolean("biometric", true) : null);
            if (vault.biometric()) {
                if (!VaultTrust.available(getContext())) throw new IllegalStateException();
                prompt(call, vault, vault.prepare(saving), saving);
            } else {
                completeVault(call, vault, vault.prepare(saving), saving);
            }
        } catch (Exception e) {
            call.reject("Photos unlock unavailable");
        }
    }

    private void completeVault(PluginCall call, VaultTrust vault, Cipher cipher, boolean saving) throws Exception {
        JSObject data = new JSObject();
        if (saving) vault.save(cipher, call.getString("key"));
        else data.put("key", vault.unlock(cipher));
        call.resolve(data);
    }

    // AndroidX shares one prompt callback per activity. Serialize all prompts on the bridge thread.
    private PluginCall pendingPrompt;
    private volatile BiometricPrompt activePrompt;
    private boolean forgotten;

    private void prompt(PluginCall call, VaultTrust vault, Cipher cipher, boolean saving) {
        if (pendingPrompt != null) {
            call.reject("Authentication in progress");
            return;
        }
        pendingPrompt = call;
        forgotten = false;
        FragmentActivity activity = getActivity();
        BiometricPrompt.AuthenticationCallback callback = new BiometricPrompt.AuthenticationCallback() {
            @Override
            public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                AppLock.trip(false);
                if (pendingPrompt != call) return;
                pendingPrompt = null;
                activePrompt = null;
                if (forgotten) {
                    call.reject("Photos key forgotten");
                    return;
                }
                try {
                    if (vault == null) {
                        JSObject data = new JSObject();
                        data.put("confirmed", true);
                        if ("setAppLock".equals(call.getMethodName())) {
                            int delay = call.getInt("delay", -1);
                            activity.runOnUiThread(() -> {
                                ((MainActivity) activity).saveAppLock(delay);
                                call.resolve(data);
                            });
                        } else call.resolve(data);
                    } else {
                        if (result.getCryptoObject() == null || result.getCryptoObject().getCipher() != cipher) {
                            throw new IllegalStateException();
                        }
                        completeVault(call, vault, cipher, saving);
                    }
                } catch (Exception e) {
                    call.reject("Could not access Photos key");
                }
            }

            @Override
            public void onAuthenticationError(int code, CharSequence message) {
                AppLock.trip(false);
                if (pendingPrompt != call) return;
                pendingPrompt = null;
                activePrompt = null;
                if (vault != null) call.reject("Biometric authentication failed");
                else {
                    JSObject data = new JSObject();
                    data.put("confirmed", false);
                    call.resolve(data);
                }
            }
        };
        activity.runOnUiThread(() -> AppLock.whenOpen(() -> {
            try {
                if (Build.VERSION.SDK_INT <= 29) AppLock.trip(true);
                BiometricPrompt prompt = new BiometricPrompt(activity, getBridge()::execute, callback);
                activePrompt = prompt;
                BiometricPrompt.PromptInfo.Builder info = new BiometricPrompt.PromptInfo.Builder()
                    .setTitle(saving ? "Save Photos key" : call.getString("title", "Unlock"));
                if (vault == null) {
                    prompt.authenticate(info.setAllowedAuthenticators(AUTHENTICATORS).build());
                } else {
                    info.setAllowedAuthenticators(VaultTrust.STRONG)
                        .setNegativeButtonText(activity.getString(android.R.string.cancel));
                    prompt.authenticate(info.build(), new BiometricPrompt.CryptoObject(cipher));
                }
            } catch (Exception e) {
                getBridge().execute(() -> callback.onAuthenticationError(0, ""));
            }
        }));
    }

    private PluginCall pendingAuthorize;
    private String pendingRedirect;
    private final Handler returnCheck = new Handler(Looper.getMainLooper());

    @PluginMethod
    public void authorize(PluginCall call) {
        String url = call.getString("url");
        String redirect = call.getString("redirect");
        if (url == null || redirect == null) {
            call.reject("url and redirect are required");
            return;
        }
        finishAuthorize(null);
        call.setKeepAlive(true);
        pendingAuthorize = call;
        pendingRedirect = redirect;
        getActivity().runOnUiThread(() -> {
            AppLock.trip(true);
            new CustomTabsIntent.Builder().build().launchUrl(getActivity(), Uri.parse(url));
        });
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        Uri data = intent == null ? null : intent.getData();
        if (data != null && pendingRedirect != null && data.toString().startsWith(pendingRedirect)) {
            finishAuthorize(data.toString());
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (pendingAuthorize == null) return;
        PluginCall waiting = pendingAuthorize;
        returnCheck.postDelayed(() -> {
            if (pendingAuthorize == waiting) finishAuthorize(null);
        }, 800);
    }

    private void finishAuthorize(String callbackUrl) {
        PluginCall call = pendingAuthorize;
        pendingAuthorize = null;
        pendingRedirect = null;
        if (call == null) return;
        JSObject result = new JSObject();
        if (callbackUrl == null) result.put("cancelled", true);
        else result.put("url", callbackUrl);
        call.resolve(result);
        call.setKeepAlive(false);
        getBridge().releaseCall(call);
    }

    private static final int SCREENSHOT_SIDE = 1280;

    @PluginMethod
    public void captureScreen(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            Window window = getActivity().getWindow();
            View view = window.getDecorView();
            if (view.getWidth() == 0 || view.getHeight() == 0) {
                call.reject("Nothing to capture");
                return;
            }
            Bitmap bitmap = Bitmap.createBitmap(view.getWidth(), view.getHeight(), Bitmap.Config.ARGB_8888);
            if (Build.VERSION.SDK_INT >= 26) {
                PixelCopy.request(window, bitmap, result -> {
                    if (result == PixelCopy.SUCCESS) resolveScreenshot(call, bitmap);
                    else call.reject("Could not capture the screen");
                }, new Handler(Looper.getMainLooper()));
            } else {
                view.draw(new Canvas(bitmap));
                resolveScreenshot(call, bitmap);
            }
        });
    }

    private void resolveScreenshot(PluginCall call, Bitmap bitmap) {
        float scale = Math.min(1f, (float) SCREENSHOT_SIDE / Math.max(bitmap.getWidth(), bitmap.getHeight()));
        Bitmap scaled = scale < 1f
            ? Bitmap.createScaledBitmap(bitmap, Math.round(bitmap.getWidth() * scale), Math.round(bitmap.getHeight() * scale), true)
            : bitmap;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        scaled.compress(Bitmap.CompressFormat.JPEG, 75, out);
        JSObject result = new JSObject();
        result.put("dataUrl", "data:image/jpeg;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
        call.resolve(result);
    }

    @PluginMethod
    public void canInstallUpdates(PluginCall call) {
        JSObject result = new JSObject();
        result.put("allowed", Build.VERSION.SDK_INT < 26 || getContext().getPackageManager().canRequestPackageInstalls());
        call.resolve(result);
    }

    @PluginMethod
    public void installUpdate(PluginCall call) {
        String url = call.getString("url", "");
        if (!url.startsWith("https://") && !url.startsWith("http://")) {
            call.reject("The update address is not valid");
            return;
        }
        if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
            Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(settings);
            JSObject result = new JSObject();
            result.put("needsPermission", true);
            call.resolve(result);
            return;
        }
        new Thread(() -> {
            try {
                File folder = new File(getContext().getCacheDir(), "updates");
                folder.mkdirs();
                File apk = new File(folder, "Photos.apk");
                HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
                connection.setConnectTimeout(20_000);
                connection.setReadTimeout(60_000);
                int status = connection.getResponseCode();
                if (status == 404) throw new java.io.IOException("The update file is not on the site right now. Try again in a minute.");
                if (status != 200) throw new java.io.IOException("The update could not be downloaded (error " + status + ")");
                long total = connection.getContentLengthLong();
                long done = 0;
                int lastPercent = -1;
                try (InputStream in = connection.getInputStream(); OutputStream out = new FileOutputStream(apk)) {
                    byte[] buffer = new byte[64 * 1024];
                    for (int read; (read = in.read(buffer)) > 0; ) {
                        out.write(buffer, 0, read);
                        done += read;
                        int percent = total > 0 ? (int) (done * 100 / total) : -1;
                        if (percent != lastPercent) {
                            lastPercent = percent;
                            JSObject progress = new JSObject();
                            progress.put("percent", percent);
                            notifyListeners("updateProgress", progress);
                        }
                    }
                }
                if (total > 0 && done != total) throw new java.io.IOException("The download did not finish. Please try again.");
                if (!isPhotosUpdate(apk)) {
                    apk.delete();
                    throw new java.io.IOException("The update file is not a newer version of this app.");
                }
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", apk);
                Intent install = new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(install);
                call.resolve();
            } catch (java.net.UnknownHostException | java.net.SocketTimeoutException | java.net.ConnectException e) {
                call.reject("Could not reach the site. Check your connection and try again.");
            } catch (Exception e) {
                call.reject(e.getMessage() == null ? "The update could not be downloaded" : e.getMessage());
            }
        }).start();
    }

    private boolean isPhotosUpdate(File apk) throws PackageManager.NameNotFoundException {
        PackageManager packages = getContext().getPackageManager();
        String name = getContext().getPackageName();
        int flag = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo update = packages.getPackageArchiveInfo(apk.getPath(), flag);
        if (update != null && signers(update).isEmpty()) {
            update = packages.getPackageArchiveInfo(apk.getPath(), PackageManager.GET_SIGNATURES);
        }
        PackageInfo installed = packages.getPackageInfo(name, flag);
        return update != null
            && name.equals(update.packageName)
            && !signers(update).isEmpty()
            && signers(update).equals(signers(installed))
            && PackageInfoCompat.getLongVersionCode(update) > PackageInfoCompat.getLongVersionCode(installed);
    }

    private static Set<Signature> signers(PackageInfo info) {
        Signature[] found = info.signatures;
        if (Build.VERSION.SDK_INT >= 28 && info.signingInfo != null) found = info.signingInfo.getApkContentsSigners();
        return found == null ? Collections.emptySet() : new HashSet<>(Arrays.asList(found));
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url", "");
        if (!url.startsWith("https://") && !url.startsWith("http://")) {
            call.reject("Only web addresses open outside the app");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        AppLock.trip(call.getBoolean("returns", false));
        getContext().startActivity(intent);
        call.resolve();
    }

    static int restingOrientation(Activity activity) {
        return activity.getResources().getConfiguration().smallestScreenWidthDp >= 600
            ? ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            : ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
    }

    @PluginMethod
    public void setLandscape(PluginCall call) {
        boolean landscape = Boolean.TRUE.equals(call.getBoolean("landscape", false));
        getActivity().runOnUiThread(() -> {
            getActivity().setRequestedOrientation(
                landscape ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE : restingOrientation(getActivity())
            );
            call.resolve();
        });
    }

    @PluginMethod
    public void shareText(PluginCall call) {
        String text = call.getString("text", "");
        if (text.isEmpty()) {
            call.reject("Nothing to share");
            return;
        }
        Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text);
        getActivity().runOnUiThread(() -> {
            AppLock.trip(true);
            getActivity().startActivity(Intent.createChooser(send, null));
            call.resolve();
        });
    }

    static void paintWindow(Activity activity) {
        boolean night = night(activity);
        Window window = activity.getWindow();
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(!night && !darkWindow);
        bars.setAppearanceLightNavigationBars(!night && !darkWindow);
        int surface = ContextCompat.getColor(activity, night ? R.color.app_surface_dark : R.color.app_surface_light);
        window.getDecorView().setBackgroundColor(darkWindow ? Color.BLACK : surface);
    }

    private static final String PREFS = "shell";
    private static final String THEME = "theme";

    static boolean night(Activity activity) {
        String theme = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(THEME, "automatic");
        if ("dark".equals(theme)) return true;
        if ("light".equals(theme)) return false;
        int mode = activity.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return mode == Configuration.UI_MODE_NIGHT_YES;
    }

    @PluginMethod
    public void setTheme(PluginCall call) {
        String mode = call.getString("mode", "automatic");
        getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(THEME, mode).apply();
        getActivity().runOnUiThread(() -> {
            paintWindow(getActivity());
            call.resolve();
        });
    }

    @PluginMethod
    public void setDarkWindow(PluginCall call) {
        boolean dark = Boolean.TRUE.equals(call.getBoolean("dark", false));
        darkWindow = dark;
        getActivity().runOnUiThread(() -> {
            paintWindow(getActivity());
            call.resolve();
        });
    }

    private static final String MOVIE_CHANNEL = "movies";
    private static final int MOVIE_NOTIFICATION = 3;

    @PluginMethod
    public void movieProgress(PluginCall call) {
        Context context = getContext();
        String id = call.getString("id", "");
        String title = call.getString("title", "");
        String state = call.getString("state", "running");
        int done = call.getInt("done", 0);
        int total = call.getInt("total", 0);
        Integer left = call.getInt("left");
        NotificationManagerCompat manager = NotificationManagerCompat.from(context);
        if (!manager.areNotificationsEnabled()) {
            call.resolve();
            return;
        }
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(MOVIE_CHANNEL) == null) {
            manager.createNotificationChannel(new NotificationChannel(MOVIE_CHANNEL, context.getString(R.string.movies_channel), NotificationManager.IMPORTANCE_LOW));
        }
        Intent open = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, MOVIE_CHANNEL)
            .setSmallIcon(R.drawable.ic_backup)
            .setSilent(true)
            .setContentIntent(PendingIntent.getActivity(context, id.hashCode(), open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        if ("running".equals(state)) {
            String text = context.getString(R.string.movie_progress, done, total);
            if (total > 0 && done >= total) {
                text += " · " + context.getString(R.string.movie_finishing);
            } else if (left != null) {
                text += " · " + (left >= 90
                    ? context.getString(R.string.movie_minutes_left, Math.round(left / 60f))
                    : context.getString(R.string.movie_minute_left));
            }
            builder.setContentTitle(context.getString(R.string.movie_running, title))
                .setContentText(text)
                .setProgress(Math.max(total, 1), done, false)
                .setOngoing(true)
                .setOnlyAlertOnce(true);
        } else {
            builder.setContentTitle(context.getString("ready".equals(state) ? R.string.movie_ready : R.string.movie_failed, title))
                .setAutoCancel(true);
        }
        try {
            manager.notify(id, MOVIE_NOTIFICATION, builder.build());
        } catch (SecurityException ignored) {
        }
        call.resolve();
    }
}
