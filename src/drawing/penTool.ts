/**
 * What a touch on the drawing canvas does, chosen when it lands. Runs as a
 * worklet in the canvas's pan gesture and in Node tests.
 *
 * The pen's eraser end, or the pen with a side button held, erases with any
 * tool picked (InkInputView marks such a pen with a negative pressure). The
 * picked tool is never changed, so the next stroke without the button draws
 * with it again.
 */

export type PenCanvasMode = 'ink' | 'erase' | 'text' | 'select' | 'listen';

/** What one touch does; 'none' leaves it alone, 'scroll' pans the page. */
export type TouchAction = 'none' | 'scroll' | 'text' | 'listen' | 'select' | 'erase' | 'draw';

/** True for a pen sample InkInputView marked as erasing (pressure at or below eraserPressure / 2). */
export const penErases = (isStylus: boolean, pressure: number | null | undefined, eraserPressure: number): boolean => {
    'worklet';
    return isStylus && typeof pressure === 'number' && pressure <= eraserPressure / 2;
};

export type TouchInput = {
    mode: PenCanvasMode;
    /** Only the pen draws; fingers scroll. */
    stylusOnly: boolean;
    isStylus: boolean;
    /** See penErases. */
    erasing: boolean;
    /** Android draws ink natively: a finger reaching the gesture in ink mode is a scroll or zoom on its way. */
    nativeInk: boolean;
};

export const touchAction = ({ mode, stylusOnly, isStylus, erasing, nativeInk }: TouchInput): TouchAction => {
    'worklet';
    const pen = isStylus || erasing;
    // Typing a label is fine with a finger; drawing obeys pen-only mode.
    if (stylusOnly && !pen && mode !== 'text' && mode !== 'listen') {
        return 'scroll';
    }
    if (nativeInk && mode === 'ink' && !pen) {
        return 'none';
    }
    if (erasing || mode === 'erase') {
        return 'erase';
    }
    if (mode === 'text' || mode === 'listen' || mode === 'select') {
        return mode;
    }
    return 'draw';
};
