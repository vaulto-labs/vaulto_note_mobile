import { useSyncExternalStore } from 'react';
import { subscribeOfflineDownload } from '../services/offlineMode';
import { getPhoneSwitch, isPhoneModelComing, PhoneSwitch, subscribePhoneSwitch } from '../services/phoneTranscription';

/** "Keep it on this phone instead": where the switch is now. */
export const usePhoneSwitch = (): PhoneSwitch => useSyncExternalStore(subscribePhoneSwitch, getPhoneSwitch);

/** A model is downloading (Android): a recording without text gets it afterwards, by itself. */
export const usePhoneModelComing = (): boolean => useSyncExternalStore(subscribeOfflineDownload, isPhoneModelComing);
