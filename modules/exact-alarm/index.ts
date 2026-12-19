import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

type ExactAlarmNative = {
    canScheduleExactAlarms(): boolean;
    openExactAlarmSettings(): boolean;
};

// Optional: a dev client built before this module simply reports "unknown".
const native = Platform.OS === 'android' ? requireOptionalNativeModule<ExactAlarmNative>('ExactAlarm') : null;

/** Whether reminders ring at their exact time; null when this build cannot tell. */
export const canScheduleExactAlarms = (): boolean | null => {
    if (Platform.OS !== 'android') return true;
    if (!native) return null;
    try {
        return native.canScheduleExactAlarms();
    } catch {
        return null;
    }
};

/** Opens Android's "Alarms & reminders" page for Vaulto. */
export const openExactAlarmSettings = (): boolean => {
    if (!native) return false;
    try {
        return native.openExactAlarmSettings();
    } catch {
        return false;
    }
};
