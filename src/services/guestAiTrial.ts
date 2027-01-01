import AsyncStorage from '@react-native-async-storage/async-storage';
import { getOnDeviceTranscription, storage } from '../utils/storage';
import { isAccountRequiredAnswer } from '../utils/sessionErrors';
import {
    afterGuestAiAnswer,
    afterGuestAiRefusal,
    guestAiRefusalOf,
    GuestAiRefusedError,
    guestAiStart,
    guestAiTrialOf,
    parseGuestAiTrial,
    type GuestAiRefusal,
    type GuestAiTrial,
} from '../utils/guestAiTrial';
import { isCloudAIAllowed } from './cloudAIConsent';

/**
 * The tries of cloud AI without an account (utils/guestAiTrial), as the server last
 * told them: with every guest session (api/auth) and every answer. Kept on the phone.
 */
const KEY = 'vaulto_guest_ai_trial_v1';
const LEFT_HEADER = 'X-Vaulto-Guest-AI-Left';
/** A tap does not wait longer than this to learn whether there are tries. */
const ASK_TIMEOUT_MS = 5000;

const save = async (trial: GuestAiTrial): Promise<void> => {
    await AsyncStorage.setItem(KEY, JSON.stringify(trial)).catch(() => undefined);
};

/** The server created or renewed a guest session. */
export const noteGuestSession = (profile: Parameters<typeof guestAiTrialOf>[0]): Promise<void> => save(guestAiTrialOf(profile));

/** The guest signed in on this phone; null for an account or no session. */
const guestId = async (): Promise<string | null> => {
    if (await storage.getRefreshToken()) return null;
    const profile = await storage.getUserProfile();
    return profile?.provider === 'anonymous' ? profile.id : null;
};

const read = async (userId: string): Promise<GuestAiTrial | null> => {
    const trial = parseGuestAiTrial(await AsyncStorage.getItem(KEY).catch(() => null));
    return trial?.userId === userId ? trial : null;
};

/** Read here and not from the provider: without a downloaded model "Only on this device" still names the cloud. */
const cloudAllowed = async (): Promise<boolean> => !(await getOnDeviceTranscription()) && await isCloudAIAllowed();

/** What the guest may do now: null for an account; `refusal` null when an AI action can start. */
export const guestAiStatus = async (): Promise<{ left: number | null; refusal: GuestAiRefusal | null } | null> => {
    const userId = await guestId();
    if (!userId) return null;
    const allowed = await cloudAllowed();
    let trial = await read(userId);
    if (!trial && allowed) {
        // A session from before this version: signing the same guest in again tells
        // the tries. No text goes to a server that has not offered them.
        const { renewGuestToken } = await import('../api/tokenRefresh');
        await Promise.race([renewGuestToken(), new Promise((resolve) => setTimeout(resolve, ASK_TIMEOUT_MS))]);
        trial = await read(userId);
    }
    return { left: trial?.left ?? null, refusal: guestAiStart(trial, allowed) };
};

/**
 * Right before a guest's text is sent: throws GuestAiRefusedError unless this very
 * request may go. False for an account, whose requests do not change.
 */
export const beginGuestAi = async (text: string): Promise<boolean> => {
    const userId = await guestId();
    if (!userId) return false;
    const trial = await read(userId);
    const refusal = guestAiStart(trial, await cloudAllowed(), text.length);
    if (refusal) throw new GuestAiRefusedError(refusal, trial?.maxChars ?? null);
    return true;
};

const update = async (change: (trial: GuestAiTrial) => GuestAiTrial): Promise<GuestAiTrial | null> => {
    const userId = await guestId();
    const trial = userId ? await read(userId) : null;
    if (!trial) return null;
    const next = change(trial);
    await save(next);
    return next;
};

/** An answer came: the tries left, by its header. */
export const noteGuestAiAnswer = async (response: { headers?: { get(name: string): string | null } }): Promise<void> => {
    await update((trial) => afterGuestAiAnswer(trial, response.headers?.get(LEFT_HEADER)));
};

/** The server refused the guest (401): what is left now, and the error to throw. */
export const guestAiRefused = async (status: number, body: unknown): Promise<GuestAiRefusedError> => {
    const refusal = guestAiRefusalOf(body);
    const trial = await update((known) => afterGuestAiRefusal(known, refusal, isAccountRequiredAnswer(status, body)));
    return new GuestAiRefusedError(refusal, trial?.maxChars ?? null);
};

/** Whether to point a guest at the AI actions: by what is known here, nothing is asked. */
export const guestAiOffered = async (): Promise<boolean> => {
    const userId = await guestId();
    return !!userId && guestAiStart(await read(userId), await cloudAllowed()) === null;
};

/** Tries left to show; null when there is nothing to say (an account, or no tries here). */
export const guestAiCallsLeft = async (): Promise<number | null> => {
    const userId = await guestId();
    return userId ? (await read(userId))?.left ?? null : null;
};
