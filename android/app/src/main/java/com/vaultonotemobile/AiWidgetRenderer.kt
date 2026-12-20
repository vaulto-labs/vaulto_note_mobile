package com.vaultonotemobile

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.icu.text.PluralRules
import android.icu.util.ULocale
import android.net.Uri
import android.os.Build
import android.text.format.DateFormat
import android.util.SizeF
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.RemoteViews
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone

/**
 * Draws a widget schema (src/widgets/widgetSchema.ts) with RemoteViews: each
 * block is a small layout added to a vertical container. Only a fixed set of
 * views and actions exists here, so whatever the AI wrote, the result is
 * one of these blocks or nothing. Day counts, periods and phrase rotation
 * mirror src/widgets/widgetRuntime.ts (pinned by tests/widgetSchema.test.cjs).
 */
object AiWidgetRenderer {
    const val ACTION_TAP = "com.vaultonotemobile.AI_WIDGET_TAP"
    const val ACTION_PINNED = "com.vaultonotemobile.AI_WIDGET_PINNED"
    const val EXTRA_SCHEMA = "schemaId"
    const val EXTRA_BLOCK = "blockId"
    const val EXTRA_OP = "op"

    private const val DAY_MS = 86_400_000L

    val PROVIDERS: List<Class<out AiWidgetProvider>> = listOf(
        AiWidgetTinyProvider::class.java,
        AiWidgetSmallProvider::class.java,
        AiWidgetMediumProvider::class.java,
        AiWidgetLargeProvider::class.java,
    )

    fun providerFor(size: String): Class<out AiWidgetProvider> = when (size) {
        "tiny" -> AiWidgetTinyProvider::class.java
        "small" -> AiWidgetSmallProvider::class.java
        "large" -> AiWidgetLargeProvider::class.java
        else -> AiWidgetMediumProvider::class.java
    }

    fun allWidgetIds(context: Context): IntArray {
        val manager = AppWidgetManager.getInstance(context)
        return PROVIDERS.flatMap { manager.getAppWidgetIds(ComponentName(context, it)).toList() }.toIntArray()
    }

    /** Redraws the placed widgets showing `schemaId`, or all of them. */
    fun refresh(context: Context, schemaId: String? = null) {
        val manager = AppWidgetManager.getInstance(context)
        allWidgetIds(context).forEach { id ->
            if (schemaId == null || AiWidgetStore.boundSchema(context, id) == schemaId) {
                manager.updateAppWidget(id, render(context, id))
            }
        }
    }

    // ─── time helpers (same results as widgetRuntime.ts) ──────────────────

    fun epochDayOf(year: Int, month: Int, day: Int): Long {
        val utc = Calendar.getInstance(TimeZone.getTimeZone("UTC"))
        utc.clear()
        utc.set(year, month - 1, day)
        return Math.floorDiv(utc.timeInMillis, DAY_MS)
    }

    fun localEpochDay(now: Calendar): Long =
        epochDayOf(now.get(Calendar.YEAR), now.get(Calendar.MONTH) + 1, now.get(Calendar.DAY_OF_MONTH))

    private fun isLeap(year: Int) = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0

    /** Days left until the date (or passed since it); never negative. */
    fun countdownDays(date: String, mode: String, repeat: String, now: Calendar): Long {
        val parts = date.split("-").mapNotNull { it.toIntOrNull() }
        if (parts.size != 3) return 0
        val (y, m, d) = parts
        val today = localEpochDay(now)
        if (mode == "since") return maxOf(0L, today - epochDayOf(y, m, d))
        if (repeat == "yearly") {
            val year = now.get(Calendar.YEAR)
            fun dayIn(yy: Int) = if (m == 2 && d == 29 && !isLeap(yy)) 28 else d
            var target = epochDayOf(year, m, dayIn(year))
            if (target < today) target = epochDayOf(year + 1, m, dayIn(year + 1))
            return target - today
        }
        return maxOf(0L, epochDayOf(y, m, d) - today)
    }

    /** Mirrors repeatsUnit in widgetRuntime.ts: the label names the unit in some form. */
    fun repeatsUnit(unit: String, label: String): Boolean {
        val u = unit.lowercase().trim()
        if (u.isEmpty()) return true
        return label.lowercase().split(Regex("[^\\p{L}\\p{N}]+")).any { word ->
            var common = 0
            while (common < word.length && common < u.length && word[common] == u[common]) common++
            common >= maxOf(2, minOf(word.length, u.length) - 1)
        }
    }

    private val DAY_WORDS = setOf("day", "days", "día", "días", "dia", "dias", "jour", "jours", "tag", "tage", "tagen", "день", "дня", "дней", "дн", "днях", "дню")
    private val DAY_PARTS = listOf("天", "日", "أيام", "يوم", "दिन")

    private fun namesDays(label: String): Boolean {
        val lower = label.lowercase()
        return lower.split(Regex("[^\\p{L}\\p{N}]+")).any { it in DAY_WORDS } || DAY_PARTS.any { lower.contains(it) }
    }

    /** Mirrors scriptOf in widgetRuntime.ts. */
    fun scriptOf(text: String): String? {
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            i += Character.charCount(cp)
            if (!Character.isLetter(cp)) continue
            return when (Character.UnicodeScript.of(cp)) {
                Character.UnicodeScript.LATIN -> "latin"
                Character.UnicodeScript.CYRILLIC -> "cyrillic"
                Character.UnicodeScript.ARABIC -> "arabic"
                Character.UnicodeScript.DEVANAGARI -> "devanagari"
                Character.UnicodeScript.HAN, Character.UnicodeScript.HIRAGANA, Character.UnicodeScript.KATAKANA -> "cjk"
                else -> "other"
            }
        }
        return null
    }

    /** Same as countdownCaption in widgetRuntime.ts: no "days · days until …", one language. */
    fun countdownCaption(unit: String, label: String, days: Boolean = false): String {
        if (label.isEmpty()) return unit
        if (repeatsUnit(unit, label) || (days && namesDays(label))) return label
        val unitScript = scriptOf(unit)
        val labelScript = scriptOf(label)
        return if (unitScript != null && labelScript != null && unitScript != labelScript) label else "$unit · $label"
    }

    fun periodKey(reset: String, now: Calendar): String = when (reset) {
        "daily" -> String.format(Locale.US, "d%04d-%02d-%02d", now.get(Calendar.YEAR), now.get(Calendar.MONTH) + 1, now.get(Calendar.DAY_OF_MONTH))
        "weekly" -> "w" + Math.floorDiv(localEpochDay(now) + 3, 7L)
        "monthly" -> String.format(Locale.US, "m%04d-%02d", now.get(Calendar.YEAR), now.get(Calendar.MONTH) + 1)
        else -> ""
    }

    /** Counter value in the current period: a new day/week/month starts from 0. */
    fun counterValue(context: Context, schemaId: String, block: JSONObject, now: Calendar): Int {
        val id = block.optString("id")
        val period = periodKey(block.optString("reset", "never"), now)
        val stored = AiWidgetStore.stateString(context, schemaId, id, "p") ?: ""
        return if (stored == period) AiWidgetStore.stateInt(context, schemaId, id, "v", 0) else 0
    }

    fun checklistMask(context: Context, schemaId: String, block: JSONObject, now: Calendar): Int {
        val id = block.optString("id")
        val period = periodKey(block.optString("reset", "never"), now)
        val stored = AiWidgetStore.stateString(context, schemaId, id, "p") ?: ""
        return if (stored == period) AiWidgetStore.stateInt(context, schemaId, id, "m", 0) else 0
    }

    // ─── theme ────────────────────────────────────────────────────────────

    private class Theme(
        /** null: the drawable's own colour, which follows the system light/dark theme. */
        val background: Int?,
        val text: Int?,
        val secondary: Int?,
        val accent: Int,
        val buttonFill: Int,
        val buttonAlpha: Int,
        val buttonContent: Int,
    )

    private fun parseColor(value: String?, fallback: Int): Int = try {
        if (value != null && value.matches(Regex("^#[0-9A-Fa-f]{6}$"))) Color.parseColor(value) else fallback
    } catch (e: IllegalArgumentException) {
        fallback
    }

    private fun isDarkColor(color: Int): Boolean {
        val luminance = (0.299 * Color.red(color) + 0.587 * Color.green(color) + 0.114 * Color.blue(color)) / 255
        return luminance < 0.6
    }

    private fun withAlpha(color: Int, alpha: Int) = Color.argb(alpha, Color.red(color), Color.green(color), Color.blue(color))

    private fun themeOf(context: Context, schema: JSONObject): Theme {
        val accent = parseColor(schema.optString("accent"), Color.parseColor("#3D8BFF"))
        return when (schema.optString("background", "auto")) {
            "light" -> Theme(Color.WHITE, Color.parseColor("#1A1A1A"), Color.parseColor("#66707A"), accent, accent, 0x2E, accent)
            "dark" -> Theme(Color.parseColor("#181B1F"), Color.parseColor("#ECEEF1"), Color.parseColor("#9AA3AD"), accent, accent, 0x40, accent)
            "accent" -> {
                val on = if (isDarkColor(accent)) Color.WHITE else Color.parseColor("#1A1A1A")
                Theme(accent, on, withAlpha(on, 0xCC), on, on, 0x33, on)
            }
            else -> {
                val night = (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
                Theme(null, null, null, accent, accent, if (night) 0x40 else 0x2E, accent)
            }
        }
    }

    private fun RemoteViews.textColor(id: Int, color: Int?) {
        if (color != null) setTextColor(id, color)
    }

    // ─── strings handed over by the app (in its language) ─────────────────

    private class Strings(val json: JSONObject) {
        fun get(key: String, fallback: String): String = json.optString(key, "").ifEmpty { fallback }

        fun locale(): Locale = json.optString("lang", "").takeIf { it.isNotEmpty() }?.let { Locale.forLanguageTag(it) } ?: Locale.getDefault()

        fun plural(key: String, n: Long, fallback: String): String {
            val forms = json.optJSONObject(key) ?: return fallback
            val keyword = try {
                PluralRules.forLocale(ULocale.forLanguageTag(json.optString("lang", "en"))).select(n.toDouble())
            } catch (e: RuntimeException) {
                "other"
            }
            return forms.optString(keyword, "").ifEmpty { forms.optString("other", fallback) }
        }
    }

    // ─── intents ──────────────────────────────────────────────────────────

    private fun immutable() = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

    fun openLink(context: Context, href: String): PendingIntent {
        val uri = Uri.parse(href)
        val intent = Intent(Intent.ACTION_VIEW, uri).apply {
            if (uri.scheme == "vaultonote") {
                setPackage(context.packageName)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            } else {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        return PendingIntent.getActivity(context, 0, intent, immutable())
    }

    /** Another app by package: its launcher screen, or its Play page when it is not installed. */
    private fun openApp(context: Context, packageName: String): PendingIntent {
        val launch = try {
            context.packageManager.getLaunchIntentForPackage(packageName)
        } catch (e: RuntimeException) {
            null
        }
        if (launch == null) return openLink(context, "https://play.google.com/store/apps/details?id=$packageName")
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        // A distinct data URI keeps one PendingIntent per app (extras do not count).
        launch.data = Uri.parse("vaultowidget://app/$packageName")
        return PendingIntent.getActivity(context, 0, launch, immutable())
    }

    private fun actionIntent(context: Context, action: JSONObject?): PendingIntent? {
        if (action == null) return null
        return when (action.optString("kind")) {
            "app" -> action.optString("package").takeIf { it.isNotEmpty() }?.let { openApp(context, it) }
            else -> action.optString("href").takeIf { it.startsWith("vaultonote://") || it.startsWith("https://") || it.startsWith("http://") }
                ?.let { openLink(context, it) }
        }
    }

    private fun tap(context: Context, appWidgetId: Int, schemaId: String, blockId: String, op: String): PendingIntent {
        val intent = Intent(context, AiWidgetActionReceiver::class.java).apply {
            action = ACTION_TAP
            data = Uri.parse("vaultowidget://tap/$appWidgetId/${Uri.encode(blockId)}/${Uri.encode(op)}")
            putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
            putExtra(EXTRA_SCHEMA, schemaId)
            putExtra(EXTRA_BLOCK, blockId)
            putExtra(EXTRA_OP, op)
        }
        return PendingIntent.getBroadcast(context, 0, intent, immutable())
    }

    private fun bindLink(context: Context, appWidgetId: Int) = openLink(context, "vaultonote://widgets/bind/$appWidgetId")

    // ─── rendering ────────────────────────────────────────────────────────

    private fun message(context: Context, text: String, click: PendingIntent?): RemoteViews {
        val root = RemoteViews(context.packageName, R.layout.ai_widget_root)
        root.removeAllViews(R.id.aiw_container)
        val view = RemoteViews(context.packageName, R.layout.ai_widget_message)
        view.setTextViewText(R.id.aiw_text, text)
        root.addView(R.id.aiw_container, view)
        if (click != null) root.setOnClickPendingIntent(R.id.aiw_root, click)
        return root
    }

    /** The size the launcher offered this widget as (its provider), before it reports a real size. */
    fun providerSize(context: Context, appWidgetId: Int): String? {
        val name = try {
            AppWidgetManager.getInstance(context).getAppWidgetInfo(appWidgetId)?.provider?.className
        } catch (e: RuntimeException) {
            null
        } ?: return null
        return when (name) {
            AiWidgetTinyProvider::class.java.name -> AiWidgetLayout.TINY
            AiWidgetSmallProvider::class.java.name -> AiWidgetLayout.SMALL
            AiWidgetLargeProvider::class.java.name -> AiWidgetLayout.LARGE
            AiWidgetMediumProvider::class.java.name -> AiWidgetLayout.MEDIUM
            else -> null
        }
    }

    /** Size class from the room the launcher reports (portrait: min width, max height). */
    fun measuredSize(context: Context, appWidgetId: Int): String? {
        val options = try {
            AppWidgetManager.getInstance(context).getAppWidgetOptions(appWidgetId)
        } catch (e: RuntimeException) {
            null
        } ?: return null
        val width = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0)
        val height = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0)
        if (width <= 0 || height <= 0) return null
        return AiWidgetLayout.sizeFor(width, height)
    }

    fun render(context: Context, appWidgetId: Int): RemoteViews {
        val strings = Strings(AiWidgetStore.strings(context))
        val schemaId = AiWidgetStore.boundSchema(context, appWidgetId)
            ?: return message(context, strings.get("setup", context.getString(R.string.aiw_setup)), bindLink(context, appWidgetId))
        val schema = AiWidgetStore.payload(context, schemaId)?.optJSONObject("schema")
            ?: return message(context, strings.get("missing", context.getString(R.string.aiw_missing)), bindLink(context, appWidgetId))
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                // Android 12+: one layout per size class; the launcher picks the one that fits, also while resizing.
                RemoteViews(AiWidgetLayout.SIZES.associate { (size, width, height) ->
                    SizeF(width, height) to renderSchema(context, appWidgetId, schemaId, schema, strings, size)
                })
            } else {
                val size = measuredSize(context, appWidgetId) ?: providerSize(context, appWidgetId) ?: schema.optString("size", "medium")
                renderSchema(context, appWidgetId, schemaId, schema, strings, size)
            }
        } catch (e: RuntimeException) {
            // A schema this version cannot draw must not crash the launcher's widget host.
            message(context, strings.get("missing", context.getString(R.string.aiw_missing)), bindLink(context, appWidgetId))
        }
    }

    /** One size of a schema, for the picker's preview in AiWidgetConfigureActivity. Null if it is gone. */
    fun renderFor(context: Context, appWidgetId: Int, schemaId: String, size: String): RemoteViews? {
        val schema = AiWidgetStore.payload(context, schemaId)?.optJSONObject("schema") ?: return null
        return try {
            renderSchema(context, appWidgetId, schemaId, schema, Strings(AiWidgetStore.strings(context)), size)
        } catch (e: RuntimeException) {
            null
        }
    }

    /** A 2x1 line: the value, what it is, and at most one round button. */
    private fun tinyValue(context: Context, value: String, caption: String, theme: Theme, click: PendingIntent?): RemoteViews {
        val v = RemoteViews(context.packageName, R.layout.ai_widget_tiny)
        v.setTextViewText(R.id.aiw_value, value)
        v.setTextViewText(R.id.aiw_caption, caption)
        if (caption.isEmpty()) v.setViewVisibility(R.id.aiw_caption, View.GONE)
        v.setTextColor(R.id.aiw_value, theme.accent)
        v.textColor(R.id.aiw_caption, theme.secondary)
        if (click != null) v.setOnClickPendingIntent(R.id.aiw_block, click)
        return v
    }

    private fun renderSchema(context: Context, appWidgetId: Int, schemaId: String, schema: JSONObject, strings: Strings, size: String): RemoteViews {
        val pkg = context.packageName
        locale = strings.locale()
        val theme = themeOf(context, schema)
        val root = RemoteViews(pkg, R.layout.ai_widget_root)
        root.removeAllViews(R.id.aiw_container)
        // TalkBack names the widget by its title or what it shows, not "Vaulto: my widget".
        AiWidgetLayout.displayName(schema).takeIf { it.isNotEmpty() }?.let { root.setContentDescription(R.id.aiw_root, it) }
        if (theme.background != null) {
            root.setInt(R.id.aiw_bg, "setColorFilter", theme.background)
        }
        val now = Calendar.getInstance()
        val tiny = size == AiWidgetLayout.TINY
        // 2x2 and tall: the counter stacks - and + under the number (no room for reset beside them).
        val narrow = AiWidgetLayout.isNarrow(size) && !tiny
        if (tiny) {
            val density = context.resources.displayMetrics.density
            root.setViewPadding(R.id.aiw_container, (14 * density).toInt(), (4 * density).toInt(), (10 * density).toInt(), (4 * density).toInt())
            root.setInt(R.id.aiw_container, "setGravity", Gravity.CENTER_VERTICAL)
        }
        val planned = AiWidgetLayout.plan(schema, size)
        // Free room is shared out instead of left under the content: little content is centred,
        // buttons that end the widget sit at the bottom, a lone number grows on 4x4 and tall.
        // Whether the content is sparse is known once its rows are drawn (a list of eight may
        // have two): the spacers around it are added hidden and shown at the end.
        val buttonsLast = !tiny && planned.size > 1 && planned.last().block.optString("type") == "buttons"
        val heroScale = (size == AiWidgetLayout.LARGE || size == AiWidgetLayout.TALL) && AiWidgetLayout.isLone(AiWidgetLayout.plannedRows(planned), size)
        fun spacer() = root.addView(R.id.aiw_container, RemoteViews(pkg, R.layout.ai_widget_spacer))
        var used = 0
        fun bigView(): RemoteViews = RemoteViews(pkg, R.layout.ai_widget_big).apply {
            if (heroScale) {
                setTextViewTextSize(R.id.aiw_value, TypedValue.COMPLEX_UNIT_SP, 60f)
                setTextViewTextSize(R.id.aiw_caption, TypedValue.COMPLEX_UNIT_SP, 15f)
            }
        }
        if (!tiny) root.addView(R.id.aiw_container, RemoteViews(pkg, R.layout.ai_widget_spacer_top))
        val snapshot = AiWidgetStore.snapshot(context, schemaId)
        val snapshotBlocks = snapshot?.optJSONObject("blocks")
        val dataBlocks = AiWidgetStore.data(context, schemaId)?.optJSONObject("blocks")
        var usesNotes = false
        var calendarUsed = false
        val calendarEvents = mutableListOf<AiWidgetCalendar.Event>()
        for (item in planned) {
            val block = item.block
            // Fewer rows than the block asks for, where the size has no room for all.
            val cut = item.limit
            val blockId = block.optString("id")
            // Rows a list really drew; other blocks count as planned.
            var drawn = -1
            when (block.optString("type")) {
                "header" -> {
                    val v = RemoteViews(pkg, R.layout.ai_widget_header)
                    v.setTextViewText(R.id.aiw_text, block.optString("text"))
                    v.textColor(R.id.aiw_text, theme.text)
                    root.addView(R.id.aiw_container, v)
                }
                "text" -> {
                    val v = RemoteViews(pkg, R.layout.ai_widget_text)
                    v.setTextViewText(R.id.aiw_text, block.optString("text"))
                    val size = when (block.optString("size")) { "s" -> 12f; "l" -> 20f; else -> 14f }
                    v.setTextViewTextSize(R.id.aiw_text, TypedValue.COMPLEX_UNIT_SP, size)
                    if (block.optString("align") == "center") v.setInt(R.id.aiw_text, "setGravity", android.view.Gravity.CENTER_HORIZONTAL)
                    v.textColor(R.id.aiw_text, theme.text)
                    root.addView(R.id.aiw_container, v)
                }
                "clock" -> {
                    val v = RemoteViews(pkg, R.layout.ai_widget_clock)
                    val show = block.optString("show", "time_date")
                    if (show == "date") v.setViewVisibility(R.id.aiw_clock_time, View.GONE)
                    if (show == "time") v.setViewVisibility(R.id.aiw_clock_date, View.GONE)
                    // Narrow widgets: "Sat 19 Dec" (the long date was cut). The launcher formats a
                    // TextClock in the phone's language: in another app language the date is written
                    // out here (as a quoted pattern) and redrawn with the widget's regular updates.
                    val best = shortDatePattern(AiWidgetLayout.isNarrow(size))
                    val pattern = if (sameLanguageAsPhone()) best
                        else "'" + java.text.SimpleDateFormat(best, locale).format(now.time).replace("'", "''") + "'"
                    v.setCharSequence(R.id.aiw_clock_date, "setFormat12Hour", pattern)
                    v.setCharSequence(R.id.aiw_clock_date, "setFormat24Hour", pattern)
                    if (tiny) {
                        // 2x1: with a task under it, the date alone; else a smaller time.
                        if (planned.size > 1) {
                            v.setViewVisibility(R.id.aiw_clock_time, View.GONE)
                            v.setViewVisibility(R.id.aiw_clock_date, View.VISIBLE)
                            v.setTextViewTextSize(R.id.aiw_clock_date, TypedValue.COMPLEX_UNIT_SP, 17f)
                        } else {
                            v.setTextViewTextSize(R.id.aiw_clock_time, TypedValue.COMPLEX_UNIT_SP, 30f)
                            if (show == "date") v.setTextViewTextSize(R.id.aiw_clock_date, TypedValue.COMPLEX_UNIT_SP, 20f)
                        }
                    } else if (show == "date") v.setTextViewTextSize(R.id.aiw_clock_date, TypedValue.COMPLEX_UNIT_SP, 22f)
                    else if (narrow) {
                        // 2x2 and tall: "12:45 PM" at 40sp wrapped to "12:45 P / M". A smaller time with
                        // a half-size AM/PM (as the stock clock widget), one line. Same as WidgetPreview.
                        v.setTextViewTextSize(R.id.aiw_clock_time, TypedValue.COMPLEX_UNIT_SP, NARROW_CLOCK_SP)
                        v.setCharSequence(R.id.aiw_clock_time, "setFormat12Hour", smallDayPeriod(DateFormat.getBestDateTimePattern(Locale.getDefault(), "hm")))
                    }
                    v.textColor(R.id.aiw_clock_time, theme.text)
                    v.textColor(R.id.aiw_clock_date, theme.secondary)
                    root.addView(R.id.aiw_container, v)
                }
                "countdown" -> {
                    val v = bigView()
                    val mode = block.optString("mode", "until")
                    val days = countdownDays(block.optString("date"), mode, block.optString("repeat", "none"), now)
                    val label = block.optString("label")
                    if (tiny) {
                        val today = mode == "until" && days == 0L
                        val unit = strings.plural("days", days, "days")
                        root.addView(R.id.aiw_container, tinyValue(
                            context, if (today) strings.get("today", "Today") else days.toString(),
                            if (today) label else countdownCaption(unit, label, true), theme, null,
                        ))
                        continue
                    }
                    if (mode == "until" && days == 0L) {
                        v.setTextViewText(R.id.aiw_value, strings.get("today", "Today"))
                        v.setTextViewText(R.id.aiw_caption, label)
                    } else {
                        v.setTextViewText(R.id.aiw_value, days.toString())
                        val unit = strings.plural("days", days, "days")
                        v.setTextViewText(R.id.aiw_caption, countdownCaption(unit, label, true))
                    }
                    v.setTextColor(R.id.aiw_value, theme.accent)
                    v.textColor(R.id.aiw_caption, theme.secondary)
                    root.addView(R.id.aiw_container, v)
                }
                "counter" -> {
                    if (tiny) {
                        // 2x1: "1 / 8" over its label, + beside it (no room for − and reset).
                        val value = counterValue(context, schemaId, block, now)
                        val goal = block.optInt("goal", 0)
                        val unit = block.optString("unit")
                        val label = block.optString("label")
                        val row = tinyValue(context, if (goal > 0) "$value / $goal" else value.toString(),
                            if (unit.isEmpty()) label else countdownCaption(unit, label), theme, null)
                        row.setViewVisibility(R.id.aiw_action, View.VISIBLE)
                        row.setImageViewResource(R.id.aiw_action, R.drawable.ic_aiw_plus)
                        row.setInt(R.id.aiw_action, "setColorFilter", theme.accent)
                        row.setContentDescription(R.id.aiw_action, strings.get("increase", "Add one: {label}").replace("{label}", label.ifEmpty { unit }).trimEnd(' ', ':'))
                        row.setOnClickPendingIntent(R.id.aiw_action, tap(context, appWidgetId, schemaId, blockId, "inc"))
                        root.addView(R.id.aiw_container, row)
                        continue
                    }
                    // 2x2: the number and label take the whole width, - and + below them.
                    val v = RemoteViews(pkg, if (narrow) R.layout.ai_widget_counter_narrow else R.layout.ai_widget_counter)
                    val value = counterValue(context, schemaId, block, now)
                    val goal = block.optInt("goal", 0)
                    v.setTextViewText(R.id.aiw_value, if (goal > 0) "$value / $goal" else value.toString())
                    val unit = block.optString("unit")
                    val label = block.optString("label")
                    v.setTextViewText(R.id.aiw_caption, if (unit.isEmpty()) label else countdownCaption(unit, label))
                    if (goal > 0) {
                        v.setViewVisibility(R.id.aiw_progress, View.VISIBLE)
                        v.setProgressBar(R.id.aiw_progress, goal, minOf(maxOf(value, 0), goal), false)
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            v.setColorStateList(R.id.aiw_progress, "setProgressTintList", ColorStateList.valueOf(theme.accent))
                        }
                    }
                    v.setTextColor(R.id.aiw_value, theme.accent)
                    v.textColor(R.id.aiw_caption, theme.secondary)
                    v.setInt(R.id.aiw_minus, "setColorFilter", theme.accent)
                    v.setInt(R.id.aiw_plus, "setColorFilter", theme.accent)
                    v.setInt(R.id.aiw_reset, "setColorFilter", theme.secondary ?: withAlpha(theme.accent, 0xAA))
                    val what = label.ifEmpty { unit }
                    v.setContentDescription(R.id.aiw_minus, strings.get("decrease", "Remove one: {label}").replace("{label}", what).trimEnd(' ', ':'))
                    v.setContentDescription(R.id.aiw_plus, strings.get("increase", "Add one: {label}").replace("{label}", what).trimEnd(' ', ':'))
                    v.setContentDescription(R.id.aiw_reset, strings.get("reset", "Reset"))
                    v.setOnClickPendingIntent(R.id.aiw_minus, tap(context, appWidgetId, schemaId, blockId, "dec"))
                    v.setOnClickPendingIntent(R.id.aiw_plus, tap(context, appWidgetId, schemaId, blockId, "inc"))
                    if (narrow || tiny) v.setViewVisibility(R.id.aiw_reset, View.GONE)
                    else v.setOnClickPendingIntent(R.id.aiw_reset, tap(context, appWidgetId, schemaId, blockId, "reset"))
                    root.addView(R.id.aiw_container, v)
                }
                "checklist" -> {
                    val title = block.optString("title")
                    if (title.isNotEmpty() && !tiny) {
                        val h = RemoteViews(pkg, R.layout.ai_widget_header)
                        h.setTextViewText(R.id.aiw_text, title)
                        h.textColor(R.id.aiw_text, theme.text)
                        root.addView(R.id.aiw_container, h)
                    }
                    val mask = checklistMask(context, schemaId, block, now)
                    val items = block.optJSONArray("items") ?: JSONArray()
                    val all = (0 until minOf(items.length(), 8)).toList()
                    // Cut short: open items first, kept in their order.
                    val shown = if (cut == null) all
                    else (all.filter { (mask shr it) and 1 == 0 } + all.filter { (mask shr it) and 1 == 1 }).take(cut).sorted()
                    for (n in shown) {
                        val done = (mask shr n) and 1 == 1
                        val row = RemoteViews(pkg, R.layout.ai_widget_row)
                        row.setTextViewText(R.id.aiw_text, items.optString(n))
                        row.setImageViewResource(R.id.aiw_check, if (done) R.drawable.ic_aiw_checked else R.drawable.ic_aiw_unchecked)
                        row.setInt(R.id.aiw_check, "setColorFilter", theme.accent)
                        // Done: struck through in a neutral secondary colour (a pale accent read below 3:1).
                        if (done) {
                            row.setTextColor(R.id.aiw_text, theme.secondary ?: context.getColor(R.color.widget_text_secondary))
                            row.setInt(R.id.aiw_text, "setPaintFlags", android.graphics.Paint.STRIKE_THRU_TEXT_FLAG or android.graphics.Paint.ANTI_ALIAS_FLAG)
                        } else row.textColor(R.id.aiw_text, theme.text)
                        row.setContentDescription(R.id.aiw_row, "${items.optString(n)}, ${if (done) strings.get("done", "done") else strings.get("notDone", "not done")}")
                        row.setOnClickPendingIntent(R.id.aiw_row, tap(context, appWidgetId, schemaId, blockId, "toggle:$n"))
                        root.addView(R.id.aiw_container, row)
                    }
                }
                "quote" -> {
                    val items = block.optJSONArray("items") ?: JSONArray()
                    if (items.length() == 0) continue
                    val rotate = block.optString("rotate", "daily")
                    val base = if (rotate == "daily") localEpochDay(now) else AiWidgetStore.stateInt(context, schemaId, blockId, "q", 0).toLong()
                    val index = Math.floorMod(base, items.length().toLong()).toInt()
                    val v = RemoteViews(pkg, R.layout.ai_widget_quote)
                    v.setTextViewText(R.id.aiw_text, items.optString(index))
                    v.textColor(R.id.aiw_text, theme.text)
                    if (rotate == "tap") v.setOnClickPendingIntent(R.id.aiw_text, tap(context, appWidgetId, schemaId, blockId, "next"))
                    root.addView(R.id.aiw_container, v)
                }
                "buttons" -> {
                    if (buttonsLast && item === planned.last()) spacer()
                    val row = RemoteViews(pkg, R.layout.ai_widget_buttons)
                    row.removeAllViews(R.id.aiw_buttons)
                    val buttons = block.optJSONArray("buttons") ?: JSONArray()
                    for (n in 0 until minOf(buttons.length(), if (tiny) 2 else 4)) {
                        val button = buttons.optJSONObject(n) ?: continue
                        val b = RemoteViews(pkg, R.layout.ai_widget_button)
                        b.setInt(R.id.aiw_button_bg, "setColorFilter", theme.buttonFill)
                        b.setInt(R.id.aiw_button_bg, "setImageAlpha", theme.buttonAlpha)
                        b.setImageViewResource(R.id.aiw_icon, iconRes(button.optString("icon")))
                        b.setInt(R.id.aiw_icon, "setColorFilter", theme.buttonContent)
                        val label = button.optString("label")
                        if (label.isEmpty()) b.setViewVisibility(R.id.aiw_label, View.GONE)
                        else b.setTextViewText(R.id.aiw_label, label)
                        b.setTextColor(R.id.aiw_label, theme.buttonContent)
                        b.setContentDescription(R.id.aiw_button, label.ifEmpty { button.optJSONObject("action")?.optString("kind") ?: "" })
                        actionIntent(context, button.optJSONObject("action"))?.let { b.setOnClickPendingIntent(R.id.aiw_button, it) }
                        row.addView(R.id.aiw_buttons, b)
                    }
                    root.addView(R.id.aiw_container, row)
                }
                "notes", "tasks", "meetings" -> {
                    usesNotes = true
                    val type = block.optString("type")
                    val data = snapshotBlocks?.optJSONObject(blockId)
                    val rows = data?.optJSONArray("rows")
                    drawn = if (rows == null || rows.length() == 0) 1 else minOf(rows.length(), cut ?: 8)
                    if (data == null || rows == null) {
                        hint(context, root, strings.get(if (data?.optBoolean("locked") == true) "countsOnly" else "openApp", "Open Vaulto to show your notes"), theme)
                    } else if (rows.length() == 0) {
                        val key = when (type) { "tasks" -> "noTasks"; "meetings" -> "noMeetings"; else -> "noNotes" }
                        hint(context, root, strings.get(key, "Nothing here yet"), theme, null)
                    } else {
                        val done = AiWidgetStore.doneTasks(context, schemaId, blockId)
                        for (n in 0 until minOf(rows.length(), cut ?: 8)) {
                            val item = rows.optJSONObject(n) ?: continue
                            root.addView(R.id.aiw_container, taskOrNoteRow(context, appWidgetId, schemaId, blockId, n, item, done, theme, strings, now))
                        }
                    }
                }
                "agenda", "events" -> {
                    calendarUsed = true
                    val type = block.optString("type")
                    // The calendar is read live; only the plan's tasks come from the app's snapshot.
                    if (type == "agenda") usesNotes = true
                    val range = block.optString("range", "today")
                    val limit = minOf(block.optInt("limit", 5).coerceIn(1, 6), cut ?: 6)
                    val data = snapshotBlocks?.optJSONObject(blockId)
                    val locked = data?.optBoolean("locked") == true
                    val showEvents = type == "events" || block.optBoolean("events", true)
                    val nowMs = now.timeInMillis
                    val today = AiWidgetCalendar.startOfDay(nowMs)
                    val (from, to) = when (range) {
                        "tomorrow" -> Pair(today + DAY_MS, today + 2 * DAY_MS)
                        "week", "next" -> Pair(nowMs, today + 7 * DAY_MS)
                        else -> Pair(nowMs, today + DAY_MS)
                    }
                    val events = if (showEvents) AiWidgetCalendar.events(context, from, to, nowMs, if (range == "next") 6 else limit) else emptyList()
                    events?.let { calendarEvents.addAll(it) }
                    val record = type == "events" && block.optBoolean("record", true)
                    val meetingTag = strings.get("meetingTag", "meeting")

                    if (range == "next" && tiny) {
                        val next = events?.firstOrNull { !it.allDay } ?: events?.firstOrNull()
                        val v = when {
                            events == null -> tinyValue(context, "—", strings.get("calendarOff", "Allow calendar access in Vaulto"), theme, openLink(context, "vaultonote://widgets"))
                            next == null -> tinyValue(context, "—", strings.get("noEvents", "No meetings ahead"), theme, null)
                            else -> {
                                val until = untilText(context, strings, nowMs, next)
                                val whenText = eventTime(context, strings, now, next, true).takeIf { it != until } ?: ""
                                tinyValue(
                                    context, until,
                                    if (locked) whenText else listOf(whenText, next.title).filter { it.isNotEmpty() }.joinToString(" · "),
                                    theme, AiWidgetCalendar.openEvent(context, next),
                                ).also { row ->
                                    // The main button stays: record this meeting.
                                    if (record) {
                                        row.setViewVisibility(R.id.aiw_action, View.VISIBLE)
                                        row.setImageViewResource(R.id.aiw_action, R.drawable.ic_widget_mic)
                                        row.setInt(R.id.aiw_action, "setColorFilter", theme.accent)
                                        row.setContentDescription(R.id.aiw_action, strings.get("recordMeeting", "Record meeting"))
                                        row.setOnClickPendingIntent(R.id.aiw_action, recordLink(context, meetingTag, if (locked) "" else next.title))
                                    }
                                }
                            }
                        }
                        root.addView(R.id.aiw_container, v)
                    } else if (range == "next") {
                        val next = events?.firstOrNull { !it.allDay } ?: events?.firstOrNull()
                        val v = bigView()
                        v.setTextColor(R.id.aiw_value, theme.accent)
                        v.textColor(R.id.aiw_caption, theme.secondary)
                        when {
                            events == null -> {
                                v.setTextViewText(R.id.aiw_value, "—")
                                v.setTextViewText(R.id.aiw_caption, strings.get("calendarOff", "Allow calendar access in Vaulto"))
                                v.setOnClickPendingIntent(R.id.aiw_block, openLink(context, "vaultonote://widgets"))
                            }
                            next == null -> {
                                v.setTextViewText(R.id.aiw_value, "—")
                                v.setTextViewText(R.id.aiw_caption, strings.get("noEvents", "No meetings ahead"))
                            }
                            else -> {
                                val until = untilText(context, strings, nowMs, next)
                                v.setTextViewText(R.id.aiw_value, until)
                                // Far away, "until" is already the start time: not twice.
                                val whenText = eventTime(context, strings, now, next, true).takeIf { it != until } ?: ""
                                v.setTextViewText(R.id.aiw_caption, if (locked) whenText else listOf(whenText, next.title).filter { it.isNotEmpty() }.joinToString(" · "))
                                if (narrow && record) v.setInt(R.id.aiw_caption, "setMaxLines", 1)
                                v.setOnClickPendingIntent(R.id.aiw_block, AiWidgetCalendar.openEvent(context, next))
                            }
                        }
                        root.addView(R.id.aiw_container, v)
                        if (record && next != null) {
                            val row = RemoteViews(pkg, R.layout.ai_widget_buttons)
                            row.removeAllViews(R.id.aiw_buttons)
                            val b = RemoteViews(pkg, R.layout.ai_widget_button)
                            b.setInt(R.id.aiw_button_bg, "setColorFilter", theme.buttonFill)
                            b.setInt(R.id.aiw_button_bg, "setImageAlpha", theme.buttonAlpha)
                            b.setImageViewResource(R.id.aiw_icon, R.drawable.ic_widget_mic)
                            b.setInt(R.id.aiw_icon, "setColorFilter", theme.buttonContent)
                            val label = strings.get("recordMeeting", "Record meeting")
                            // 2x2: the mic alone, a long label was cut off at the bottom.
                            if (narrow) b.setViewVisibility(R.id.aiw_label, View.GONE)
                            b.setTextViewText(R.id.aiw_label, label)
                            b.setTextColor(R.id.aiw_label, theme.buttonContent)
                            b.setContentDescription(R.id.aiw_button, label)
                            b.setOnClickPendingIntent(R.id.aiw_button, recordLink(context, meetingTag, if (locked) "" else next.title))
                            row.addView(R.id.aiw_buttons, b)
                            root.addView(R.id.aiw_container, row)
                        }
                    } else {
                        // Tasks with dates from notes (snapshot) and calendar events, by time.
                        val items = mutableListOf<PlanItem>()
                        val taskRows = if (type == "agenda") data?.optJSONArray("rows") else null
                        if (taskRows != null) {
                            for (n in 0 until taskRows.length()) {
                                val row = taskRows.optJSONObject(n) ?: continue
                                items.add(PlanItem(row.optLong("at", nowMs), row.optBoolean("overdue"), null, row, n))
                            }
                        }
                        events?.forEach { items.add(PlanItem(if (it.allDay) maxOf(it.begin, from) else it.begin, false, it, null, -1)) }
                        val sorted = items.sortedWith(compareBy<PlanItem> { !it.overdue }.thenBy { it.at }).take(limit)
                        drawn = if (locked) 2 else maxOf(sorted.size, 1)
                        if (locked) {
                            val v = bigView()
                            v.setTextViewText(R.id.aiw_value, items.size.toString())
                            v.setTextViewText(R.id.aiw_caption, strings.get(if (type == "agenda") "planCount" else "eventCount", "Plans and meetings"))
                            v.setTextColor(R.id.aiw_value, theme.accent)
                            v.textColor(R.id.aiw_caption, theme.secondary)
                            v.setOnClickPendingIntent(R.id.aiw_block, openLink(context, "vaultonote://home"))
                            root.addView(R.id.aiw_container, v)
                        } else if (sorted.isEmpty()) {
                            if (events == null && type == "events") {
                                hint(context, root, strings.get("calendarOff", "Allow calendar access in Vaulto"), theme, openLink(context, "vaultonote://widgets"))
                            } else {
                                hint(context, root, strings.get(if (type == "agenda") "noPlans" else "noEvents", "Nothing planned"), theme, null)
                            }
                        } else {
                            val done = AiWidgetStore.doneTasks(context, schemaId, blockId)
                            for (item in sorted) {
                                val event = item.event
                                if (event != null) {
                                    val v = RemoteViews(pkg, R.layout.ai_widget_event)
                                    v.setImageViewResource(R.id.aiw_check, R.drawable.ic_aiw_clock)
                                    v.setInt(R.id.aiw_check, "setColorFilter", theme.accent)
                                    v.setTextViewText(R.id.aiw_time, eventTime(context, strings, now, event, range == "week"))
                                    v.textColor(R.id.aiw_time, theme.text)
                                    v.setTextViewText(R.id.aiw_text, event.title)
                                    v.textColor(R.id.aiw_text, theme.text)
                                    v.setOnClickPendingIntent(R.id.aiw_row, AiWidgetCalendar.openEvent(context, event))
                                    if (record && !event.allDay) {
                                        v.setViewVisibility(R.id.aiw_action, View.VISIBLE)
                                        v.setInt(R.id.aiw_action, "setColorFilter", theme.accent)
                                        v.setContentDescription(R.id.aiw_action, strings.get("recordMeeting", "Record meeting"))
                                        v.setOnClickPendingIntent(R.id.aiw_action, recordLink(context, meetingTag, event.title))
                                    }
                                    root.addView(R.id.aiw_container, v)
                                } else if (item.task != null) {
                                    root.addView(R.id.aiw_container, taskOrNoteRow(context, appWidgetId, schemaId, blockId, item.index, item.task, done, theme, strings, now, range == "week"))
                                }
                            }
                        }
                    }
                }
                "stat" -> {
                    usesNotes = true
                    val data = snapshotBlocks?.optJSONObject(blockId)
                    if (tiny) {
                        val value = if (data != null && data.has("value")) data.optString("value") else "—"
                        root.addView(R.id.aiw_container, tinyValue(context, value, block.optString("label"), theme, openLink(context, "vaultonote://home")))
                        continue
                    }
                    val v = bigView()
                    v.setTextViewText(R.id.aiw_value, if (data != null && data.has("value")) data.optString("value") else "—")
                    v.setTextViewText(R.id.aiw_caption, block.optString("label"))
                    v.setTextColor(R.id.aiw_value, theme.accent)
                    v.textColor(R.id.aiw_caption, theme.secondary)
                    v.setOnClickPendingIntent(R.id.aiw_block, openLink(context, "vaultonote://home"))
                    root.addView(R.id.aiw_container, v)
                }
                "data" -> {
                    val view = dataBlocks?.optJSONObject(blockId)
                    val label = block.optString("place").ifEmpty { block.optString("label") }
                    val open = openLink(context, "vaultonote://home")
                    val rows = view?.optJSONArray("rows")
                    if (view == null || (rows == null && !view.has("value"))) {
                        val v = bigView()
                        v.setTextViewText(R.id.aiw_value, "—")
                        v.textColor(R.id.aiw_value, theme.secondary)
                        // Asked and unavailable (offline, server without data yet) or not asked yet.
                        val tried = view?.optLong("triedAt", 0L) ?: 0L
                        val status = if (view?.optBoolean("missing") == true) {
                            // The server has no data service (old gateway): no time, no promise.
                            listOf(strings.get("dataMissing", "Data not available"))
                        } else if (view?.optBoolean("unavailable") == true) {
                            listOf(strings.get("dataUnavailable", "Data not available yet"), if (tried > 0L) timeText(context, now, tried) else "")
                        } else {
                            listOf(strings.get("loading", "Loading…"))
                        }
                        v.setTextViewText(R.id.aiw_caption, (listOf(label) + status).filter { it.isNotEmpty() }.joinToString(" · "))
                        v.textColor(R.id.aiw_caption, theme.secondary)
                        v.setOnClickPendingIntent(R.id.aiw_block, open)
                        root.addView(R.id.aiw_container, v)
                    } else if (tiny && view.has("value")) {
                        root.addView(R.id.aiw_container, tinyValue(context, view.optString("value"), view.optString("caption").ifEmpty { label }, theme, open))
                    } else {
                        if (view.has("value")) {
                            val v = bigView()
                            v.setTextViewText(R.id.aiw_value, view.optString("value"))
                            v.setTextViewText(R.id.aiw_caption, view.optString("caption"))
                            v.setTextColor(R.id.aiw_value, theme.accent)
                            v.textColor(R.id.aiw_caption, theme.secondary)
                            v.setOnClickPendingIntent(R.id.aiw_block, open)
                            root.addView(R.id.aiw_container, v)
                        } else if (view.optString("caption").isNotEmpty()) {
                            val h = RemoteViews(pkg, R.layout.ai_widget_header)
                            h.setTextViewText(R.id.aiw_text, view.optString("caption"))
                            h.textColor(R.id.aiw_text, theme.text)
                            root.addView(R.id.aiw_container, h)
                        }
                        if (rows != null) {
                            for (n in 0 until minOf(rows.length(), cut ?: 5)) {
                                val item = rows.optJSONObject(n) ?: continue
                                val row = RemoteViews(pkg, R.layout.ai_widget_row)
                                row.setTextViewText(R.id.aiw_text, item.optString("text"))
                                row.setImageViewResource(R.id.aiw_check, R.drawable.ic_aiw_dot)
                                row.setInt(R.id.aiw_check, "setColorFilter", theme.accent)
                                row.textColor(R.id.aiw_text, theme.text)
                                val href = item.optString("href")
                                row.setOnClickPendingIntent(R.id.aiw_row, if (href.startsWith("https://")) openLink(context, href) else open)
                                root.addView(R.id.aiw_container, row)
                            }
                        }
                        // Always the time of the values shown: without network they get older, not wrong.
                        val fetchedAt = view.optLong("fetchedAt", 0L)
                        if (fetchedAt > 0L && !tiny) {
                            val footer = RemoteViews(pkg, R.layout.ai_widget_footer)
                            val text = listOf(view.optString("attribution"), timeText(context, now, fetchedAt)).filter { it.isNotEmpty() }.joinToString(" · ")
                            footer.setTextViewText(R.id.aiw_text, text)
                            footer.textColor(R.id.aiw_text, theme.secondary)
                            root.addView(R.id.aiw_container, footer)
                        }
                    }
                }
            }
            used += if (drawn >= 0) drawn else AiWidgetLayout.plannedRows(listOf(item))
        }

        if (!tiny) {
            root.addView(R.id.aiw_container, RemoteViews(pkg, R.layout.ai_widget_spacer_bottom))
            if (AiWidgetLayout.isSparse(used, size)) {
                root.setViewVisibility(R.id.aiw_spacer_top, View.VISIBLE)
                // Buttons that end the widget already have the free room above them.
                if (!buttonsLast) root.setViewVisibility(R.id.aiw_spacer_bottom, View.VISIBLE)
            }
        }
        if (calendarUsed) AiWidgetCalendar.scheduleRefresh(context, now.timeInMillis, calendarEvents)

        // Note data is only as fresh as the last time the app was open: say when that was.
        val updatedAt = snapshot?.optLong("updatedAt", 0L) ?: 0L
        if (usesNotes && updatedAt > 0L && !tiny) {
            val footer = RemoteViews(pkg, R.layout.ai_widget_footer)
            footer.setTextViewText(R.id.aiw_text, strings.get("updated", "Updated {time}").replace("{time}", timeText(context, now, updatedAt)))
            footer.textColor(R.id.aiw_text, theme.secondary)
            root.addView(R.id.aiw_container, footer)
        }
        return root
    }

    private data class PlanItem(val at: Long, val overdue: Boolean, val event: AiWidgetCalendar.Event?, val task: JSONObject?, val index: Int)

    private fun hint(context: Context, root: RemoteViews, text: String, theme: Theme, click: PendingIntent? = openLink(context, "vaultonote://home")) {
        val v = RemoteViews(context.packageName, R.layout.ai_widget_text)
        v.setTextViewText(R.id.aiw_text, text)
        v.textColor(R.id.aiw_text, theme.secondary)
        v.setTextViewTextSize(R.id.aiw_text, TypedValue.COMPLEX_UNIT_SP, 12f)
        if (click != null) v.setOnClickPendingIntent(R.id.aiw_text, click)
        root.addView(R.id.aiw_container, v)
    }

    /** "Record the meeting": a voice note with the event's name as title and the meeting tag. */
    private fun recordLink(context: Context, tag: String, title: String): PendingIntent {
        val query = listOf("tag" to tag.filter { it.isLetterOrDigit() || it == '_' || it == '-' }, "title" to title.take(120))
            .filter { it.second.isNotEmpty() }
            .joinToString("&") { "${it.first}=${Uri.encode(it.second)}" }
        return openLink(context, "vaultonote://record" + if (query.isNotEmpty()) "?$query" else "")
    }

    /** The app's language (set by the app with its strings); dates and times follow it, not the phone's. */
    private var locale: Locale = Locale.getDefault()

    private fun sameLanguageAsPhone() = locale.language == Locale.getDefault().language

    // The phone's 12/24-hour setting when the app speaks the phone's language, else the language's own.
    private fun clock(context: Context, at: Long): String =
        if (sameLanguageAsPhone()) DateFormat.getTimeFormat(context).format(at)
        else java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT, locale).format(at)

    /** Time on a 2x2 or tall widget (widgetLayout.NARROW_CLOCK_SP) and its AM/PM share (DAY_PERIOD_RATIO). */
    private const val NARROW_CLOCK_SP = 34f
    private const val DAY_PERIOD_RATIO = 0.5f

    /**
     * A 12-hour TextClock pattern ("h:mm a", "a h:mm") with the AM/PM mark at
     * half size. The spans go through RemoteViews and stay when TextClock formats it.
     */
    fun smallDayPeriod(pattern: String): CharSequence {
        val out = android.text.SpannableString(pattern)
        var quoted = false
        var i = 0
        while (i < pattern.length) {
            val c = pattern[i]
            if (c == '\'') quoted = !quoted
            else if (!quoted && c == 'a') {
                var end = i
                while (end < pattern.length && pattern[end] == 'a') end++
                out.setSpan(android.text.style.RelativeSizeSpan(DAY_PERIOD_RATIO), i, end, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                i = end
                continue
            }
            i++
        }
        return out
    }

    /** "Sat, Dec 19" on narrow widgets (2x1, 2x2, tall), "Saturday, December 19" on wide ones. Same skeletons as WidgetPreview. */
    private fun shortDatePattern(narrow: Boolean): String = DateFormat.getBestDateTimePattern(locale, if (narrow) "EEEdMMM" else "EEEEdMMMM")

    private fun weekday(at: Long): String = java.text.SimpleDateFormat("EEE", locale).format(at)

    /** 14:30, "All day", or on another day "Mon 14:30". */
    private fun eventTime(context: Context, strings: Strings, now: Calendar, event: AiWidgetCalendar.Event, withDay: Boolean): String {
        val sameDay = localEpochDay(now) == localEpochDay(Calendar.getInstance().apply { timeInMillis = event.begin })
        val time = if (event.allDay) strings.get("allDay", "All day") else clock(context, event.begin)
        return if (withDay && !sameDay && event.begin > now.timeInMillis) "${weekday(event.begin)} $time" else time
    }

    /** "Now", "in 25 min", or the start time when it is further away. */
    private fun untilText(context: Context, strings: Strings, nowMs: Long, event: AiWidgetCalendar.Event): String {
        if (event.allDay) return strings.get("allDay", "All day")
        val minutes = (event.begin - nowMs + 59_999L) / 60_000L
        val sameDay = localEpochDay(Calendar.getInstance().apply { timeInMillis = nowMs }) ==
            localEpochDay(Calendar.getInstance().apply { timeInMillis = event.begin })
        return when {
            event.begin <= nowMs -> strings.get("now", "Now")
            minutes < 60 -> strings.get("inMinutes", "in {n} min").replace("{n}", minutes.toString())
            sameDay -> clock(context, event.begin)
            else -> "${weekday(event.begin)} ${clock(context, event.begin)}"
        }
    }

    /**
     * A row from the snapshot: a note (opens it) or an open task (circle that
     * ticks it here; the app writes the tick into the note when it is opened).
     */
    private fun taskOrNoteRow(
        context: Context, appWidgetId: Int, schemaId: String, blockId: String, index: Int,
        item: JSONObject, done: Set<String>, theme: Theme, strings: Strings, now: Calendar, withDay: Boolean = false,
    ): RemoteViews {
        val task = item.optJSONObject("task")
        val v = RemoteViews(context.packageName, R.layout.ai_widget_event)
        val at = item.optLong("at", 0L)
        val overdue = item.optBoolean("overdue")
        val timeLabel = if (task != null && at > 0L) {
            val sameDay = localEpochDay(now) == localEpochDay(Calendar.getInstance().apply { timeInMillis = at })
            val t = if (item.optBoolean("allDay")) "" else clock(context, at)
            when {
                overdue -> "!"
                withDay && !sameDay -> listOf(weekday(at), t).filter { it.isNotEmpty() }.joinToString(" ")
                else -> t
            }
        } else ""
        if (timeLabel.isEmpty()) v.setViewVisibility(R.id.aiw_time, View.GONE) else v.setTextViewText(R.id.aiw_time, timeLabel)
        if (overdue) v.setTextColor(R.id.aiw_time, theme.accent) else v.textColor(R.id.aiw_time, theme.text)
        v.setTextViewText(R.id.aiw_text, item.optString("text"))
        val href = item.optString("href")
        if (href.startsWith("vaultonote://")) v.setOnClickPendingIntent(R.id.aiw_row, openLink(context, href))
        if (task != null) {
            val ticked = done.contains(task.optString("t"))
            v.setImageViewResource(R.id.aiw_check, if (ticked) R.drawable.ic_aiw_checked else R.drawable.ic_aiw_unchecked)
            v.textColor(R.id.aiw_text, if (ticked) theme.secondary else theme.text)
            if (!ticked) v.setOnClickPendingIntent(R.id.aiw_check, tap(context, appWidgetId, schemaId, blockId, "tick:$index"))
            v.setContentDescription(R.id.aiw_check, strings.get("markDone", "Mark done"))
        } else {
            v.setImageViewResource(R.id.aiw_check, R.drawable.ic_aiw_note)
            v.textColor(R.id.aiw_text, theme.text)
        }
        v.setInt(R.id.aiw_check, "setColorFilter", theme.accent)
        if (item.optBoolean("sub")) {
            val pad = (20 * context.resources.displayMetrics.density).toInt()
            v.setViewPadding(R.id.aiw_row, pad, 0, 0, 0)
        }
        return v
    }

    private fun timeText(context: Context, now: Calendar, at: Long): String {
        val sameDay = localEpochDay(now) == localEpochDay(Calendar.getInstance().apply { timeInMillis = at })
        return if (sameDay) clock(context, at)
        else if (sameLanguageAsPhone()) DateFormat.getDateFormat(context).format(at)
        else java.text.DateFormat.getDateInstance(java.text.DateFormat.SHORT, locale).format(at)
    }

    private fun iconRes(name: String): Int = when (name) {
        "mic" -> R.drawable.ic_widget_mic
        "edit" -> R.drawable.ic_widget_edit
        "ask" -> R.drawable.ic_widget_ask
        "note" -> R.drawable.ic_aiw_note
        "tag" -> R.drawable.ic_aiw_tag
        "link" -> R.drawable.ic_aiw_link
        "app" -> R.drawable.ic_aiw_app
        "check" -> R.drawable.ic_aiw_check
        "star" -> R.drawable.ic_aiw_star
        "heart" -> R.drawable.ic_aiw_heart
        "clock" -> R.drawable.ic_aiw_clock
        else -> R.drawable.ic_aiw_note
    }
}
