package io.frappe.photos;

import android.app.Dialog;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import java.util.ArrayList;
import java.util.List;

final class AppLock {
    private static final String DELAY = "app_lock";
    private static final int TRIP_SECONDS = 300;
    private static final List<Runnable> waiting = new ArrayList<>();
    private static boolean started;
    private static boolean locked;
    private static volatile boolean onTrip;
    private static long leftAt;

    private final MainActivity activity;
    private Dialog cover;
    private View button;
    private boolean asked;
    private boolean prompting;

    AppLock(MainActivity activity) {
        this.activity = activity;
        if (!started) locked = delay(activity) >= 0;
        started = true;
        hidePreview();
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("shell", Context.MODE_PRIVATE);
    }

    static int delay(Context context) {
        return prefs(context).getInt(DELAY, -1);
    }

    static boolean save(Context context, int delay) {
        return prefs(context).edit().putInt(DELAY, delay).commit();
    }

    static boolean secure(Context context) {
        return ((KeyguardManager) context.getSystemService(Context.KEYGUARD_SERVICE)).isDeviceSecure();
    }

    static void trip(boolean leaving) {
        onTrip = leaving;
    }

    static void whenOpen(Runnable work) {
        if (locked) waiting.add(work);
        else work.run();
    }

    void hidePreview() {
        boolean on = delay(activity) >= 0;
        if (Build.VERSION.SDK_INT >= 33) activity.setRecentsScreenshotEnabled(!on);
        else if (on) activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        else activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
    }

    void start() {
        int delay = delay(activity);
        if (!prompting) asked = false;
        if (!locked && delay >= 0 && leftAt > 0) {
            long allowed = Math.max(delay, onTrip ? TRIP_SECONDS : 0) * 1000L;
            locked = SystemClock.elapsedRealtime() - leftAt >= allowed;
        }
        if (locked) show();
    }

    void resume() {
        onTrip = false;
        if (locked && !asked) ask();
    }

    void stop() {
        if (!locked) leftAt = SystemClock.elapsedRealtime();
    }

    void destroy() {
        if (cover != null) cover.dismiss();
        cover = null;
    }

    private void show() {
        content().setAlpha(0);
        if (cover != null) return;
        boolean night = PhotosShellPlugin.night(activity);
        int surface = ContextCompat.getColor(activity, night ? R.color.app_surface_dark : R.color.app_surface_light);
        float density = activity.getResources().getDisplayMetrics().density;

        ImageView mark = new ImageView(activity);
        mark.setImageResource(R.drawable.splash);
        Button open = new Button(activity, null, 0, night
            ? android.R.style.Widget_Material_Button_Borderless
            : android.R.style.Widget_Material_Light_Button_Borderless);
        open.setText(R.string.app_lock_button);
        open.setAllCaps(false);
        open.setTextSize(16);
        open.setTextColor(night ? 0xFFF8F8F8 : 0xFF171717);
        open.setVisibility(View.INVISIBLE);
        open.setOnClickListener(view -> ask());
        button = open;

        FrameLayout root = new FrameLayout(activity);
        int wrap = ViewGroup.LayoutParams.WRAP_CONTENT;
        root.addView(mark, new FrameLayout.LayoutParams(wrap, wrap, Gravity.CENTER));
        FrameLayout.LayoutParams low = new FrameLayout.LayoutParams(wrap, wrap, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        low.bottomMargin = Math.round(96 * density);
        root.addView(open, low);

        cover = new Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar);
        cover.setContentView(root);
        cover.setCancelable(false);
        cover.setOnKeyListener((dialog, code, event) -> {
            if (code != KeyEvent.KEYCODE_BACK) return false;
            if (event.getAction() == KeyEvent.ACTION_UP) activity.moveTaskToBack(true);
            return true;
        });
        Window window = cover.getWindow();
        window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        window.setBackgroundDrawable(new ColorDrawable(surface));
        window.setWindowAnimations(0);
        window.setStatusBarColor(surface);
        window.setNavigationBarColor(surface);
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(!night);
        bars.setAppearanceLightNavigationBars(!night);
        cover.show();
    }

    private void open() {
        locked = false;
        leftAt = 0;
        destroy();
        content().setAlpha(1);
        List<Runnable> work = new ArrayList<>(waiting);
        waiting.clear();
        for (Runnable next : work) next.run();
    }

    private View content() {
        return activity.findViewById(android.R.id.content);
    }

    private void ask() {
        if (prompting) return;
        if (!secure(activity)) {
            open();
            return;
        }
        asked = true;
        prompting = true;
        button.setVisibility(View.INVISIBLE);
        BiometricPrompt prompt = new BiometricPrompt(activity, ContextCompat.getMainExecutor(activity),
            new BiometricPrompt.AuthenticationCallback() {
                @Override
                public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                    prompting = false;
                    open();
                }

                @Override
                public void onAuthenticationError(int code, CharSequence message) {
                    prompting = false;
                    if (button != null) button.setVisibility(View.VISIBLE);
                }
            });
        prompt.authenticate(new BiometricPrompt.PromptInfo.Builder()
            .setTitle(activity.getString(R.string.app_lock_title))
            .setAllowedAuthenticators(PhotosShellPlugin.AUTHENTICATORS)
            .build());
    }
}
