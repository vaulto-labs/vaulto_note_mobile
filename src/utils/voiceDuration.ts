/**
 * The length shown on a voice note's card, from what is already stored about
 * the recording (never by decoding the audio): the note's own audio_duration,
 * the length kept in the audio embed, or the recording row's duration. Older
 * or synced notes often have only the last one filled.
 */

type RecordingMeta = { file_path?: string | null; duration?: number | null; created_at?: string | null };

const positive = (seconds?: number | null): number =>
    typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : 0;

const fileName = (path?: string | null): string => (path ? path.split(/[\\/]/).pop() || '' : '');

export function pickVoiceDuration(input: {
    noteDuration?: number | null;
    embeddedDuration?: number | null;
    /** The audio the card stands for (the note's file or the first embed), to pick its own row. */
    audioPath?: string | null;
    recordings?: RecordingMeta[] | null;
}): number {
    const direct = positive(input.noteDuration) || positive(input.embeddedDuration);
    if (direct) return direct;
    const recordings = (input.recordings || []).filter((r) => positive(r.duration));
    if (!recordings.length) return 0;
    const name = fileName(input.audioPath);
    const own = name ? recordings.find((r) => fileName(r.file_path) === name) : undefined;
    if (own) return positive(own.duration);
    // No match by file: the first recording made, as the card shows the first audio.
    const first = [...recordings].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))[0];
    return positive(first.duration);
}

/** "0:07", "12:30"; '' when unknown. */
export function formatVoiceDuration(seconds?: number | null): string {
    if (!positive(seconds)) return '';
    const total = Math.round(seconds as number);
    if (total <= 0) return '';
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
