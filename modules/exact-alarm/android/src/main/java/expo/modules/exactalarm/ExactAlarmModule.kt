package expo.modules.exactalarm

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class ExactAlarmModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ExactAlarm")

    /** True when reminders can ring at their exact time (see ExactAlarms). */
    Function("canScheduleExactAlarms") {
      val context = appContext.reactContext ?: return@Function false
      ExactAlarms.canSchedule(context)
    }

    /** Opens "Alarms & reminders" for Vaulto; false if no settings page opened. */
    Function("openExactAlarmSettings") {
      val activity = appContext.currentActivity
      if (activity != null) return@Function ExactAlarms.openSettings(activity, true)
      val context = appContext.reactContext ?: return@Function false
      ExactAlarms.openSettings(context, false)
    }
  }
}
