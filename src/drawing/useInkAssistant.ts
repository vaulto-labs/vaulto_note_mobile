import { MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';
import { askInkAssistant } from '../services/AIService';
import { renderDrawingForExport, DrawingCanvasHandle } from './DrawingCanvas';
import { DrawingAction, DrawingContent, DrawingState, Selection, TextBox } from './drawingModel';
import { groupIntoLines } from './handwriting';
import { hasInkResult, hasInkText, inkHistory } from './inkAnswer';
import {
    InkArea,
    InkFrame,
    InkWordInfo,
    applyInkActions,
    describeInk,
    dominantColor,
    frameFor,
    parseInkActions,
    selectionArea,
} from './inkAssist';
import { recognitionAvailable, recognizeEachLine } from './recognizer';

/** One message in the assistant panel. */
export type InkTurn = {
    id: number;
    role: 'user' | 'assistant';
    text: string;
    /** The answer changed the page (and can be taken back while nothing else changed it). */
    changedPage?: boolean;
    /** Markdown the answer wrote into the note. */
    noteText?: string;
    error?: boolean;
};

type Options = {
    stateRef: MutableRefObject<DrawingState>;
    dispatch: (action: DrawingAction) => void;
    selectionRef: MutableRefObject<Selection>;
    clearSelection: () => void;
    textBoxesRef: MutableRefObject<TextBox[]>;
    canvasRef: MutableRefObject<DrawingCanvasHandle | null>;
    docWidth: number;
    /** Ink colour for the assistant's own marks when the page has none. */
    fallbackColor: string;
    /** The note's text, for context (Markdown). */
    getNoteText?: () => Promise<string>;
    /** Puts the assistant's Markdown into the note. */
    onWriteNote?: (markdown: string) => void;
    /** The note may not leave the phone (protected note, "only on this device"). */
    onDeviceOnly?: boolean;
    /** Text for an answer with no words of its own. */
    labels: { done: string; noted: string; failed: (error: unknown) => string };
};

/** Recognition of the area's writing waits at most this long; the picture carries it anyway. */
const RECOGNIZE_BUDGET_MS = 2500;

const withTimeout = <T,>(promise: Promise<T>, ms: number, fallback: T): Promise<T> => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(fallback); });
});

/** The area a request is about: the selection when there is one, else what is on screen. */
const requestArea = (
    content: DrawingContent,
    boxes: TextBox[],
    selection: Selection,
    canvas: DrawingCanvasHandle | null,
    docWidth: number,
): { area: InkArea; scope: 'selection' | 'view' } => {
    const picked = selectionArea(content, boxes, selection);
    if (picked) {
        return { area: picked, scope: 'selection' };
    }
    const visible = canvas?.getVisibleArea();
    if (visible && visible.width > 0 && visible.height > 0) {
        return { area: visible, scope: 'view' };
    }
    return { area: { x: 0, y: 0, width: docWidth, height: docWidth * 1.4 }, scope: 'view' };
};

/** The words of the area's writing with their boxes, read on the device. */
const readWords = async (content: DrawingContent, indices: number[], frame: InkFrame): Promise<InkWordInfo[]> => {
    if (!recognitionAvailable() || !indices.length) return [];
    const lines = groupIntoLines(content.strokes, indices);
    if (!lines.length) return [];
    const read = await withTimeout(recognizeEachLine(content.strokes, lines), RECOGNIZE_BUDGET_MS, [] as string[]);
    const { area, scale } = frame;
    const px = (v: number) => Math.round(v * 10) / 10;
    return lines
        .map((line, index) => ({
            text: (read[index] || '').trim(),
            box: [
                px((line.minX - area.x) * scale),
                px((line.minY - area.y) * scale),
                px((line.maxX - line.minX) * scale),
                px((line.maxY - line.minY) * scale),
            ] as [number, number, number, number],
            ids: line.strokes.map((i) => `s${i}`),
        }))
        .filter((word) => word.text);
};

/**
 * The drawing assistant's conversation: each request is about the selection
 * or what is on screen; the answer is applied at once as one undo step, and
 * text for the note is handed to the note.
 */
export const useInkAssistant = (options: Options) => {
    const optionsRef = useRef(options);
    optionsRef.current = options;
    const [turns, setTurns] = useState<InkTurn[]>([]);
    const [busy, setBusy] = useState(false);
    const nextId = useRef(1);
    /** The request in flight; a newer one or a cancel makes its answer void. */
    const requestSeq = useRef(0);
    /** Stops that request: on the phone the model would go on for a minute and hold up the next one. */
    const running = useRef<AbortController | null>(null);
    /** The page the last answer produced, so it can be taken back while it is still the page. */
    const lastEdit = useRef<{ turnId: number; content: DrawingContent } | null>(null);
    const [, setEditVersion] = useState(0);

    const push = useCallback((turn: Omit<InkTurn, 'id'>): number => {
        const id = nextId.current++;
        setTurns((list) => [...list, { ...turn, id }]);
        return id;
    }, []);

    const ask = useCallback(async (raw: string) => {
        const request = raw.trim();
        const o = optionsRef.current;
        if (!request) return;
        const seq = ++requestSeq.current;
        running.current?.abort();
        const controller = new AbortController();
        running.current = controller;
        const history = inkHistory(turns);
        push({ role: 'user', text: request });
        setBusy(true);
        try {
            const content = o.stateRef.current.content;
            const boxes = o.textBoxesRef.current;
            const { area, scope } = requestArea(content, boxes, o.selectionRef.current, o.canvasRef.current, o.docWidth);
            const frame = frameFor(area);
            const { items, refs } = describeInk(content, boxes, frame);
            let image: string | undefined;
            if (!o.onDeviceOnly) {
                try {
                    const [page] = renderDrawingForExport(content, o.docWidth, 'jpeg', { ...area, pixelWidth: frame.width });
                    image = `data:image/jpeg;base64,${page.base64}`;
                } catch (error) {
                    console.warn('[InkAI] picture failed', error);
                }
            }
            const strokeIndices = [...refs.strokes.values()].map((stroke) => content.strokes.indexOf(stroke)).filter((i) => i >= 0);
            const [words, noteText] = await Promise.all([
                readWords(content, strokeIndices, frame),
                o.getNoteText ? o.getNoteText().catch(() => '') : Promise.resolve(''),
            ]);
            const answer = await askInkAssistant({
                request,
                width: frame.width,
                height: frame.height,
                scope,
                image,
                strokes: items,
                words,
                noteText: noteText.slice(0, 6000),
                history,
                onDeviceOnly: o.onDeviceOnly,
                signal: controller.signal,
            });
            if (seq !== requestSeq.current) return;

            const actions = parseInkActions(answer.actions);
            const pageInk = [...refs.strokes.values()];
            const color = dominantColor(pageInk.length ? pageInk : content.strokes, o.fallbackColor);
            const result = applyInkActions(o.stateRef.current.content, actions, frame, refs, color, {
                docWidth: o.docWidth,
                textBoxes: o.textBoxesRef.current,
            });
            const noteMarkdown = o.onWriteNote ? result.notes.map((note) => note.markdown).join('\n\n') : '';
            if (!hasInkResult(answer.reply, result.changed, !!noteMarkdown)) {
                throw new Error('LLM returned empty response');
            }
            if (result.changed) {
                o.clearSelection();
                o.dispatch({ type: 'replaceContent', content: result.content });
            }
            if (noteMarkdown && o.onWriteNote) {
                o.onWriteNote(noteMarkdown);
            }
            const text = (hasInkText(answer.reply) ? answer.reply.trim() : '')
                || (result.changed ? o.labels.done : o.labels.noted);
            const turnId = push({
                role: 'assistant',
                text,
                changedPage: result.changed,
                noteText: noteMarkdown || undefined,
            });
            lastEdit.current = result.changed ? { turnId, content: result.content } : null;
            setEditVersion((v) => v + 1);
        } catch (error) {
            if (seq !== requestSeq.current) return;
            console.warn('[InkAI] request failed', error);
            push({ role: 'assistant', text: o.labels.failed(error), error: true });
        } finally {
            if (seq === requestSeq.current) setBusy(false);
        }
    }, [push, turns]);

    const cancel = useCallback(() => {
        requestSeq.current++;
        running.current?.abort();
        setBusy(false);
    }, []);

    /** Whether this answer's page change is still the page (nothing drawn since). */
    const canTakeBack = (turnId: number): boolean => {
        const edit = lastEdit.current;
        return !!edit && edit.turnId === turnId && optionsRef.current.stateRef.current.content === edit.content;
    };

    const takeBack = useCallback((turnId: number) => {
        const edit = lastEdit.current;
        const o = optionsRef.current;
        if (!edit || edit.turnId !== turnId || o.stateRef.current.content !== edit.content) return;
        o.dispatch({ type: 'undo' });
        lastEdit.current = null;
        setTurns((list) => list.map((turn) => (turn.id === turnId ? { ...turn, changedPage: false } : turn)));
    }, []);

    const reset = useCallback(() => {
        requestSeq.current++;
        running.current?.abort();
        lastEdit.current = null;
        setTurns([]);
        setBusy(false);
    }, []);

    // A drawing closed with a request in flight must not apply it to the next one.
    useEffect(() => () => {
        requestSeq.current++;
        running.current?.abort();
    }, []);

    return { turns, busy, ask, cancel, canTakeBack, takeBack, reset };
};
