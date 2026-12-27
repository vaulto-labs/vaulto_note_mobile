import { parseTimings, tokenize, type TimedPhrase } from '../utils/phraseTiming';
import type { InkRecording } from './drawingFormat';
import { PLAY_LEAD_MS } from './inkAudio';
import type { InkStroke } from './ink';

// Ink and speech: which phrase of a recording's transcript was being said as
// a stroke was written. The words are the recording's own, not the note's
// text, so editing the note cannot put other words into the speaker's mouth.
// Whenever the moment or the words are not certain the answer is null: no
// quote beats a wrong one. Pure, so it is unit-tested.

/** What the note knows about a recording (a VoiceRecording fits). */
export type SpokenRecording = { file_path: string; transcription?: string | null; timings?: string | null };

/** A tapped place in a recording: index in the drawing's recordings, and ms into it. */
export type InkMoment = { rec: number; at: number };

/**
 * A phrase of the transcript. `wordsAfter`: words without a time follow it, so
 * a gap before the next phrase is not a pause but speech we cannot place.
 */
export type SpokenPhrase = TimedPhrase & { wordsAfter: boolean };

/**
 * A longer phrase is cut to about this many characters around the moment: what
 * three lines on a phone hold, so the words of the moment are never cut off.
 */
export const QUOTE_CHARS = 110;
/** The same for Chinese, Japanese and Korean, whose characters are twice as wide. */
const WIDE_QUOTE_CHARS = 50;
const WIDE = /[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/;

/**
 * The longest a phrase of this length can plausibly take. Timings carried over
 * from another pass, or a segment with a long silence in it, can stretch a few
 * words over minutes; where in them a stroke falls is then anyone's guess.
 */
const longestSeconds = (text: string): number => 5 + text.length * 0.5;

const fileKey = (path: string): string => path.trim().replace(/^file:\/\//, '').replace(/\/+/g, '/').replace(/^\//, '');

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * The timed phrases of each of the drawing's recordings, by their index; null
 * where there are none: the recording is not in the note any more, has no
 * transcript yet, or has one without times.
 */
export const spokenPhrases = (recordings: InkRecording[], known: SpokenRecording[]): (SpokenPhrase[] | null)[] => {
    const byFile = new Map(known.filter((item) => item.file_path).map((item) => [fileKey(item.file_path), item]));
    return recordings.map((recording) => {
        const source = recording.path ? byFile.get(fileKey(recording.path)) : undefined;
        const timings = source?.transcription ? parseTimings(source.timings) : null;
        if (!source || !timings) {
            return null;
        }
        const transcript = squash(source.transcription || '');
        const phrases: SpokenPhrase[] = [];
        let end = 0;
        for (const phrase of timings.phrases) {
            const text = squash(phrase.text);
            const from = transcript.indexOf(text, end);
            if (from < 0) {
                // Transcribing again without times keeps the old ones in the
                // database: they describe other words than the transcript has.
                return null;
            }
            if (phrases.length) {
                phrases[phrases.length - 1].wordsAfter = tokenize(transcript.slice(end, from)).length > 0;
            }
            end = from + text.length;
            phrases.push({ ...phrase, wordsAfter: false });
        }
        phrases[phrases.length - 1].wordsAfter = tokenize(transcript.slice(end)).length > 0;
        return phrases;
    });
};

/** True when some stroke belongs to a recording whose words are known. */
export const hasSpokenInk = (strokes: InkStroke[], phrases: (SpokenPhrase[] | null)[]): boolean =>
    strokes.some((stroke) => stroke.at !== undefined && stroke.rec !== undefined && !!phrases[stroke.rec]);

/**
 * The phrase being said `atMs` into the recording. In a pause it is the one
 * that just ended, as long as playing from the stroke still catches it.
 */
export const phraseAt = (phrases: SpokenPhrase[] | null | undefined, atMs: number): SpokenPhrase | null => {
    if (!phrases || !Number.isFinite(atMs)) {
        return null;
    }
    const at = atMs / 1000;
    let current: SpokenPhrase | null = null;
    for (const phrase of phrases) {
        if (phrase.start <= at && (!current || phrase.start >= current.start)) {
            current = phrase;
        }
    }
    if (!current) {
        return null;
    }
    const heardUntil = current.end + (current.wordsAfter ? 0 : PLAY_LEAD_MS / 1000);
    if (at > heardUntil || current.end - current.start > longestSeconds(current.text)) {
        return null;
    }
    return current;
};

/** The phrase on one line; a long one is cut around the words said at `atMs`. */
export const quoteOf = (phrase: TimedPhrase, atMs: number): string => {
    const text = squash(phrase.text);
    const limit = WIDE.test(text) ? WIDE_QUOTE_CHARS : QUOTE_CHARS;
    if (text.length <= limit) {
        return text;
    }
    const span = phrase.end - phrase.start;
    const share = span > 0 ? Math.min(1, Math.max(0, (atMs / 1000 - phrase.start) / span)) : 0;
    let from = Math.round(Math.min(text.length - limit, Math.max(0, share * text.length - limit / 2)));
    let to = from + limit;
    // Cut between words where there are spaces nearby (Chinese and Japanese have none).
    if (from > 0) {
        const space = text.indexOf(' ', from - 1);
        if (space >= 0 && space < from + 25) {
            from = space + 1;
        }
    }
    if (to < text.length) {
        const space = text.lastIndexOf(' ', to);
        if (space > to - 25) {
            to = space;
        }
    }
    // A character stored as two halves (outside the BMP) is not cut in the middle.
    const isLowHalf = (index: number) => /[\uDC00-\uDFFF]/.test(text.charAt(index));
    if (isLowHalf(from)) from += 1;
    if (isLowHalf(to)) to -= 1;
    return `${from > 0 ? '…' : ''}${text.slice(from, to).trim()}${to < text.length ? '…' : ''}`;
};

/** What was being said at a tapped moment, ready to show, or null when not known for certain. */
export const quoteAt = (phrases: (SpokenPhrase[] | null)[], moment: InkMoment | null): string | null => {
    const phrase = moment && phraseAt(phrases[moment.rec], moment.at);
    return phrase ? quoteOf(phrase, moment.at) : null;
};
