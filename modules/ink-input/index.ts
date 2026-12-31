import React from 'react';
import { NativeModules, NativeSyntheticEvent, Platform, View, ViewProps } from 'react-native';
import { requireNativeModule, requireNativeView } from 'expo';

/**
 * A View that makes Android deliver every touch sample inside it without
 * batching, keeps a resting palm away while a pen writes and marks an erasing
 * pen (see InkInputView.kt). A plain View elsewhere.
 */
export const InkInputView: React.ComponentType<ViewProps> = Platform.OS === 'android'
    ? requireNativeView('InkInput')
    : View;

/** Pen pressure that InkInputView reports for the eraser end or the side button. */
export const ERASER_PRESSURE = -2;

/** True when strokes are drawn natively, under the pen, by InkLiveView (Android 10+). */
export const NATIVE_INK: boolean = Platform.OS === 'android'
    && !!(requireNativeModule('InkInput') as { nativeInk?: boolean }).nativeInk;

/** What the next stroke drawn natively looks like. */
export type InkLiveConfig = {
    /** Touches on the view draw (ink mode, nothing over the canvas). */
    enabled: boolean;
    /** Revision of the picked tool, given back with what was drawn with it. */
    rev: number;
    /** Fingers draw too; otherwise only the pen. */
    fingers: boolean;
    tool: string;
    color: string;
    size: number;
    thinning: number;
    streamline: number;
    taper: boolean;
    nib: number;
    opacity: number;
    grain: boolean;
    snapShapes: boolean;
    /** Dark mode on the theme paper: ink shows smart-inverted, as on the canvas. */
    invert: boolean;
    /**
     * How the canvas blends the stroke into the ink under it (a highlighter):
     * the layer then paints the blended result over a copy of the canvas.
     */
    blend: 'multiply' | 'screen' | null;
    hoverColor: string;
    /** [docWidth, pitch, pageHeight, pageCount] for pages, which clip the ink; null for a canvas. */
    pages: number[] | null;
    /** Touches draw a lasso loop (the select tool) instead of ink; `enabled` must be on. */
    lasso?: boolean;
    /**
     * The selection the canvas moves, scales and turns, where a lasso touch goes
     * to the canvas instead: [minX, minY, maxX, maxY] in document units, then in
     * screen points the box's pad, the handles' pad, the turn handle's stem and
     * the handles' reach. Null with nothing selected.
     */
    keep?: number[] | null;
};

export type InkLassoEvent = {
    id: number;
    /** `rev` of the config it was drawn with, and when the pen came down (ms of system uptime). */
    rev?: number;
    began?: number;
    /** Viewport when the native layer started the loop: [tx, ty, scale]. */
    transform?: number[];
    /** The loop, flat [x, y, ...] in document units. */
    points: number[];
};

export type InkStrokeEvent = {
    id: number;
    /** `rev` of the config it was drawn with, and when the pen came down (ms of system uptime). */
    rev?: number;
    began?: number;
    /** The pan and zoom the samples were mapped with: [tx, ty, scale]. */
    transform?: number[];
    tool: string;
    color: string;
    size: number;
    /** Straightened into a shape by holding the pen still. */
    shape: boolean;
    /** Flat [x, y, pressure, ...] in document units. */
    points: number[];
};

export type InkLiveHandle = {
    setConfig: (config: InkLiveConfig) => Promise<void>;
    /** Document → screen: x * scale + tx, y * scale + ty (dp). */
    setTransform: (tx: number, ty: number, scale: number) => Promise<void>;
    /** The canvas draws these strokes now; the native layer stops showing them. */
    release: (ids: number[]) => Promise<void>;
    /** The canvas shows the selection of lasso `id`: the native layer stops showing the loop. */
    clearLasso?: (id: number) => Promise<void>;
};

export type InkLiveProps = ViewProps & {
    onInkBegin?: (event: NativeSyntheticEvent<{ stylus: boolean }>) => void;
    onInkStroke?: (event: NativeSyntheticEvent<InkStrokeEvent>) => void;
    onLasso?: (event: NativeSyntheticEvent<InkLassoEvent>) => void;
};

/**
 * Draws the stroke under the pen natively, in a low-latency layer over the
 * canvas (InkLiveView.kt). Only rendered where NATIVE_INK is true.
 */
export const InkLiveView = (NATIVE_INK ? requireNativeView('InkInput', 'InkLive') : View) as unknown as
    React.ComponentType<InkLiveProps & React.RefAttributes<InkLiveHandle>>;

/**
 * Strokes the native layer drew that the canvas has not taken over yet (lifted
 * ones on their way, the one under the pen), read synchronously. Empty off Android.
 */
export const takeUnfinishedInk = (): InkStrokeEvent[] => {
    if (!NATIVE_INK) return [];
    try {
        return (requireNativeModule('InkInput') as { takeUnfinishedStrokes: () => InkStrokeEvent[] }).takeUnfinishedStrokes() ?? [];
    } catch {
        return [];
    }
};

type InkRecognizerModule = {
    inkModelStatus: (tag: string) => Promise<'unsupported' | 'missing' | 'ready'>;
    downloadInkModel: (tag: string) => Promise<boolean>;
    recognizeInk: (tag: string, lines: { strokes: number[][]; width: number; height: number }[]) => Promise<string[]>;
    /** Those of `tags` that can be read here. Only where the languages come with the system (iOS). */
    inkLanguages?: (tags: string[]) => Promise<string[]>;
};

/**
 * Handwriting recognition on the device: ML Kit on Android (InkRecognizer.kt),
 * Apple's Vision on iOS (ios/VaultoNote/InkRecognizerModule.swift). Null in an
 * old native build without it.
 */
export const inkRecognizer: InkRecognizerModule | null = (() => {
    if (Platform.OS === 'ios') return (NativeModules.InkRecognizer as InkRecognizerModule | undefined) ?? null;
    if (Platform.OS !== 'android') return null;
    try {
        const native = requireNativeModule('InkInput') as Partial<InkRecognizerModule>;
        return typeof native.recognizeInk === 'function' ? (native as InkRecognizerModule) : null;
    } catch {
        return null;
    }
})();

type PdfPagesModule = {
    renderPdfPages: (source: string, width: number, maxPages: number, quality: number) => Promise<{
        pages: { uri: string; width: number; height: number }[];
        total: number;
    }>;
};

/** Renders PDF pages to JPEG files (Android PdfRenderer), or null where unavailable. */
export const pdfPages: PdfPagesModule | null = (() => {
    if (Platform.OS !== 'android') return null;
    try {
        const native = requireNativeModule('InkInput') as Partial<PdfPagesModule>;
        return typeof native.renderPdfPages === 'function' ? (native as PdfPagesModule) : null;
    } catch {
        return null;
    }
})();
