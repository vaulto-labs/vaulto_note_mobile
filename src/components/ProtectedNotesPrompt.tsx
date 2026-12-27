import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ProtectedNotesDecisionNeededError, ProtectedNotesQuestion, useEncryption } from '../context/EncryptionContext';
import type { ProtectedNotesDecision } from '../utils/storage';
import { getErrorMessage } from '../utils/errorMessage';
import { appAlert } from './AppAlert';

/** What turning encryption off asks about protected notes (also in DisableEncryptionModal). */
export const protectedNotesCopy = (t: TFunction, question: ProtectedNotesQuestion) => ({
    title: t('settings.protectedOff.title', 'Protected notes: {{count}}', { count: question.ids.length }),
    intro: t('settings.protectedOff.intro', 'Without end-to-end encryption, protected notes can’t stay on the server. What should happen to them?'),
    unprotectDesc: t('settings.protectedOff.unprotectDesc', 'Remove protection: the notes will be stored on the server without end-to-end encryption and sync like any other note.'),
    unprotect: t('settings.protectedOff.unprotect', 'Remove protection and sync'),
    keepDesc: t('settings.protectedOff.keepDesc', 'Keep only on this phone: the notes are deleted from the server and may disappear from your other devices. If you lose this phone or delete the app, there is no other copy.'),
    keep: t('settings.protectedOff.keep', 'Keep only on this phone'),
    later: question.disableStarted
        ? t('settings.protectedOff.waiting', 'Turning encryption off is waiting for your answer. Until then nothing is deleted, and these notes don’t sync.')
        : t('settings.protectedOff.cancelNote', 'If you cancel, encryption stays on and nothing changes.'),
    cancel: question.disableStarted ? t('common.notNow', 'Not now') : t('common.cancel', 'Cancel'),
});

/** Puts the question, and turns encryption off with the answer. */
export const askAboutProtectedNotes = (
    t: TFunction,
    question: ProtectedNotesQuestion,
    resetEncryption: (decision: ProtectedNotesDecision) => Promise<unknown>,
): void => {
    const copy = protectedNotesCopy(t, question);
    const answer = (choice: ProtectedNotesDecision['choice']) => {
        resetEncryption({ choice, ids: question.ids }).catch((error) => {
            if (error instanceof ProtectedNotesDecisionNeededError) askAboutProtectedNotes(t, error.question, resetEncryption);
            else appAlert(t('common.failedTitle', 'Failed'), getErrorMessage(error, t('aux.disableEncryptionFailed', 'Failed to disable encryption.')));
        });
    };
    appAlert(copy.title, [copy.intro, copy.unprotectDesc, copy.keepDesc, copy.later].join('\n\n'), [
        { text: copy.cancel, style: 'cancel' },
        { text: copy.unprotect, onPress: () => answer('unprotect') },
        { text: copy.keep, onPress: () => answer('keep_local') },
    ]);
};

/**
 * Turning encryption off was cut short (the app was closed, or an older version
 * could not finish it) and protected notes still wait for a decision. Asked once
 * per run of the app; Settings → "End-to-end encryption" → "Continue" asks again.
 */
export const ProtectedNotesPrompt = () => {
    const { t } = useTranslation();
    const { protectedNotesQuestion, resetEncryption } = useEncryption();
    const askedRef = useRef(false);

    useEffect(() => {
        if (!protectedNotesQuestion || askedRef.current) return;
        askedRef.current = true;
        askAboutProtectedNotes(t, protectedNotesQuestion, resetEncryption);
    }, [protectedNotesQuestion, resetEncryption, t]);

    return null;
};
