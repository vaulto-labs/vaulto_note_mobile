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
