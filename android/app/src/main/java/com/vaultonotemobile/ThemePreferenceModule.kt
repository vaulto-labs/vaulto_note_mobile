package com.vaultonotemobile

import android.app.UiModeManager
import android.content.Context
import android.os.Build
import androidx.appcompat.app.AppCompatDelegate
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil

/**
 * The theme chosen in Settings (System / Light / Dark), kept where native code
 * can read it before the first frame. JS stores the choice in AsyncStorage,
 * which is only readable once React Native is up - too late for the splash
 * screen and window background, which then followed the system theme and
 * flipped when the app painted its own.
 */
object ThemePreferenceStore {
    private const val PREFS = "vaulto_theme"
    private const val KEY = "preference"

    fun read(context: Context): String =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null) ?: "system"

    private fun appCompatMode(preference: String): Int = when (preference) {
        "dark" -> AppCompatDelegate.MODE_NIGHT_YES
        "light" -> AppCompatDelegate.MODE_NIGHT_NO
        else -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
    }

    /** Called from Application.onCreate, before any activity resolves its theme. */
    fun applyStored(context: Context) {
        AppCompatDelegate.setDefaultNightMode(appCompatMode(read(context)))
    }

    fun save(context: Context, preference: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().putString(KEY, preference).apply()
        // Android 12+ draws the splash screen itself before the app process
        // starts; this per-app night mode is what it uses to pick light or dark.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val mode = when (preference) {
                "dark" -> UiModeManager.MODE_NIGHT_YES
                "light" -> UiModeManager.MODE_NIGHT_NO
                else -> UiModeManager.MODE_NIGHT_AUTO
            }
            context.getSystemService(UiModeManager::class.java)?.setApplicationNightMode(mode)
        }
    }

    fun apply(context: Context, preference: String) {
        save(context, preference)
        // Native UI (dialogs, pickers, window background) follows at once;
        // uiMode is in the activity's configChanges, so nothing is recreated.
        val mode = appCompatMode(preference)
        UiThreadUtil.runOnUiThread {
            if (AppCompatDelegate.getDefaultNightMode() != mode) {
                AppCompatDelegate.setDefaultNightMode(mode)
            }
        }
    }
}

class ThemePreferenceModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "ThemePreference"

    @ReactMethod
    fun setPreference(preference: String) {
        val value = if (preference == "dark" || preference == "light") preference else "system"
        ThemePreferenceStore.apply(reactContext.applicationContext, value)
    }

    /**
     * The lines of the field being typed in as far apart as on the note's page:
     * `ratio` text sizes from line to line, the letters in the middle of the line.
     * React Native gives its lineHeight on Android only to text set from JS, so
     * typed lines stood closer, and jumped when the page took the text over.
     */
    @ReactMethod
    fun spaceFocusedField(ratio: Double) {
        val activity = reactApplicationContext.currentActivity ?: return
        activity.runOnUiThread {
            val field = activity.currentFocus as? android.widget.EditText ?: return@runOnUiThread
            val metrics = field.paint.fontMetrics
            val extra = (field.textSize * ratio - (metrics.descent - metrics.ascent)).toFloat()
            if (extra <= 0f || field.lineSpacingExtra == extra) return@runOnUiThread
            field.setLineSpacing(extra, 1f)
            field.translationY = extra / 2
        }
    }
}
