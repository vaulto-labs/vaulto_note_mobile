/**
 * Exact reminder time on Android. expo-notifications sets a reminder as an
 * exact alarm only when Android allows exact alarms (SCHEDULE_EXACT_ALARM,
 * a special access the user grants in "Alarms & reminders"); otherwise Android
 * may deliver it up to about an hour late. Granted by default on Android 12–13,
 * denied by default for new installs on Android 14+; always exact before 12 and
 * on iOS. Pure (no React Native), so tests can load it.
 */

/** Ask again at most this often, and only when a reminder is being set. */
export const EXACT_ALARM_ASK_INTERVAL_MS = 30 * 24 * 3600_000;

/**
 * exact: the reminder rings on time; ask: it may be late, offer the setting
 * now; late: it may be late, do not bother the user (asked recently, or this
 * build cannot tell).
 */
export type ExactAlarmStep = 'exact' | 'ask' | 'late';

export function exactAlarmStep(input: {
    platform: string;
    /** Android API level (Platform.Version). */
    apiLevel: number;
    /** canScheduleExactAlarms(); null when the native check is missing. */
    canScheduleExact: boolean | null;
    /** When the user was last offered the setting (ms), if ever. */
    askedAt: number | null;
    now: number;
}): ExactAlarmStep {
    if (input.platform !== 'android' || input.apiLevel < 31) return 'exact';
    if (input.canScheduleExact === true) return 'exact';
    if (input.canScheduleExact === null) return 'late';
    if (input.askedAt !== null && input.now - input.askedAt < EXACT_ALARM_ASK_INTERVAL_MS) return 'late';
    return 'ask';
}

/**
 * A reminder set while exact alarms were off stays a late alarm even after the
 * user allows them: those still to come are set again, once exact alarms are on.
 */
export function remindersToReschedule<T extends { id: string; at: string }>(
    entries: T[],
    scheduledIds: Set<string>,
    now: number,
): T[] {
    return entries.filter((entry) => {
        const at = new Date(entry.at).getTime();
        return Number.isFinite(at) && at > now && scheduledIds.has(entry.id);
    });
}
