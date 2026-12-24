import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useEncryption } from '../context/EncryptionContext';
import { getErrorMessage } from '../utils/errorMessage';
import { appAlert } from './AppAlert';

/**
 * End-to-end encryption is off for the account, and this phone had no room to
 * re-encrypt all of its notes and recordings. The key is here, so nothing is
 * locked: the person is asked to free some space, not for a passphrase. Asked
 * once per run of the app; it is tried again whenever the app comes back.
 */
export const KeyRescuePrompt = () => {
    const { t } = useTranslation();
    const { keyRescuePaused, retryKeyRescue } = useEncryption();
    const askedRef = useRef(false);

    useEffect(() => {
        if (!keyRescuePaused || askedRef.current) return;
        askedRef.current = true;
        const ask = (message: string) => appAlert(t('settings.keyRescue.title', 'Free up storage space'), message, [
            { text: t('common.notNow', 'Not now'), style: 'cancel' },
            {
                text: t('settings.keyRescue.retry', 'Try again'),
                onPress: () => { retryKeyRescue().catch((error) => ask(getErrorMessage(error))); },
            },
        ]);
        ask(t('settings.keyRescue.body', 'End-to-end encryption is off for your account, but this phone doesn’t have enough room to finish re-encrypting its notes and recordings. They all still open and nothing is lost; sync may wait until this is done. Free up some space and try again.'));
    }, [keyRescuePaused, retryKeyRescue, t]);

    return null;
};
