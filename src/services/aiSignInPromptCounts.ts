import AsyncStorage from '@react-native-async-storage/async-storage';
import {
    countSignInPrompt,
    parseSignInPromptCounts,
    type SignInPromptCounts,
    type SignInPromptSource,
} from '../utils/aiSignInPrompt';

/**
 * How many times "Sign in to use AI" was shown, by source (utils/aiSignInPrompt).
 * On this phone only: nothing is sent anywhere. The app has no anonymous
 * counters going to the server; if that is wanted later, the counts could go
 * with the next sign-in or account creation (one small object, no note text),
 * so a guest who never signs in is never reported.
 */
const KEY = 'vaulto_ai_signin_prompts_v1';

let queue: Promise<unknown> = Promise.resolve();

export const recordSignInPrompt = (source: SignInPromptSource): void => {
    queue = queue
        .then(async () => {
            const counts = parseSignInPromptCounts(await AsyncStorage.getItem(KEY));
            await AsyncStorage.setItem(KEY, JSON.stringify(countSignInPrompt(counts, source, new Date())));
        })
        .catch(() => undefined);
};

export const getSignInPromptCounts = async (): Promise<SignInPromptCounts> => {
    await queue;
    return parseSignInPromptCounts(await AsyncStorage.getItem(KEY).catch(() => null));
};
