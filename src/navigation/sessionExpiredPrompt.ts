import i18n from '../i18n';
import { appAlert } from '../components/AppAlert';
import { onAccountRequired, onSessionExpired } from '../api/sessionFetch';
import { navigationRef } from './deepLinks';

/**
 * The session could not be renewed (api/sessionFetch): one calm sentence and
 * the way back, instead of the server's "Invalid credentials". The notes stay.
 */
const showSessionExpired = () => {
    appAlert(
        i18n.t('auth.sessionExpiredTitle', { defaultValue: 'Your session has expired' }),
        i18n.t('auth.sessionExpiredText', { defaultValue: 'Sign in again to keep using AI and sync. Your notes stay on this phone.' }),
        [
            { text: i18n.t('common.notNow', { defaultValue: 'Not now' }), style: 'cancel' },
            {
                text: i18n.t('auth.signInAgain', { defaultValue: 'Sign in again' }),
                onPress: () => {
                    if (navigationRef.isReady()) (navigationRef.navigate as any)('SignIn');
                },
            },
        ],
        { cancelable: true },
    );
};

/**
 * A guest asked for cloud AI: the server needs an account for it. Offer the
 * sign-in (an account is created there too); the guest session stays as it is.
 */
const showAccountRequired = () => {
    appAlert(
        i18n.t('alerts.aiLockedTitle', { defaultValue: 'Sign in to use AI — it’s free' }),
        i18n.t('alerts.aiLockedText', { defaultValue: 'Vaulto AI works with a free account. AI on this device works without one.' }),
        [
            { text: i18n.t('common.notNow', { defaultValue: 'Not now' }), style: 'cancel' },
            {
                text: i18n.t('auth.signIn', { defaultValue: 'Sign in' }),
                onPress: () => {
                    if (navigationRef.isReady()) (navigationRef.navigate as any)('SignIn');
                },
            },
        ],
        { cancelable: true },
    );
};

export const installSessionExpiredPrompt = (): (() => void) => {
    const offExpired = onSessionExpired(showSessionExpired);
    const offAccount = onAccountRequired(showAccountRequired);
    return () => {
        offExpired();
        offAccount();
    };
};
