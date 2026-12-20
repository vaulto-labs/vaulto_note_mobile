package expo.modules.exactalarm

import android.app.AlarmManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings

/**
 * Exact alarms on Android 12+ (API 31): expo-notifications sets a reminder with
 * setExactAndAllowWhileIdle only when canScheduleExactAlarms() is true, and
 * otherwise with setAndAllowWhileIdle, which Android may deliver up to about an
 * hour late. SCHEDULE_EXACT_ALARM is granted by default on Android 12–13 and
 * denied by default for new installs on Android 14+; the user can turn it on in
 * "Alarms & reminders".
 */
object ExactAlarms {
  fun canSchedule(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
    val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return false
    return alarmManager.canScheduleExactAlarms()
  }

  /** Vaulto's "Alarms & reminders" page, or its app info if that page is missing. */
  fun settingsIntents(context: Context): List<Intent> {
    val packageUri = Uri.parse("package:" + context.packageName)
    val intents = mutableListOf<Intent>()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      intents.add(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, packageUri))
    }
    intents.add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri))
    return intents
  }

  /** Opens the first settings page this device has; false if none opened. */
  fun openSettings(context: Context, fromActivity: Boolean): Boolean {
    for (intent in settingsIntents(context)) {
      if (!fromActivity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      try {
        context.startActivity(intent)
        return true
      } catch (_: Exception) {
        // ActivityNotFoundException on trimmed-down builds: try the next page
      }
    }
    return false
  }
}
