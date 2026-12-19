/**
 * A meeting is transcribed in parts (services/meetingTranscription). When some
 * parts fail (no cloud minutes, no connection) the note still gets the text of
 * the parts that came back, in order, with a marker line in place of each run
 * of missing parts. A later retry sends only the missing parts and puts their
 * text where the marker is. Pure: no React, storage or i18n.
 */

import { isUsageLimitError } from './usageLimitError';

/** A run of missing parts, `from`..`to` inclusive, and the exact marker line put in the note for it. */
export interface MeetingGap {
    from: number;
    to: number;
    marker: string;
}

export type MeetingGapReason = 'limit' | 'network' | 'model' | 'error';

/** What a marker line says about a run of missing parts; the screen turns it into words. */
export interface MeetingGapLabel {
    /** 1-based: "3", or "5–14" for a run. */
    parts: string;
    several: boolean;
    start: string;
    end: string;
}

/** 13:30, or 1:02:30 past an hour. */
export const formatMeetingClock = (seconds: number): string => {
    const total = Math.max(0, Math.round(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (value: number) => String(value).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
};

/**
 * Where each part sits in the recording. Parts are cut at a fixed length
 * (`nominalSeconds`); a part's own measured length is used when known, and the
 * last part ends with the recording.
 */
export const meetingPartSpans = (
    durations: (number | undefined)[],
    nominalSeconds: number,
    totalSeconds?: number,
): { start: number; end: number }[] => {
    let start = 0;
    return durations.map((duration, index) => {
        const own = typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : nominalSeconds;
        let end = start + own;
        if (index === durations.length - 1 && typeof totalSeconds === 'number' && totalSeconds > start) end = totalSeconds;
        const span = { start, end };
        start = end;
        return span;
    });
};

export const meetingGapLabel = (from: number, to: number, spans: { start: number; end: number }[]): MeetingGapLabel => ({
    parts: from === to ? String(from + 1) : `${from + 1}–${to + 1}`,
    several: from !== to,
    start: formatMeetingClock(spans[from]?.start ?? 0),
    end: formatMeetingClock(spans[to]?.end ?? spans[from]?.end ?? 0),
});

/** Why the parts are missing, from the error of the part that failed. */
export const meetingGapReason = (error: string | undefined, errorKind: string | undefined, modelRequiredError?: string): MeetingGapReason => {
    if (errorKind === 'network') return 'network';
    if (error && modelRequiredError && error === modelRequiredError) return 'model';
    // Only a real limit refusal: the gateway and custom servers answer 403 for other reasons too.
    if (isUsageLimitError(error)) return 'limit';
    const raw = (error || '').toLowerCase();
    if (/network|timed out|timeout|offline|connection/.test(raw)) return 'network';
    return 'error';
};

/**
 * The meeting's text from what is known: each part's text (silent parts add
 * nothing) and one marker per run of missing parts (`texts[i] === undefined`),
 * over `from`..`to` only (default: all). Parts are separated by a blank line,
 * as a complete meeting is.
 */
export const assembleMeetingText = (
    texts: (string | undefined)[],
    markerFor: (from: number, to: number) => string,
    from: number = 0,
    to: number = texts.length - 1,
): { text: string; gaps: MeetingGap[] } => {
    const blocks: string[] = [];
    const gaps: MeetingGap[] = [];
    let index = from;
    while (index <= to) {
        if (texts[index] === undefined) {
            let end = index;
            while (end + 1 <= to && texts[end + 1] === undefined) end++;
            const marker = markerFor(index, end);
            gaps.push({ from: index, to: end, marker });
            blocks.push(marker);
            index = end + 1;
            continue;
        }
        const text = (texts[index] || '').trim();
        if (text) blocks.push(text);
        index++;
    }
    return { text: blocks.join('\n\n'), gaps };
};

/** Some text came back: worth putting in the note now rather than waiting for the rest. */
export const hasMeetingText = (texts: (string | undefined)[]): boolean =>
    texts.some((text) => !!text?.trim());

const decodeEntities = (text: string): string =>
    text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&#x27;|&apos;/gi, "'")
        .replace(/&amp;/gi, '&');

const sameLine = (a: string, b: string): boolean =>
    a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/**
 * Puts `replacement` where the marker line is: a paragraph of an editor note
 * (HTML) or a line of a plain one. An empty replacement removes the line.
 * `null` when the marker is not there any more (edited or deleted by hand).
 */
export const replaceMeetingMarker = (
    content: string,
    marker: string,
    replacement: string,
    toHtml: (markdown: string) => string,
): string | null => {
    if (/<\/?[a-z][\s\S]*>/i.test(content)) {
        const paragraph = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
        let match: RegExpExecArray | null;
        while ((match = paragraph.exec(content))) {
            const text = decodeEntities(match[1].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''));
            if (!sameLine(text, marker)) continue;
            const before = content.slice(0, match.index);
            let after = content.slice(match.index + match[0].length);
            if (replacement.trim()) return before + toHtml(replacement.trim()) + after;
            // Removed: so is the blank paragraph that kept it apart from the next one.
            const blank = /^\s*<p\b[^>]*>(?:\s|&nbsp;|<br\s*\/?>)*<\/p>/i.exec(after);
            if (blank && /<p\b[^>]*>(?:\s|&nbsp;|<br\s*\/?>)*<\/p>\s*$/i.test(before)) after = after.slice(blank[0].length);
            return before + after;
        }
        return null;
    }
    const lines = content.split('\n');
    const at = lines.findIndex((line) => sameLine(line, marker));
    if (at < 0) return null;
    if (replacement.trim()) {
        lines.splice(at, 1, replacement.trim());
    } else {
        lines.splice(at, 1);
        // No double blank line where the marker was.
        if (at > 0 && at < lines.length && !lines[at - 1].trim() && !lines[at].trim()) lines.splice(at, 1);
    }
    return lines.join('\n');
};

/**
 * After a retry: each old marker gets the text of its parts now known (and a
 * new, narrower marker for those still missing). A marker no longer in the
 * note is not lost: its text goes in `appended`, under `headingFor`, for the
 * caller to add at the end. Returns the markers left in the note.
 */
export const fillMeetingGaps = (
    content: string,
    gaps: MeetingGap[],
    texts: (string | undefined)[],
    markerFor: (from: number, to: number) => string,
    toHtml: (markdown: string) => string,
    headingFor: (from: number, to: number) => string,
): { content: string; gaps: MeetingGap[]; appended: string[] } => {
    let next = content;
    const left: MeetingGap[] = [];
    const appended: string[] = [];
    for (const gap of gaps) {
        const filled = assembleMeetingText(texts, markerFor, gap.from, gap.to);
        if (filled.gaps.length === 1 && filled.gaps[0].from === gap.from && filled.gaps[0].to === gap.to) {
            // Nothing new for this run: its marker stays as it was.
            left.push(gap);
            continue;
        }
        const replaced = gap.marker ? replaceMeetingMarker(next, gap.marker, filled.text, toHtml) : null;
        if (replaced !== null) {
            next = replaced;
            left.push(...filled.gaps);
            continue;
        }
        // The marker was edited away: the words still go in, at the end, saying where they belong.
        const words = texts.slice(gap.from, gap.to + 1).map((text) => (text || '').trim()).filter(Boolean).join('\n\n');
        if (words) appended.push(`${headingFor(gap.from, gap.to)}\n\n${words}`);
        // Still-missing parts of it are retried; with no marker to fill, their
        // text will be added at the end too.
        for (const still of filled.gaps) left.push({ ...still, marker: '' });
    }
    return { content: next, gaps: left, appended };
};
