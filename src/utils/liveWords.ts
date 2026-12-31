/**
 * When the words the phone's own recognizer heard while recording become the note's
 * text: whenever nothing better came (no internet, minutes used up, no speech model,
 * cloud AI off, a refused upload). The person sees what they said at once; the audio is
 * kept and can be transcribed again by hand. Pure, tested in tests/liveWords.test.cjs.
 */

export type LiveWordsUse =
    /** Nothing was heard, or a proper transcript came or is about to: leave it. */
    | 'no'
    | 'use'
    /** Few words for the length of the recording: the recognizer gave up partway, and the person is told. */
    | 'usePartial';

const PARTIAL_FROM_SECONDS = 30;
/** People say two words a second; under this many the rest was not heard. */
const WORDS_PER_SECOND = 0.4;
/** Chinese and Japanese have no spaces: about two characters make a word. */
const countWords = (text: string): number => {
    const joined = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
    return joined > 0 ? Math.ceil(joined / 2) : text.split(/\s+/).filter(Boolean).length;
};

export const useOfLiveWords = (options: {
    /** The words heard live; '' for a meeting (its parts have their own way). */
    heard: string;
    durationSeconds: number;
    /** The transcription brought an answer, even an empty one (silence). */
    transcribed: boolean;
    /** The speech model was given back to the person: the queue goes on with it in a moment. */
    yielded: boolean;
    /** The queue sends the recording again by itself (no internet, a dropped connection). */
    comesByItself: boolean;
}): LiveWordsUse => {
    const heard = options.heard.trim();
    if (!heard || options.transcribed || options.yielded) return 'no';
    const partial = options.durationSeconds >= PARTIAL_FROM_SECONDS && countWords(heard) < options.durationSeconds * WORDS_PER_SECOND;
    if (!partial) return 'use';
    // Half of what was said must not stand for all of it when the whole is on its way.
    return options.comesByItself ? 'no' : 'usePartial';
};
