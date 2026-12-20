/**
 * A recording that could not go to the cloud because the person switched
 * "Cloud AI" off in Settings. Nothing is asked: cloud AI is on by default for
 * everyone, and when it is off the phone's speech model takes the recording if
 * it is ready (TranscriptionService); otherwise the audio is saved without
 * text ('consent' in the queue, shown as audio only) and goes on its own once
 * cloud AI is on again or the model is ready. Pure, no imports: tested under node.
 */

/**
 * After an attempt that ended without text: was it cloud AI being off, as
 * opposed to a real failure? Only then is the recording kept as audio only and
 * no error is shown (one line saying cloud AI is off).
 */
export const isCloudOff = (result: { success: boolean; errorKind?: string }): boolean =>
    !result.success && result.errorKind === 'cloudOff';

/**
 * Where a recording that waits for cloud AI ('consent', or 'declined' kept
 * from the old "Allow cloud AI?" question) may be transcribed without anyone
 * asking: the cloud when cloud AI is on, else the phone with its model ready,
 * else nowhere (nothing is sent, not even the question to the server which AI
 * it uses). Read on the phone only (services/cloudAIConsent).
 */
export const cloudWaitRetryRoute = (context: { cloudAllowed: boolean; localSpeechReady: boolean }): 'cloud' | 'device' | null => {
    if (context.cloudAllowed) return 'cloud';
    return context.localSpeechReady ? 'device' : null;
};

/**
 * Before "Transcribing…" is shown for a new recording (or a retry): will this
 * one surely end as "cloud AI is off"? Cloud AI is off in Settings, the phone's
 * model will not take it (not chosen, not downloaded) and it is not a protected
 * note (those never go to the cloud and have their own prompt). Then nothing
 * is transcribed: the note says at once that the audio is kept without text,
 * instead of "Transcribing…" for as long as the encrypted copy takes (a minute
 * for a long shared file) and only then "cloud AI is off". A check that fails
 * means "no": the old way (try, then say) is always safe.
 */
export const cloudOffBeforeTranscribing = async (
    facts: { transcribe: boolean; protectedNote: boolean },
    checks: {
        /** The phone's model transcribes (chosen, or offline with the model ready). */
        onDevice: () => Promise<boolean>;
        /** "Cloud AI" is on in Settings (and a custom server's address is usable). */
        cloudAllowed: () => Promise<boolean>;
        /** The phone's speech model is downloaded and on: the fallback when the cloud is off. */
        localSpeechReady: () => Promise<boolean>;
    },
): Promise<boolean> => {
    if (!facts.transcribe || facts.protectedNote) return false;
    try {
        if (await checks.onDevice()) return false;
        if (await checks.cloudAllowed()) return false;
        return !(await checks.localSpeechReady());
    } catch {
        return false;
    }
};
