/**
 * "Allow cloud AI?" is asked for a new recording right away, before it is
 * stored, not once it has been.
 *
 * A recording is stored as an encrypted copy (AudioService.saveAudioFile, AES
 * in JS over the whole file) and put in a note before it is transcribed. The
 * cloud consent question used to come only from the transcription request,
 * after all of that: for a long file shared into Vaulto by a guest (no consent
 * yet) that meant minutes of waiting on "Transcribing…" before being asked
 * anything. The cloud needs none of that preparation (the gateway takes the
 * file as it is: m4a/mp3/ogg/wav/flac/webm, no conversion on the phone), and
 * the phone's model needs it only once the person has chosen it.
 *
 * So the question comes first. A "yes" is stored, which lets the recording go
 * out before its encrypted copy is written (utils/uploadBeforeEncrypt). A "no"
 * keeps the old order (stored, saved, queued) and the request is then made
 * without asking again: with the speech model on the phone it is transcribed
 * there, otherwise it ends as a refusal and its choices are offered
 * (utils/cloudRefusal), exactly as after a "no" from the request itself.
 * Nothing else is asked early: the "private note" question, protected notes,
 * the phone's model, offline and meetings keep the old order.
 *
 * Pure: tested under node (tests/earlyCloudConsent.test.cjs).
 */

export type EarlyConsentAnswer = 'granted' | 'refused' | 'unknown';

/**
 * Whether to ask now. The checks run one by one and stop at the first "no"
 * (as in decideUploadBeforeEncrypt); a check that fails means "no": the old
 * order, where the request asks, is always safe.
 */
export const shouldAskCloudConsentEarly = async (
    facts: {
        /** "To text" is on for this recording. */
        transcribe: boolean;
        meeting: boolean;
        protectedNote: boolean;
    },
    checks: {
        /** The phone's model transcribes (chosen, or offline with the model ready). */
        onDevice: () => Promise<boolean>;
        /** Cloud consent is already stored: nothing to ask. */
        cloudConsent: () => Promise<boolean>;
        /** The "private note" question would come up: that one keeps its place. */
        privateQuestion: () => Promise<boolean>;
        offline: () => Promise<boolean>;
    },
): Promise<boolean> => {
    if (!facts.transcribe || facts.meeting || facts.protectedNote) return false;
    try {
        if (await checks.onDevice()) return false;
        if (await checks.cloudConsent()) return false;
        if (await checks.privateQuestion()) return false;
        return !(await checks.offline());
    } catch {
        return false;
    }
};

/**
 * The transcription request after an early answer may still show the
 * question only if nothing was answered: a "no" is not asked twice.
 */
export const requestMayAskConsent = (answer: EarlyConsentAnswer | null): boolean => answer !== 'refused';
