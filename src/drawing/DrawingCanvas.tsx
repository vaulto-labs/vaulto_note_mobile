import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AppState, LayoutChangeEvent, NativeSyntheticEvent, PixelRatio, Platform, StyleSheet, Text, View } from 'react-native';
import {
    AlphaType,
    BlendColor,
    ImageFormat,
    BlendMode,
    Canvas,
    Circle,
    ClipOp,
    ColorMatrix,
    DashPathEffect,
    Fill,
    FillType,
    FilterMode,
    ColorType,
    Group,
    Image,
    ImageShader,
    MipmapMode,
    Paint,
    PaintStyle,
    Path,
    Picture,
    Skia,
    SkCanvas,
    SkImage,
    SkPaint,
    SkPath,
    SkPathBuilder,
    SkPicture,
    SkPictureRecorder,
    SkSurface,
    Paragraph,
    Rect,
    StrokeCap,
    StrokeJoin,
    TileMode,
} from '@shopify/react-native-skia';
import { Gesture, GestureDetector, PointerType } from 'react-native-gesture-handler';
import {
    cancelAnimation,
    runOnJS,
    runOnUI,
    useAnimatedReaction,
    useDerivedValue,
    useFrameCallback,
    SharedValue,
    useSharedValue,
    withDecay,
} from 'react-native-reanimated';
import { Synchronizable, createSynchronizable, runOnUISync } from 'react-native-worklets';
import * as Haptics from 'expo-haptics';
import { createNativeLayerSync, NativeLayerSync } from './nativeLayerSync';
import { penErases, touchAction } from './penTool';
import { ToolPick, ToolTouch, addPick, eraserPath, loopFrom, pickMissedBy, samplesFrom } from './toolPick';
import { ERASER_PRESSURE, InkLassoEvent, InkLiveHandle, InkLiveView, InkStrokeEvent, NATIVE_INK, takeUnfinishedInk } from '../../modules/ink-input';
import {
    INK_TOOLS,
    InkStroke,
    InkText,
    InkTool,
    InkTrace,
    SMART_INVERT_MATRIX,
    createTrace,
    inkBlend,
    inkOpacity,
    invertsInDark,
    boundsOf,
    isShifted,
    liveTailStart,
    nextFrozenPiece,
    recognizeShape,
    shapeIsClosed,
    shapeWidth,
    strokeBounds,
    strokeOutlineFor,
    takeShift,
    traceAppend,
    traceOutline,
    traceTail,
} from './ink';
import type { InkImage } from './ink';
import {
    HANDLE_HIT, ROTATE_STEM, SELECTION_BOX_PAD, SELECTION_HANDLE_PAD, remapNativePoints, selectionActionAt, selectionHandles,
    IDENTITY_TRANSFORM, Selection, SelectionTransform, TextBox, openingCanvasView, selectionDragAt,
} from './drawingModel';
import { INK_CHUNK_SIZE, InkChunk, StrokeCommit, readyStrokeCommits, updateInkChunks } from './inkChunks';
import { PaintedScene, SceneChange, SceneView, listChange, openingGroups, planScene, snapPan, zoomRepaintDue } from './sceneCache';
import { drawingBounds } from './drawingFormat';
import { GRAIN_PER_UNIT, GRAIN_SIZE, GRAIN_UNITS } from './grain';
import { GRAIN_TILE_BASE64 } from './grainTile';
import {
    PAGE_GAP,
    PAPER_MARGIN_COLOR,
    PAPER_MARGIN_X,
    PaperStyle,
    pageCountFor,
    pageHeight,
    pagePitch,
    paperDotRadius,
    paperLineColor,
    paperStep,
} from './paper';
import { LABEL_LAYOUT_WIDTH, paragraphFor } from './textLayout';

/** 'listen': a tap on ink written during a recording plays that moment. */
export type CanvasMode = 'ink' | 'erase' | 'text' | 'select' | 'listen';

type ToolConfig = {
    mode: CanvasMode;
    tool: InkTool;
    color: string;
    size: number;
    stylusOnly: boolean;
    eraserRadius: number;
    snapShapes: boolean;
    /** A backdrop over the canvas takes touches (it closes a popover): nothing draws. */
    blocked: boolean;
    /** Grows with every change; tells a touch that did not know of a newer pick (see toolPick.ts). */
    rev: number;
};
/**
 * What a tap on a tool, colour, size or eraser setting changes. `inkBlocked`: the
 * prop as it will be once the tap is rendered.
 */
export type ToolChange = Partial<Omit<ToolConfig, 'rev'>> & { inkBlocked?: boolean };

/** Where a tap in text mode landed, in document and screen coordinates. */
export type TextTap = {
    x: number;
    y: number;
    /** Label under the finger, or -1 for empty paper. */
    index: number;
    screenX: number;
    screenY: number;
    /** Document → screen scale at the moment of the tap. */
    scale: number;
};

/** Where the view is scrolled and zoomed to (screen pixels; zoom relative to the fitted width). */
export type CanvasView = { zoom: number; tx: number; ty: number };

export type DrawingCanvasHandle = {
    /** Samples on the UI or native layer not yet in the editor at save time. */
    getUncommittedInk: () => InkStroke[];
    /** Scrolls the page by `dy` screen pixels (negative = content up); returns the distance applied. */
    panBy: (dy: number) => number;
    /** The scroll and zoom now, to come back to them in a new canvas (see initialView). */
    getView: () => CanvasView;
    restoreView: (view: CanvasView) => void;
    /** What is on screen now, in document coordinates. */
    getVisibleArea: () => { x: number; y: number; width: number; height: number };
    /** A confirmed canvas-to-pages fit moves the content to the first sheet. */
    showFirstPage: () => void;
    /**
     * Takes a newly picked tool at once, from the button's handler, so a touch
     * that follows quickly uses it even while the editor is still re-rendering.
     * `at`: when the finger lifted from the button (see pressTime). The handler
     * itself runs late on a busy JS thread; a stroke begun after `at` with the
     * old tool is still given this one.
     */
    applyTool: (next: ToolChange, at?: number) => void;
};

/** How a touch that drew no ink ended, for settleTouch; 'nothing' did nothing by itself. */
type TouchEnd =
    | { type: 'erase' }
    | { type: 'text'; tap: TextTap }
    | { type: 'textMove'; index: number; dx: number; dy: number }
    | { type: 'listen'; x: number; y: number; radius: number }
    | { type: 'select'; loop: number[] }
    | { type: 'move'; transform: SelectionTransform }
    | { type: 'nothing' };

type Props = {
    /** Extra room to scroll past the content, e.g. the keyboard over a label being typed. */
    bottomInset: number;
    strokes: InkStroke[];
    texts: InkText[];
    /** Photos and PDF pages, under the ink. */
    images?: InkImage[];
    textBoxes: TextBox[];
    paper: PaperStyle;
    /** Width of the drawing's coordinate space; 0 for a new drawing (see onMeasure). */
    docWidth: number;
    /** Scroll and zoom to open at, read once on mount (the canvas of a drawing reopened after a theme switch). */
    initialView?: CanvasView | null;
    onMeasure: (canvasWidth: number) => void;
    mode: CanvasMode;
    tool: InkTool;
    color: string;
    size: number;
    /** Once a pen has touched the canvas, fingers scroll instead of drawing. */
    stylusOnly: boolean;
    /** Eraser radius in screen pixels. */
    eraserRadius: number;
    /** A stroke held still at its end becomes the clean shape it resembles. */
    snapShapes: boolean;
    /** Label being edited in the text field overlay; the canvas does not draw it. */
    editingText: number | null;
    /** Something is open over the canvas (a popover): touches go the usual way, not to the native ink layer. */
    inkBlocked?: boolean;
    /** A popover is open over the canvas: a touch on the canvas only closes it (onBlockedTouch), it draws nothing. */
    touchesBlocked?: boolean;
    onBlockedTouch?: () => void;
    dark: boolean;
    themePaperColor: string;
    themeLineColor: string;
    deskColor: string;
    /** Last stroke included in this snapshot, even if since undone or erased. */
    strokeRevision: number;
    onCommit: (stroke: InkStroke) => number;
    /** Eraser at (x, y), then along `path` [x, y, ...] (document coordinates). */
    onErase: (x: number, y: number, radius: number, path?: number[]) => void;
    /** Strokes and labels picked with the lasso: drawn on top, movable as one. */
    selection: Selection;
    /** A lasso loop was drawn: [x, y, ...] in document coordinates. */
    onLasso: (polygon: number[]) => Selection;
    /** The selection was dragged, scaled with the corner handle or turned with the top one. */
    onSelectionTransform: (transform: SelectionTransform) => void;
    /** Strokes shown faded (written later than the recording now playing). */
    fadedStrokes?: number[];
    /** Listen mode: a tap at (x, y) in document units; `radius` is a finger's reach there. */
    onListenTap?: (x: number, y: number, radius: number) => void;
    onEraseEnd: () => void;
    onTextTap: (tap: TextTap) => void;
    onTextMove: (index: number, dx: number, dy: number) => void;
    onStylus: () => void;
    onUndo: () => void;
    onRedo: () => void;
};

/** Zoom range relative to the fitted width: pages zoom out to an overview, a canvas much further. */
const PAGES_ZOOM = [0.5, 5];
const CANVAS_ZOOM = [0.15, 8];
/** Desk visible above the first page and below the last, in screen pixels. */
const PAGE_MARGIN = 12;
/** How far a canvas extends; far beyond anything drawn by hand. */
const CANVAS_EXTENT = 1e6;
/** Screen distance the eraser moves between two erase passes: well under its smallest radius. */
const ERASE_STEP = 3;
/** Shortest time between two erase passes; the path between them is filled in. */
const ERASE_INTERVAL_MS = 24;
/** Shortest interval over which finger speed (and so ink width) is measured. */
const SPEED_WINDOW_MS = 8;
/** How long the pen rests at the end of a stroke before it becomes a shape. */
const SHAPE_HOLD_MS = 700;
/** Screen distance the pen may wander while resting. */
const SHAPE_STILL_PX = 6;
/** Screen distance a text-mode touch must travel before it drags the label. */
const DRAG_SLOP = 6;
/** Listen mode: how far from a tap (screen points) a stroke still counts as tapped. */
const LISTEN_REACH = 18;
/** Opacity of ink not yet written at the moment being played. */
const FADED_INK_OPACITY = 0.18;
/** Selection handle radius in screen points. */
const HANDLE_RADIUS = 9;

/**
 * Desk, paper and finished ink are drawn into an offscreen image (see
 * sceneImage). Without it (false) every frame replays all the ink on screen,
 * also while the pen moves.
 */
const SCENE_CACHE = Platform.OS === 'android' || Platform.OS === 'ios';
/** The iOS canvas is a Display P3 one: ink has to blend in the same colours offscreen. */
const SCENE_SURFACE = Platform.OS === 'ios' ? { colorSpace: 'display-p3' as const } : undefined;
/** Changes to the scene remembered for the UI thread; one it missed redraws everything. */
const SCENE_CHANGES_KEPT = 16;

/** Strokes added on top of the scene; `invert` as the scene's. */
type AddedInk = { picture: SkPicture; invert: boolean };
/** What the scene cache draws, and its recent changes. */
type SceneSource = {
    version: number;
    changes: SceneChange<AddedInk>[];
    sheet: SkPicture;
    pattern: SkPicture | null;
    ink: SkPicture;
    /** Pictures under the ink, never inverted. */
    images: SkPicture | null;
    /** Highlighters drawn over the inverted ink in dark mode, not inverted (see invertsInDark). */
    marks: SkPicture | null;
    clip: SkPath | null;
    invert: boolean;
    desk: string;
    /** Changes when the canvas surface was rebuilt (back from the background): the offscreen one is made anew too. */
    generation: number;
};
/** The offscreen scene on the UI thread, mutated in place there. */
type SceneCache = {
    surface: SkSurface | null;
    /** A second one of the same size, to shift the picture into (it cannot be drawn into itself). */
    spare: SkSurface | null;
    image: SkImage | null;
    /** How `image` was drawn; null when it has to be drawn anew. */
    painted: PaintedScene | null;
    /** The screen shows `image` stretched (see planScene). */
    stretched: boolean;
};

/** The finished ink, inverted as a whole on dark paper. */
const drawSceneInk = (canvas: SkCanvas, ink: SkPicture, invert: boolean): void => {
    'worklet';
    if (!invert) {
        canvas.drawPicture(ink);
        return;
    }
    const paint = Skia.Paint();
    paint.setColorFilter(Skia.ColorFilter.MakeMatrix(SMART_INVERT_MATRIX));
    canvas.saveLayer(paint);
    canvas.drawPicture(ink);
    canvas.restore();
};

/** The scene at a pan and zoom; `ink` false for the paper alone. */
const drawScene = (canvas: SkCanvas, scene: SceneSource, at: SceneView, pixelRatio: number, ink: boolean): void => {
    'worklet';
    canvas.save();
    canvas.clear(Skia.Color(scene.desk));
    canvas.scale(pixelRatio, pixelRatio);
    canvas.translate(at.tx, at.ty);
    canvas.scale(at.s, at.s);
    canvas.drawPicture(scene.sheet);
    if (scene.pattern && at.fade > 0) {
        const paint = Skia.Paint();
        paint.setAlphaf(at.fade);
        canvas.saveLayer(paint);
        canvas.drawPicture(scene.pattern);
        canvas.restore();
    }
    if (ink) {
        if (scene.clip) {
            canvas.clipPath(scene.clip, ClipOp.Intersect, true);
        }
        if (scene.images) {
            // Under the ink and outside the dark-mode inversion: a photo keeps its colours.
            canvas.drawPicture(scene.images);
        }
        drawSceneInk(canvas, scene.ink, scene.invert);
        if (scene.marks) {
            canvas.drawPicture(scene.marks);
        }
    }
    canvas.restore();
};

/** Ms of system uptime on the UI thread: the clock of native touch events, taps on buttons included. */
const uptimeNow = (): number => {
    'worklet';
    return (globalThis as unknown as { _getAnimationTimestamp: () => number })._getAnimationTimestamp();
};

/** Pressure of a stroke without any: a finger's first sample, a lasso loop kept as ink. */
const PLAIN_PRESSURE = 0.55;

/** Ids of strokes drawn by the native ink layer start here, apart from the canvas's own. */
const NATIVE_ID_BASE = 1 << 24;

/** Adds an outline polygon as one closed contour of quadratic segments through the midpoints of its points. */
const addOutline = (path: SkPathBuilder, outline: number[]): void => {
    'worklet';
    const n = outline.length / 2;
    if (n < 3) {
        return;
    }
    const mx = (i: number) => (outline[(i % n) * 2] + outline[((i + 1) % n) * 2]) / 2;
    const my = (i: number) => (outline[(i % n) * 2 + 1] + outline[((i + 1) % n) * 2 + 1]) / 2;
    path.moveTo(mx(0), my(0));
    for (let i = 1; i <= n; i++) {
        path.quadTo(outline[(i % n) * 2], outline[(i % n) * 2 + 1], mx(i), my(i));
    }
    path.close();
};

const outlineToSkPath = (outline: number[]): SkPath => {
    'worklet';
    if (outline.length < 6) {
        return Skia.Path.Make();
    }
    const path = Skia.PathBuilder.Make();
    addOutline(path, outline);
    return path.build();
};

/**
 * The stroke being drawn, built up as it grows (see InkTrace): the finished
 * part of the line is frozen into `frozen` piece by piece, and each frame only
 * rebuilds the last few dozen points on top of it, however long the stroke.
 */
type LiveInk = { id: number; trace: InkTrace; frozen: SkPath | null; frozenTo: number };

const pictureBounds = Skia.XYWHRect(-CANVAS_EXTENT, -CANVAS_EXTENT, CANVAS_EXTENT * 2, CANVAS_EXTENT * 2);

/** One cell of the paper pattern, repeated by a shader: any number of pages costs the same. */
const buildPatternTile = (paper: PaperStyle, lineColor: string, lineWidth: number): SkPicture | null => {
    const step = paperStep(paper.pattern);
    if (!step) {
        return null;
    }
    const recorder = Skia.PictureRecorder();
    const canvas = recorder.beginRecording(Skia.XYWHRect(0, 0, step, step));
    const paint = Skia.Paint();
    paint.setAntiAlias(true);
    paint.setColor(Skia.Color(lineColor));
    const half = step / 2;
    if (paper.pattern === 'dots') {
        canvas.drawCircle(half, half, paperDotRadius, paint);
    } else {
        paint.setStrokeWidth(lineWidth);
        canvas.drawLine(0, half, step, half, paint);
        if (paper.pattern === 'grid' || paper.pattern === 'smallGrid') {
            canvas.drawLine(half, 0, half, step, paint);
        }
    }
    return recorder.finishRecordingAsPicture();
};

const patternPaint = (tile: SkPicture, step: number, originY: number): SkPaint => {
    const paint = Skia.Paint();
    const matrix = Skia.Matrix();
    matrix.translate(0, originY);
    paint.setShader(tile.makeShader(TileMode.Repeat, TileMode.Repeat, FilterMode.Linear, matrix, Skia.XYWHRect(0, 0, step, step)));
    return paint;
};

type Sheet = { x: number; y: number; width: number; height: number };

/**
 * The paper as two pictures: the sheets (colour, page edges) and the pattern on
 * them, which fades out when zoomed so far out that it would only shimmer.
 */
const buildPaper = (
    paper: PaperStyle,
    sheets: Sheet[],
    sheetColor: string,
    lineColor: string,
    lineWidth: number,
): { sheet: SkPicture; pattern: SkPicture | null } => {
    const sheetRecorder = Skia.PictureRecorder();
    const sheetCanvas = sheetRecorder.beginRecording(pictureBounds);
    const fill = Skia.Paint();
    fill.setColor(Skia.Color(sheetColor));
    const edge = Skia.Paint();
    edge.setAntiAlias(true);
    edge.setColor(Skia.Color('rgba(0,0,0,0.10)'));
    edge.setStyle(PaintStyle.Stroke);
    edge.setStrokeWidth(lineWidth);
    sheets.forEach((rect) => {
        sheetCanvas.drawRect(Skia.XYWHRect(rect.x, rect.y, rect.width, rect.height), fill);
        if (sheets.length > 1 || rect.width < CANVAS_EXTENT) {
            sheetCanvas.drawRect(Skia.XYWHRect(rect.x, rect.y, rect.width, rect.height), edge);
        }
    });
    const sheet = sheetRecorder.finishRecordingAsPicture();

    const tile = buildPatternTile(paper, lineColor, lineWidth);
    if (!tile) {
        return { sheet, pattern: null };
    }
    const step = paperStep(paper.pattern);
    const patternRecorder = Skia.PictureRecorder();
    const patternCanvas = patternRecorder.beginRecording(pictureBounds);
    const margin = Skia.Paint();
    margin.setColor(Skia.Color(PAPER_MARGIN_COLOR));
    sheets.forEach((rect) => {
        // Each page starts its pattern at its own top edge, as printed paper does.
        patternCanvas.drawRect(Skia.XYWHRect(rect.x, rect.y, rect.width, rect.height), patternPaint(tile, step, rect.y));
        if (paper.pattern === 'margin') {
            patternCanvas.drawRect(Skia.XYWHRect(PAPER_MARGIN_X - lineWidth / 2, rect.y, lineWidth, rect.height), margin);
        }
    });
    return { sheet, pattern: patternRecorder.finishRecordingAsPicture() };
};

/** Light-theme paper used for exported pictures (a printed page is light). */
const EXPORT_PAPER = '#FFFFFF';
const EXPORT_LINE = '#D5D9DE';
/** Exported pixels per document unit, and the largest edge a picture may have. */
const EXPORT_SCALE = 2;
const EXPORT_MAX_EDGE = 4096;

export type ExportedPage = { base64: string; width: number; height: number; docWidth: number; docHeight: number };

/**
 * The drawing as pictures for sharing, as it looks in light mode: one per page,
 * or one around everything drawn on a canvas. `format` is the encoding.
 * Runs on the JS thread on a CPU surface (no GPU context needed).
 */
export const renderDrawingForExport = (
    content: { strokes: InkStroke[]; texts: InkText[]; paper: PaperStyle; images?: InkImage[] },
    docWidth: number,
    format: 'png' | 'jpeg',
    /** Only this part of the drawing, `pixelWidth` pixels wide (the drawing assistant's picture). */
    region?: { x: number; y: number; width: number; height: number; pixelWidth: number },
): ExportedPage[] => {
    const { strokes, texts, paper } = content;
    const images = content.images || [];
    const bounds = drawingBounds(strokes, texts, images);
    const imagesPicture = buildImagesPicture(images);
    let rects: Sheet[];
    if (region) {
        rects = [{ x: region.x, y: region.y, width: region.width, height: region.height }];
    } else if (paper.layout !== 'canvas') {
        // Without the blank page the editor keeps after the content to go on writing.
        const count = bounds ? pageCountFor(docWidth, bounds.maxY) - 1 : 1;
        rects = Array.from({ length: Math.max(1, count) }, (_, index) => ({
            x: 0, y: index * pagePitch(docWidth), width: docWidth, height: pageHeight(docWidth),
        }));
    } else {
        const pad = 24;
        rects = [bounds
            ? { x: bounds.minX - pad, y: bounds.minY - pad, width: bounds.maxX - bounds.minX + pad * 2, height: bounds.maxY - bounds.minY + pad * 2 }
            : { x: 0, y: 0, width: docWidth, height: pageHeight(docWidth) }];
    }
    const sheetColor = paper.color || EXPORT_PAPER;
    const pictures = buildPaper(paper, rects, sheetColor, paperLineColor(paper.color, EXPORT_LINE), 1);
    const ink = buildInkPicture({ chunks: [], picture: null }, strokes).picture as SkPicture;
    return rects.map((rect) => {
        const k = region
            ? region.pixelWidth / rect.width
            : Math.min(EXPORT_SCALE, EXPORT_MAX_EDGE / Math.max(rect.width, rect.height));
        const width = Math.max(1, Math.round(rect.width * k));
        const height = Math.max(1, Math.round(rect.height * k));
        const surface = Skia.Surface.Make(width, height);
        if (!surface) {
            throw new Error('No surface for export');
        }
        const canvas = surface.getCanvas();
        canvas.clear(Skia.Color(sheetColor));
        canvas.scale(k, k);
        canvas.translate(-rect.x, -rect.y);
        canvas.clipRect(Skia.XYWHRect(rect.x, rect.y, rect.width, rect.height), ClipOp.Intersect, true);
        canvas.drawPicture(pictures.sheet);
        if (pictures.pattern) {
            canvas.drawPicture(pictures.pattern);
        }
        if (imagesPicture) {
            canvas.drawPicture(imagesPicture);
        }
        canvas.drawPicture(ink);
        texts.forEach((item) => {
            const paragraph = paragraphFor(item);
            paragraph.paint(canvas, item.x, item.y);
        });
        surface.flush();
        const image = surface.makeImageSnapshot();
        const base64 = format === 'png' ? image.encodeToBase64() : image.encodeToBase64(ImageFormat.JPEG, 88);
        return { base64, width, height, docWidth: rect.width, docHeight: rect.height };
    });
};

// Pictures are decoded once and kept while they are in use: a moved or scaled
// picture is a new object with the same data, and decoding a page is slow.
const decodedImages = new Map<string, SkImage | null>();
const DECODED_LIMIT = 48;
const decodeImage = (data: string): SkImage | null => {
    let image = decodedImages.get(data);
    if (image === undefined) {
        try {
            image = Skia.Image.MakeImageFromEncoded(Skia.Data.fromBase64(data));
        } catch {
            image = null;
        }
        if (decodedImages.size >= DECODED_LIMIT) {
            decodedImages.delete(decodedImages.keys().next().value as string);
        }
        decodedImages.set(data, image);
    }
    return image;
};

/** The pictures, each stretched into its box, as one picture (null when there are none). */
const buildImagesPicture = (images: InkImage[]): SkPicture | null => {
    if (!images.length) {
        return null;
    }
    const recorder = Skia.PictureRecorder();
    const canvas = recorder.beginRecording(pictureBounds);
    const paint = Skia.Paint();
    paint.setAntiAlias(true);
    images.forEach((item) => {
        const image = decodeImage(item.data);
        if (image) {
            canvas.drawImageRectOptions(
                image,
                Skia.XYWHRect(0, 0, image.width(), image.height()),
                Skia.XYWHRect(item.x, item.y, item.width, item.height),
                FilterMode.Linear,
                MipmapMode.Linear,
                paint,
            );
        }
    });
    return recorder.finishRecordingAsPicture();
};

// Graphite texture: the ink colour through the alpha of grain.ts's tile, in
// document space, so the grain stays put while you scroll or zoom. The native
// ink layer draws the same tile, so a pencil stroke keeps its grain when the pen
// lifts (fractal noise here and an approximation there made it jump).
const grainImage = (): SkImage | null => {
    'worklet';
    // Once per runtime (JS and UI): worklets cannot share the image. The bytes
    // are decoded natively; computing the tile in JS froze the UI thread.
    const store = globalThis as unknown as { __vaultoGrain?: SkImage | null };
    if (store.__vaultoGrain === undefined) {
        store.__vaultoGrain = Skia.Image.MakeImage(
            { width: GRAIN_SIZE, height: GRAIN_SIZE, colorType: ColorType.Alpha_8, alphaType: AlphaType.Premul },
            Skia.Data.fromBase64(GRAIN_TILE_BASE64),
            GRAIN_SIZE,
        );
    }
    return store.__vaultoGrain;
};

const GRAIN_RECT = { x: 0, y: 0, width: GRAIN_UNITS, height: GRAIN_UNITS };

const PencilGrain: React.FC<{ color: SharedValue<string> }> = ({ color }) => (
    <>
        <ImageShader image={grainImage()} tx="repeat" ty="repeat" fit="fill" rect={GRAIN_RECT} sampling={{ filter: FilterMode.Linear, mipmap: MipmapMode.Linear }} />
        <BlendColor color={color} mode="srcIn" />
    </>
);

const pathCache = new WeakMap<InkStroke, SkPath>();
/** A straightened shape: its line stroked at an even width with round joins, as a fill path. */
const shapeSkPath = (points: number[], width: number): SkPath => {
    'worklet';
    if (points.length < 6) {
        return Skia.Path.Make();
    }
    const line = Skia.PathBuilder.Make();
    line.moveTo(points[0], points[1]);
    for (let i = 3; i + 1 < points.length; i += 3) {
        line.lineTo(points[i], points[i + 1]);
    }
    if (shapeIsClosed(points)) {
        line.close();
    }
    return Skia.Path.Stroke(line.build(), { width, join: StrokeJoin.Round, cap: StrokeCap.Round }) || Skia.Path.Make();
};

/** Fill path of a finished stroke: pen ink, or a shape's even line. */
const inkSkPath = (stroke: InkStroke): SkPath => {
    'worklet';
    return stroke.shape ? shapeSkPath(stroke.points, shapeWidth(stroke)) : outlineToSkPath(strokeOutlineFor(stroke));
};

const pathFor = (stroke: InkStroke): SkPath => {
    let path = pathCache.get(stroke);
    if (!path) {
        // A stroke that was only moved: the path it had, moved.
        const shift = takeShift(stroke);
        const before = shift && pathCache.get(shift.from);
        path = shift && before
            ? Skia.PathBuilder.MakeFromPath(before).offset(shift.dx, shift.dy).build()
            : inkSkPath(stroke);
        pathCache.set(stroke, path);
    }
    return path;
};

/**
 * Paint of a finished stroke; built on either thread (see the pending strokes).
 * `darkSheet`: drawn in dark mode on the theme paper, outside the invert (only
 * highlighters are, see DARK_MARKER_OPACITY).
 */
const makeInkPaint = (stroke: InkStroke, darkSheet = false): SkPaint => {
    'worklet';
    const spec = INK_TOOLS[stroke.tool] || INK_TOOLS.fountain;
    const paint = Skia.Paint();
    paint.setAntiAlias(true);
    paint.setColor(Skia.Color(stroke.color));
    if (spec.grain) {
        // Same graphite as the live stroke (PencilGrain) and the native layer.
        const image = grainImage();
        if (image) {
            const scale = 1 / GRAIN_PER_UNIT;
            paint.setShader(image.makeShaderOptions(TileMode.Repeat, TileMode.Repeat, FilterMode.Linear, MipmapMode.Linear, Skia.Matrix().scale(scale, scale)));
            paint.setColorFilter(Skia.ColorFilter.MakeBlend(Skia.Color(stroke.color), BlendMode.SrcIn));
        }
    }
    paint.setAlphaf(inkOpacity(stroke.tool, darkSheet));
    const blend = inkBlend(stroke.tool, darkSheet);
    if (blend) {
        // A highlighter darkens what is under it, as on paper, instead of washing
        // the ink out: black text stays black under yellow. On dark paper it
        // lightens instead, and white ink stays white.
        paint.setBlendMode(blend === 'screen' ? BlendMode.Screen : BlendMode.Multiply);
    }
    return paint;
};

const paintCache = new Map<string, SkPaint>();
const paintFor = (stroke: InkStroke, darkSheet: boolean): SkPaint => {
    const key = `${stroke.tool}|${stroke.color}|${darkSheet ? 'd' : ''}`;
    let paint = paintCache.get(key);
    if (!paint) {
        paint = makeInkPaint(stroke, darkSheet);
        paintCache.set(key, paint);
    }
    return paint;
};

/** A finished stroke the UI thread draws until the committed picture has it. */
type PendingStroke = { id: number; stroke: InkStroke; touch?: ToolTouch };
type InkFrame = { ink: SkPicture | null; marks: SkPicture | null; pending: PendingStroke[] };

type InkCache = { chunks: InkChunk<InkStroke, SkPicture>[]; picture: SkPicture | null };

// One recorder for all ink pictures: each new one counts as a megabyte for the
// garbage collector, which then ran again and again while a page was written.
let inkRecorder: SkPictureRecorder | null = null;
const getInkRecorder = (): SkPictureRecorder => {
    inkRecorder = inkRecorder || Skia.PictureRecorder();
    return inkRecorder;
};

const buildInkChunk = (strokes: InkStroke[], darkSheet: boolean): SkPicture => {
    // Before recording: a path may have to be built.
    strokes.forEach(pathFor);
    const recorder = getInkRecorder();
    const box = strokeBounds(strokes);
    // Bounded pictures let Skia skip groups outside the erased region, before
    // replaying their paths (a clip on one giant picture still visits them all).
    const canvas = recorder.beginRecording(box
        ? Skia.XYWHRect(box.minX, box.minY, box.maxX - box.minX, box.maxY - box.minY)
        : pictureBounds);
    for (const stroke of strokes) {
        canvas.drawPath(pathFor(stroke), paintFor(stroke, darkSheet));
    }
    return recorder.finishRecordingAsPicture();
};

/**
 * Finished strokes as one picture: one node for Skia to draw instead of a node
 * per stroke for React to diff. Erasing only records the small groups it changed;
 * the rest retain their pictures, including when cuts shift the stroke indices.
 */
const buildInkPicture = (cache: InkCache, strokes: InkStroke[], darkSheet = false): InkCache => {
    // First the chunks: they record with the same recorder.
    const chunks = updateInkChunks(cache.chunks, strokes, (group) => buildInkChunk(group, darkSheet));
    const recorder = getInkRecorder();
    const canvas = recorder.beginRecording(pictureBounds);
    for (const chunk of chunks) {
        canvas.drawPicture(chunk.picture);
    }
    return { chunks, picture: recorder.finishRecordingAsPicture() };
};

/** More new strokes at once than this (a large drawing opened) are prepared piece by piece. */
const OPENING_STROKES = 256;
/** How long one piece may take (ms); touches and the header work in between. */
const OPENING_STEP_MS = 40;
type Opening = { seen: InkStroke[]; waiting: Set<InkStroke>; groups: InkStroke[][] };

/** Builds the paths of the next strokes of a large drawing; from then on they are drawn. */
const openMore = (opening: Opening): void => {
    const until = Date.now() + OPENING_STEP_MS;
    do {
        (opening.groups.shift() || []).forEach((stroke) => {
            pathFor(stroke);
            opening.waiting.delete(stroke);
        });
    } while (opening.groups.length && Date.now() < until);
};

const Label: React.FC<{ item: InkText }> = ({ item }) => (
    <Paragraph paragraph={paragraphFor(item)} x={item.x} y={item.y} width={LABEL_LAYOUT_WIDTH} />
);

export const DrawingCanvas = forwardRef<DrawingCanvasHandle, Props>(({
    bottomInset, strokes, texts, images: imagesProp, textBoxes, paper, docWidth: docWidthProp, initialView, onMeasure, mode: canvasMode, tool, color, size, stylusOnly, eraserRadius, snapShapes,
    editingText, inkBlocked = false, touchesBlocked = false, onBlockedTouch, dark, themePaperColor, themeLineColor, deskColor,
    strokeRevision, onCommit, onErase, onEraseEnd, onTextTap, onTextMove, onStylus, onUndo, onRedo,
    selection, onLasso, onSelectionTransform, fadedStrokes, onListenTap,
}, ref) => {
    const [view, setView] = useState({ width: 0, height: 0 });
    const viewSizeRef = useRef(view);
    viewSizeRef.current = view;
    // Android drops the GPU surface while the app is in the background and Skia
    // does not repaint an unchanged scene, so the sheet came back blank. A fresh
    // Canvas on return repaints it.
    const [surfaceKey, setSurfaceKey] = useState(0);
    useEffect(() => {
        const subscription = AppState.addEventListener('change', (next) => {
            if (next === 'active') {
                setSurfaceKey((key) => key + 1);
            }
        });
        return () => subscription.remove();
    }, []);
    const docWidth = docWidthProp || view.width || 1;
    useEffect(() => {
        if (!docWidthProp && view.width > 0) {
            onMeasure(view.width);
        }
    }, [docWidthProp, view.width, onMeasure]);
    // A drawing is shown at its own width, fitted to the screen when it is wider
    // (one started on a tablet, opened on a phone) and centred when narrower.
    const baseScale = view.width > 0 ? Math.min(1, view.width / docWidth) : 1;
    const isPages = paper.layout !== 'canvas';

    const images = useMemo(() => imagesProp || [], [imagesProp]);
    const bounds = useMemo(() => drawingBounds(strokes, texts, images), [strokes, texts, images]);
    const pageCount = isPages ? pageCountFor(docWidth, bounds ? bounds.maxY : null) : 0;
    const pitch = pagePitch(docWidth);
    const sheets = useMemo<Sheet[]>(() => {
        if (!isPages) {
            return [{ x: -CANVAS_EXTENT, y: -CANVAS_EXTENT, width: CANVAS_EXTENT * 2, height: CANVAS_EXTENT * 2 }];
        }
        return Array.from({ length: pageCount }, (_, index) => ({
            x: 0,
            y: index * pitch,
            width: docWidth,
            height: pageHeight(docWidth),
        }));
    }, [isPages, pageCount, pitch, docWidth]);

    const zoom = useSharedValue(initialView?.zoom ?? 1);
    const tx = useSharedValue(initialView?.tx ?? 0);
    const ty = useSharedValue(initialView?.ty ?? PAGE_MARGIN);
    const scaleSV = useSharedValue(baseScale);
    const docW = useSharedValue(docWidth);
    const viewW = useSharedValue(0);
    const viewH = useSharedValue(0);
    /** Height of all pages in document units; 0 for a canvas, which has no edges. */
    const pagesHeight = useSharedValue(0);
    const pitchSV = useSharedValue(pitch);
    const bottomInsetSV = useSharedValue(0);
    // The JS thread does not see a shared value it wrote in the same tick, so
    // panBy (JS) reads the inset from a ref; worklets read the shared value.
    const bottomInsetRef = useRef(bottomInset);
    bottomInsetRef.current = bottomInset;

    const live = useSharedValue<number[]>([]);
    const liveInk = useSharedValue<{ ink: LiveInk | null }>({ ink: null });
    const liveId = useSharedValue(0);
    // A lifted stroke moves from `live` to `pending` in the same UI frame and is
    // drawn from there until React has rendered it into the ink picture. With
    // the stroke only in `live`, the next stroke replaced it on screen before
    // the JS thread caught up, and fast handwriting flickered.
    const inkFrame = useSharedValue<InkFrame>({ ink: null, marks: null, pending: [] });
    const sceneSource = useSharedValue<SceneSource | null>(null);
    /** The scene version the cached image last drew: what frames on screen now show. */
    const sceneShown = useSharedValue(0);
    const sceneCache = useSharedValue<SceneCache>({ surface: null, spare: null, image: null, painted: null, stretched: false });
    /** Two fingers are zooming: a heavy page may be shown stretched (see planScene). */
    const zooming = useSharedValue(false);
    /** Bumped to draw a stretched page exactly while the fingers rest on it. */
    const sceneRefresh = useSharedValue(0);
    const pixelRatio = PixelRatio.get();
    /** Where and since when the pen has rested; whether the stroke became a shape. */
    const still = useSharedValue({ x: 0, y: 0, t: 0 });
    const snapped = useSharedValue(false);
    const lastSample = useSharedValue({ x: 0, y: 0, t: 0, p: 0.5 });
    const gestureMode = useSharedValue<'draw' | 'erase' | 'scroll' | 'text' | 'listen' | 'lasso' | 'move' | 'scale' | 'rotate' | 'blocked' | 'none'>('none');
    /** The lasso loop being drawn, in document coordinates. */
    const lasso = useSharedValue<number[]>([]);
    /** How many lasso coordinates were last drawn. */
    const lassoShown = useSharedValue(0);
    /** Box around the selection (document units), or null; and how far it is being dragged. */
    const selectionBox = useSharedValue<{ minX: number; minY: number; maxX: number; maxY: number } | null>(null);
    /**
     * The selection's live transform while it is dragged, scaled or turned, and
     * where the gesture started (document units; `startAngle` for turning).
     */
    const selectionDrag = useSharedValue({ ...IDENTITY_TRANSFORM, startX: 0, startY: 0, startAngle: 0 });
    /**
     * Where the pen has taken the selection. Pen samples write here only, and
     * the frame callback shows it (see eraserTarget): written straight to
     * selectionDrag, every sample redrew the whole canvas, hundreds of times a
     * second, and the selection fell seconds behind the pen.
     */
    const selectionDragTarget = useSharedValue({ ...IDENTITY_TRANSFORM, startX: 0, startY: 0, startAngle: 0 });
    const eraser = useSharedValue({ x: -100, y: -100, visible: false });
    // Input samples must not invalidate Skia: RNGH flushes its mappers after
    // every sample, which would synchronously present the whole canvas at pen
    // sampling frequency. Only the frame callback publishes the cursor.
    const eraserTarget = useSharedValue({ x: -100, y: -100 });
    /** Screen point of the last erase pass in the current drag. */
    const lastErase = useSharedValue({ x: 0, y: 0, t: 0 });
    /** When the live stroke was last redrawn, and how many samples it had then. */
    const liveShown = useSharedValue({ t: 0, length: 0 });
    /** How long the last rebuild of the live stroke took (ms): a long stroke is redrawn less often. */
    const hover = useSharedValue({ x: -100, y: -100, visible: false });
    const textBoxesSV = useSharedValue<number[]>([]);
    const textGesture = useSharedValue({ index: -1, startX: 0, startY: 0, screenX: 0, screenY: 0, moved: false });
    const dragOffset = useSharedValue({ dx: 0, dy: 0 });
    /** Where the pen has taken the dragged label; shown once per frame, as selectionDragTarget is. */
    const dragOffsetTarget = useSharedValue({ dx: 0, dy: 0 });
    /** A second finger joined (pinch/scroll) or the touch was cancelled: the one-finger action it interrupted is void. */
    const multiTouch = useSharedValue(false);
    const stylusSeen = useSharedValue(false);
    const [dragIndex, setDragIndex] = useState<number | null>(null);
    const [currentPage, setCurrentPage] = useState(0);

    // The tool for the next touch. A touch that lands right after a tool is
    // picked must already see it (a lasso started quickly was drawn as ink),
    // but a shared value written from JS reaches the UI thread only after the
    // JS task ends, i.e. after the re-render the same tap starts, and a
    // synchronous call to the UI thread would block JS behind a busy frame.
    // A synchronizable is written from JS at once, under a short lock, and
    // read by the gesture when a touch begins.
    const toolSyncRef = useRef<Synchronizable<ToolConfig> | null>(null);
    const toolNow = useRef<ToolConfig>({ mode: canvasMode, tool, color, size, stylusOnly, eraserRadius, snapShapes, blocked: touchesBlocked, rev: 0 });
    if (!toolSyncRef.current) {
        toolSyncRef.current = createSynchronizable<ToolConfig>(toolNow.current);
    }
    const toolSync = toolSyncRef.current;
    /** The same, for what is drawn (eraser ring, hover dot); may trail by a frame. */
    const toolSV = useSharedValue<ToolConfig>(toolNow.current);

    // Even so, the handler runs only when the JS thread is free, and a stroke may
    // begin before that. These are the taps with their real times: a touch that
    // began after one of them without knowing of it is given its tool when it
    // arrives (see toolPick.ts, commitLive and settleTouch).
    const picks = useRef<ToolPick<ToolConfig>[]>([]);
    const missedPick = (touch: ToolTouch | undefined) => pickMissedBy(picks.current, touch);
    /** The lasso loop the native layer still shows, waiting for its selection to be drawn here. */
    const nativeLassoId = useRef<number | null>(null);

    // On Android the stroke under the pen is drawn by a native layer over the
    // canvas (InkLiveView): touches meant for ink go there directly and never
    // reach the gesture handler or this canvas until the pen lifts. It is told
    // the tool, the paper and the view's pan and zoom.
    const nativeInk = useRef<InkLiveHandle>(null);
    // Diagnostics: finger touches in ink mode that the native layer let through to
    // the canvas in a row (normally only the first finger of a pinch). Reset by a stroke.
    const inkFallthroughs = useRef(0);
    const nativeExtras = useRef<{ blocked: boolean; invert: boolean; pages: number[] | null; keep: number[] | null }>({ blocked: false, invert: false, pages: null, keep: null });
    // The view's pan and zoom, for the native layer to map the pen into the drawing.
    const lastTransform = useRef<[number, number, number]>([0, PAGE_MARGIN, baseScale]);
    const sendNativeState = useCallback((): Promise<unknown> | null => {
        const handle = nativeInk.current;
        if (!handle) {
            return null;
        }
        const cfg = toolNow.current;
        const extras = nativeExtras.current;
        const spec = INK_TOOLS[cfg.tool] || INK_TOOLS.fountain;
        const [x, y, s] = lastTransform.current;
        return Promise.all([handle.setConfig({
            // The select tool's lasso loop is drawn there too, under the pen.
            enabled: (cfg.mode === 'ink' || cfg.mode === 'select') && !extras.blocked,
            rev: cfg.rev,
            lasso: cfg.mode === 'select',
            keep: extras.keep,
            fingers: !cfg.stylusOnly,
            tool: cfg.tool,
            color: cfg.color,
            size: cfg.size,
            thinning: spec.thinning,
            streamline: spec.streamline,
            taper: spec.taper,
            nib: spec.nib,
            // A highlighter keeps its colour in dark mode (see invertsInDark).
            opacity: inkOpacity(cfg.tool, extras.invert),
            grain: spec.grain,
            snapShapes: cfg.snapShapes,
            invert: extras.invert && invertsInDark(cfg.tool),
            blend: inkBlend(cfg.tool, extras.invert),
            hoverColor: extras.invert && invertsInDark(cfg.tool) ? '#FFFFFF' : cfg.color,
            pages: extras.pages,
        }), handle.setTransform(x, y, s)]);
    }, []);
    // Sent again until the layer takes it: right after mount the native view may
    // not exist yet, and a lost config left the layer disabled (see nativeLayerSync).
    const nativeSyncRef = useRef<NativeLayerSync | null>(null);
    if (!nativeSyncRef.current) {
        nativeSyncRef.current = createNativeLayerSync(sendNativeState, { log: (message) => console.warn(message) });
    }
    const nativeSync = nativeSyncRef.current;
    useEffect(() => () => nativeSync.cancel(), [nativeSync]);
    const pushNativeConfig = useCallback(() => {
        if (NATIVE_INK) {
            nativeSync.push();
        }
    }, [nativeSync]);
    const setTool = useCallback(({ inkBlocked: coveredNext, ...change }: ToolChange) => {
        if (coveredNext !== undefined) {
            nativeExtras.current.blocked = coveredNext;
        }
        const next = { ...toolNow.current, ...change, rev: toolNow.current.rev + 1 };
        toolNow.current = next;
        toolSync.setBlocking(next);
        toolSV.value = next;
        pushNativeConfig();
        if (next.mode !== 'select' && nativeLassoId.current !== null) {
            // The selection was dropped with the lasso, maybe before it was ever
            // rendered: nothing else would take the loop off the screen.
            nativeInk.current?.clearLasso?.(nativeLassoId.current).catch(() => undefined);
            nativeLassoId.current = null;
        }
    }, [toolSync, toolSV, pushNativeConfig]);
    useLayoutEffect(() => {
        setTool({ mode: canvasMode, tool, color, size, stylusOnly, eraserRadius, snapShapes, blocked: touchesBlocked });
    }, [canvasMode, tool, color, size, stylusOnly, eraserRadius, snapShapes, touchesBlocked, setTool]);
    /** The tool a touch started with: it keeps it to the end, whatever is picked meanwhile. */
    const strokeCfg = useSharedValue({ tool, color, size, eraserRadius, snapShapes, rev: 0, began: 0 });
    /**
     * Samples [x, y, pressure, ...] of a touch that draws no ink (eraser, lasso, text):
     * a pen picked before it began still gets its line. Read once, when it lifts.
     */
    const touchPoints = useSharedValue<number[]>([]);

    useEffect(() => {
        textBoxesSV.value = texts.flatMap((item, index) => {
            const box = textBoxes[index] || { width: 0, height: 0 };
            return [item.x, item.y, box.width, box.height];
        });
    }, [texts, textBoxes, textBoxesSV]);

    /** Where the view may scroll to: pages stop at the first and last sheet, a canvas never does. */
    const scrollLimits = (z: number, inset: number) => {
        'worklet';
        if (pagesHeight.value <= 0) {
            return { minX: -CANVAS_EXTENT, maxX: CANVAS_EXTENT, minY: -CANVAS_EXTENT, maxY: CANVAS_EXTENT };
        }
        const s = scaleSV.value * z;
        const pageWidth = docW.value * s;
        const centred = (viewW.value - pageWidth) / 2;
        const minX = pageWidth <= viewW.value ? centred : viewW.value - pageWidth;
        const maxX = pageWidth <= viewW.value ? centred : 0;
        const minY = Math.min(PAGE_MARGIN, viewH.value - inset - pagesHeight.value * s - PAGE_MARGIN);
        return { minX, maxX, minY, maxY: PAGE_MARGIN };
    };

    const zoomLimits = () => {
        'worklet';
        if (pagesHeight.value <= 0) return CANVAS_ZOOM;
        // A landscape tablet can need less than 50% to show a whole sheet.
        const sheet = (pitchSV.value - PAGE_GAP) * scaleSV.value;
        const fit = (viewH.value - 2 * PAGE_MARGIN) / Math.max(1, sheet);
        return [Math.max(CANVAS_ZOOM[0], Math.min(PAGES_ZOOM[0], fit)), PAGES_ZOOM[1]];
    };

    const clampPan = () => {
        'worklet';
        const limits = scrollLimits(zoom.value, bottomInsetSV.value);
        tx.value = Math.min(limits.maxX, Math.max(limits.minX, tx.value));
        ty.value = Math.min(limits.maxY, Math.max(limits.minY, ty.value));
    };

    const openedView = useRef(!!initialView);
    useEffect(() => {
        if (!openedView.current && view.width > 0 && view.height > 0) {
            openedView.current = true;
            const overview = !isPages && bounds && openingCanvasView(bounds, view, baseScale, PAGE_MARGIN, CANVAS_ZOOM[0]);
            if (overview) {
                zoom.value = overview.zoom;
                tx.value = overview.tx;
                ty.value = overview.ty;
            }
        }
        scaleSV.value = baseScale;
        viewW.value = view.width;
        viewH.value = view.height;
        docW.value = docWidth;
        pagesHeight.value = isPages ? pageCount * pitch - PAGE_GAP : 0;
        pitchSV.value = pitch;
        // On the UI thread, where the values written above are already visible.
        runOnUI(() => {
            'worklet';
            const [minZoom, maxZoom] = zoomLimits();
            zoom.value = Math.min(maxZoom, Math.max(minZoom, zoom.value));
            clampPan();
        })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [baseScale, view, docWidth, isPages, pageCount, pitch]);

    useEffect(() => {
        bottomInsetSV.value = bottomInset;
        runOnUI(clampPan)();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bottomInset]);

    useImperativeHandle(ref, () => ({
        getUncommittedInk: () => collectUnfinished(false).flatMap((entry) => inkOf(entry) ?? []),
        panBy: (dy: number) => {
            // Applied on the JS thread so the caller gets the clamped distance back
            // at once; the shared values carry it to the UI thread.
            const before = ty.value;
            const limits = scrollLimits(zoom.value, bottomInsetRef.current);
            const next = Math.min(limits.maxY, Math.max(limits.minY, before + dy));
            ty.value = next;
            return next - before;
        },
        applyTool: (next, at) => {
            setTool(next);
            const picked = toolNow.current;
            if (at === undefined) {
                return;
            }
            picks.current = addPick(picks.current, { rev: picked.rev, at, tool: picked });
            if (picked.mode === 'ink') {
                // The line already under the pen turns into the picked pen's at once.
                runOnUI((pen: ToolConfig, pickedAt: number) => {
                    'worklet';
                    const cfg = strokeCfg.value;
                    if (gestureMode.value !== 'draw' || snapped.value || cfg.rev >= pen.rev || pickedAt > cfg.began) {
                        return;
                    }
                    // Each pen shapes the line its own way: traced anew from its samples.
                    liveInk.value.ink = null;
                    strokeCfg.value = { ...cfg, tool: pen.tool, color: pen.color, size: pen.size, rev: pen.rev };
                })(picked, at);
            }
        },
        getView: () => ({ zoom: zoom.value, tx: tx.value, ty: ty.value }),
        restoreView: (saved) => {
            zoom.value = saved.zoom;
            tx.value = saved.tx;
            ty.value = saved.ty;
        },
        showFirstPage: () => {
            const { width, height } = viewSizeRef.current;
            if (!width || !height) return;
            const sheet = pageHeight(docW.value) * scaleSV.value;
            const fit = Math.max(CANVAS_ZOOM[0], Math.min(1, (height - 2 * PAGE_MARGIN) / Math.max(1, sheet)));
            zoom.value = fit;
            tx.value = (width - docW.value * scaleSV.value * fit) / 2;
            ty.value = PAGE_MARGIN;
        },
        getVisibleArea: () => {
            const s = scaleSV.value * zoom.value;
            const w = viewSizeRef.current.width;
            const h = viewSizeRef.current.height;
            return { x: -tx.value / s, y: -ty.value / s, width: w / s, height: h / s };
        },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }), []);

    // Page number for the indicator, reported to JS only when it changes.
    useAnimatedReaction(
        () => {
            if (pagesHeight.value <= 0) {
                return 0;
            }
            const s = scaleSV.value * zoom.value;
            const middle = (viewH.value / 2 - ty.value) / s;
            return Math.max(0, Math.floor(middle / pitchSV.value));
        },
        (page, previous) => {
            if (page !== previous) {
                runOnJS(setCurrentPage)(page);
            }
        }
    );

    // Audio recording adds metadata to a copy. Object identity cannot tell us
    // whether the picture includes a lifted stroke.
    const awaiting = useRef<StrokeCommit[]>([]);
    // Retain the numeric ids for this canvas's lifetime. A delayed frame can
    // still contain more than 64 accepted strokes when saving or unmounting.
    const committedIds = useRef(new Set<number>());
    const unmounted = useRef(false);
    const commitLive = (stroke: InkStroke, id: number, touch?: ToolTouch) => {
        // Anything still on its way when the canvas went was handed over then (see below).
        if (unmounted.current || committedIds.current.has(id)) {
            return;
        }
        committedIds.current.add(id);
        const ink = inkOf({ id, stroke, touch });
        if (ink) {
            awaiting.current.push({ id, revision: onCommit(ink) });
            return;
        }
        // Never ink: a lasso, the eraser or text had been picked before the pen came down.
        if (id >= NATIVE_ID_BASE) {
            nativeInk.current?.release([id - NATIVE_ID_BASE]).catch(() => undefined);
        } else {
            runOnUI((gone: number) => {
                'worklet';
                const frame = inkFrame.value;
                inkFrame.value = { ...frame, pending: frame.pending.filter((entry) => entry.id !== gone) };
            })(id);
        }
        routeTouch(missedPick(touch) as ToolConfig, stroke.points);
    };
    /** A drawn stroke with the tool it belongs to; null when that tool draws no ink. */
    const inkOf = ({ stroke, touch }: PendingStroke): InkStroke | null => {
        const picked = missedPick(touch);
        if (!picked) {
            return stroke;
        }
        return picked.mode === 'ink' && !picked.blocked ? { ...stroke, tool: picked.tool, color: picked.color, size: picked.size } : null;
    };
    /** Does with a finished touch, `points` [x, y, pressure, ...], what `picked` does with one. */
    const routeTouch = (picked: ToolConfig, points: number[]) => {
        // No points: the touch was cancelled, or a second finger joined.
        if (picked.blocked || points.length < 3) {
            return;
        }
        const scale = scaleSV.value * zoom.value;
        const [x, y] = points;
        const n = points.length;
        const moved = loopFrom(points).some((value, i) => Math.abs(value - (i % 2 ? y : x)) * scale >= DRAG_SLOP);
        if (picked.mode === 'ink') {
            onCommit({ tool: picked.tool, color: picked.color, size: picked.size, points });
        } else if (picked.mode === 'select') {
            onLasso(loopFrom(points));
        } else if (picked.mode === 'erase') {
            const path = eraserPath(points, Math.max(ERASE_STEP, picked.eraserRadius / 2) / scale);
            onErase(path[0], path[1], picked.eraserRadius / scale, path.slice(2));
            onEraseEnd();
        } else if (picked.mode === 'text') {
            const index = hitTextAt(x, y, 8 / scale);
            if (index >= 0 && moved) {
                onTextMove(index, points[n - 3] - x, points[n - 2] - y);
            } else {
                onTextTap({ x, y, index, screenX: x * scale + tx.value, screenY: y * scale + ty.value, scale });
            }
        } else if (!moved) {
            onListenTap?.(x, y, LISTEN_REACH / scale);
        }
    };
    const onCommitRef = useRef(onCommit);
    onCommitRef.current = onCommit;
    // Done can run before a lift reaches JS. Take a non-destructive snapshot
    // for saving. Only unmounting ends an in-progress gesture.
    const collectUnfinished = (unmounting: boolean): PendingStroke[] => {
        let unfinished: PendingStroke[] = [];
        try {
            unfinished = runOnUISync(() => {
                'worklet';
                const out: PendingStroke[] = inkFrame.value.pending.map((entry) => ({ id: entry.id, stroke: entry.stroke, touch: entry.touch }));
                const points = live.value;
                if (gestureMode.value === 'draw' && points.length >= 3 && !multiTouch.value) {
                    const cfg = strokeCfg.value;
                    out.push({
                        id: liveId.value,
                        touch: { rev: cfg.rev, began: cfg.began },
                        stroke: snapped.value
                            ? { tool: cfg.tool, color: cfg.color, size: cfg.size, points: points.slice(), cut: true, shape: true }
                            : { tool: cfg.tool, color: cfg.color, size: cfg.size, points: points.slice() },
                    });
                }
                if (unmounting) {
                    // A late finalize after cleanup should find no ink to commit.
                    gestureMode.value = 'none';
                    live.value = [];
                }
                return out;
            });
        } catch {
            // The UI runtime is already gone: nothing can be read from it.
        }
        // Strokes the native layer drew (Android) that have not reached here yet.
        takeUnfinishedInk().forEach((event) => {
            unfinished.push({ id: NATIVE_ID_BASE + event.id, stroke: nativeStroke(event), touch: nativeTouch(event) });
        });
        return unfinished.filter(({ id }) => !committedIds.current.has(id));
    };
    useLayoutEffect(() => {
        unmounted.current = false;
        return () => {
            unmounted.current = true;
            // A theme switch parks the editor after its child has unmounted.
            collectUnfinished(true).forEach((entry) => {
                committedIds.current.add(entry.id);
                const ink = inkOf(entry);
                if (ink) {
                    onCommitRef.current(ink);
                }
            });
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    // The dragged selection keeps its offset until the moved strokes are rendered.
    const movePending = useRef(false);
    const finishMove = useCallback((transform: SelectionTransform) => {
        movePending.current = true;
        onSelectionTransform(transform);
    }, [onSelectionTransform]);
    useEffect(() => {
        if (movePending.current) {
            movePending.current = false;
            runOnUI(() => {
                'worklet';
                selectionDragTarget.value = { ...IDENTITY_TRANSFORM, startX: 0, startY: 0, startAngle: 0 };
                selectionDrag.value = selectionDragTarget.value;
            })();
        }
    }, [strokes, texts, images, selectionDrag, selectionDragTarget]);

    const finishTextDrag = useCallback((index: number, dx: number, dy: number) => {
        onTextMove(index, dx, dy);
        requestAnimationFrame(() => {
            setDragIndex(null);
            dragOffsetTarget.value = { dx: 0, dy: 0 };
            dragOffset.value = { dx: 0, dy: 0 };
        });
    }, [onTextMove, dragOffset, dragOffsetTarget]);

    /** (A build of the app from before `began` was sent knows only its own tool.) */
    const nativeTouch = (e: { rev?: number; began?: number }): ToolTouch | undefined => (
        e.rev === undefined || e.began === undefined ? undefined : { rev: e.rev, began: e.began }
    );
    const nativeStroke = (e: InkStrokeEvent): InkStroke => {
        const points = remapNativePoints(e.points, 3, e.transform, lastTransform.current);
        return e.shape
            ? { tool: e.tool as InkTool, color: e.color, size: e.size, points, cut: true, shape: true }
            : { tool: e.tool as InkTool, color: e.color, size: e.size, points };
    };

    // The native layer drew a stroke: the canvas takes it over, and tells the
    // layer to stop showing it once it is rendered here (see above).
    const handleInkBegin = useCallback((event: NativeSyntheticEvent<{ stylus: boolean }>) => {
        inkFallthroughs.current = 0;
        if (event.nativeEvent.stylus && !stylusSeen.value) {
            stylusSeen.value = true;
            jsHandlersRef.current.onStylus();
        }
        // A touch stops a gliding page.
        runOnUI(() => {
            'worklet';
            cancelAnimation(tx);
            cancelAnimation(ty);
        })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const handleInkStroke = useCallback((event: NativeSyntheticEvent<InkStrokeEvent>) => {
        jsHandlersRef.current.commitLive(nativeStroke(event.nativeEvent), NATIVE_ID_BASE + event.nativeEvent.id, nativeTouch(event.nativeEvent));
    }, []);
    // The native layer closed a lasso loop: select what it encloses, then let the
    // layer stop showing the loop once the selection is drawn here.
    const handleNativeLasso = useCallback((event: NativeSyntheticEvent<InkLassoEvent>) => {
        const { id, points, transform } = event.nativeEvent;
        const loop = remapNativePoints(points, 2, transform, lastTransform.current);
        const late = missedPick(nativeTouch(event.nativeEvent));
        if (late && late.mode !== 'select') {
            // Not a loop: another tool had been picked before the pen came down.
            nativeInk.current?.clearLasso?.(id).catch(() => undefined);
            jsHandlersRef.current.routeTouch(late, samplesFrom(loop, PLAIN_PRESSURE));
            return;
        }
        nativeLassoId.current = id;
        const picked = jsHandlersRef.current.onLasso(loop);
        // An empty or degenerate loop can leave state unchanged. No layout
        // effect will run in that case, and there is no box to wait for.
        if (!picked.strokes.length && !picked.texts.length && !picked.images?.length) {
            nativeLassoId.current = null;
            nativeInk.current?.clearLasso?.(id).catch(() => undefined);
        }
    }, []);
    /** Native strokes the canvas has rendered, waiting for a frame to show them. */
    const nativeWaiting = useRef<{ ids: number[]; version: number }[]>([]);
    const sceneShownJs = useRef(0);
    const releaseNative = useCallback((shown: number) => {
        sceneShownJs.current = shown;
        const ready = nativeWaiting.current.filter((entry) => entry.version <= shown);
        if (!ready.length) {
            return;
        }
        nativeWaiting.current = nativeWaiting.current.filter((entry) => entry.version > shown);
        nativeInk.current?.release(ready.flatMap((entry) => entry.ids)).catch(() => undefined);
    }, []);
    useAnimatedReaction(
        () => sceneShown.value,
        (shown, previous) => {
            if (shown !== previous) {
                runOnJS(releaseNative)(shown);
            }
        }
    );

    const sendTransform = useCallback((x: number, y: number, s: number) => {
        lastTransform.current = [x, y, s];
        nativeInk.current?.setTransform(x, y, s).catch(() => undefined);
    }, []);
    useAnimatedReaction(
        () => (NATIVE_INK ? [snapPan(tx.value, pixelRatio), snapPan(ty.value, pixelRatio), scaleSV.value * zoom.value] : null),
        (next, previous) => {
            if (next && (!previous || next[0] !== previous[0] || next[1] !== previous[1] || next[2] !== previous[2])) {
                runOnJS(sendTransform)(next[0], next[1], next[2]);
            }
        }
    );
    const attachNativeInk = useCallback((handle: InkLiveHandle | null) => {
        nativeInk.current = handle;
        if (handle) {
            // Config and transform together, retried until the view is mounted.
            pushNativeConfig();
        }
    }, [pushNativeConfig]);

    // Runs each frame while a stroke is drawn: shows samples that arrived after
    // the last redraw (the pen slowed or stopped), and watches for the pen
    // coming to rest to straighten the stroke into a shape.
    const publishStroke = useCallback(() => {
        'worklet';
        if (gestureMode.value !== 'draw') {
            return;
        }
        if (live.value.length !== liveShown.value.length) {
            liveShown.value = { t: Date.now(), length: live.value.length };
            live.modify(undefined, true);
        }
        if (snapped.value || !strokeCfg.value.snapShapes || Date.now() - still.value.t < SHAPE_HOLD_MS) {
            return;
        }
        const shape = recognizeShape(live.value);
        if (shape) {
            snapped.value = true;
            live.value = shape;
            runOnJS(Haptics.impactAsync)(Haptics.ImpactFeedbackStyle.Light);
        } else {
            // Not a shape: try again only after the pen moves and rests anew.
            still.value = { ...still.value, t: Number.MAX_SAFE_INTEGER };
        }
    }, [gestureMode, live, liveShown, snapped, strokeCfg, still]);
    // Stay on the UI thread even while JS is committing the erased geometry.
    // While idle this reads only gestureMode and does not request any redraw.
    const publishEraserCursor = useCallback(() => {
        'worklet';
        if (gestureMode.value !== 'erase') {
            return;
        }
        const target = eraserTarget.value;
        const shown = eraser.value;
        if (target.x !== shown.x || target.y !== shown.y) {
            eraser.value = { ...target, visible: true };
        }
    }, [gestureMode, eraserTarget, eraser]);
    const publishInputFrame = useCallback(() => {
        'worklet';
        if (zooming.value) {
            const { painted, stretched } = sceneCache.value;
            if (stretched && painted && zoomRepaintDue(painted, Date.now())) {
                sceneRefresh.value += 1;
            }
        }
        if (gestureMode.value === 'draw') {
            publishStroke();
        } else if (gestureMode.value === 'erase') {
            publishEraserCursor();
        } else if (gestureMode.value === 'lasso' && lasso.value.length !== lassoShown.value) {
            lassoShown.value = lasso.value.length;
            lasso.modify(undefined, true);
        } else if (gestureMode.value === 'move' || gestureMode.value === 'scale' || gestureMode.value === 'rotate') {
            const target = selectionDragTarget.value;
            const shown = selectionDrag.value;
            if (target.dx !== shown.dx || target.dy !== shown.dy || target.scale !== shown.scale || target.angle !== shown.angle
                || target.px !== shown.px || target.py !== shown.py) {
                selectionDrag.value = target;
            }
        } else if (gestureMode.value === 'text') {
            const target = dragOffsetTarget.value;
            const shown = dragOffset.value;
            if (target.dx !== shown.dx || target.dy !== shown.dy) {
                dragOffset.value = target;
            }
        }
    }, [gestureMode, publishStroke, publishEraserCursor, lasso, lassoShown, selectionDrag, selectionDragTarget, dragOffset, dragOffsetTarget, zooming, sceneCache, sceneRefresh]);
    useFrameCallback(publishInputFrame);

    // Gestures are built once (below): rebuilding them on every render made
    // RNGH re-attach handlers after each committed stroke, and a stroke that
    // began during that re-attach was dropped. Worklets call back into JS
    // through one stable function that reads the latest handlers.
    const jsHandlers = {
        onStylus, onUndo, onRedo, commitLive, routeTouch, setDragIndex, onLasso,
        onBlockedTouch: (touch: ToolTouch) => {
            // (The tool just picked may have closed the popover the touch would close.)
            if (missedPick(touch)?.blocked !== false) {
                onBlockedTouch?.();
            }
        },
        onErase: (touch: ToolTouch & { radius: number }, x: number, y: number, radius: number, path?: number[]) => {
            const picked = missedPick(touch);
            if (!picked) {
                onErase(x, y, radius, path);
            } else if (picked.mode === 'erase') {
                onErase(x, y, radius * (picked.eraserRadius / touch.radius), path);
            }
        },
        // The end of a touch that drew no ink: what its gesture does, unless
        // another tool had been picked before it began.
        settleTouch: (touch: ToolTouch, points: number[], end: TouchEnd) => {
            const picked = missedPick(touch);
            if (end.type === 'erase') {
                onEraseEnd();
            }
            if (picked && picked.mode !== (end.type === 'textMove' ? 'text' : end.type)) {
                setDragIndex(null);
                runOnUI(() => {
                    'worklet';
                    selectionDragTarget.value = { ...IDENTITY_TRANSFORM, startX: 0, startY: 0, startAngle: 0 };
                    selectionDrag.value = selectionDragTarget.value;
                    dragOffsetTarget.value = { dx: 0, dy: 0 };
                    dragOffset.value = dragOffsetTarget.value;
                })();
                routeTouch(picked, points);
            } else if (end.type === 'text') {
                onTextTap(end.tap);
            } else if (end.type === 'textMove') {
                finishTextDrag(end.index, end.dx, end.dy);
            } else if (end.type === 'listen') {
                onListenTap?.(end.x, end.y, end.radius);
            } else if (end.type === 'select') {
                onLasso(end.loop);
            } else if (end.type === 'move') {
                finishMove(end.transform);
            }
        },
        onInkFallthrough: () => {
            inkFallthroughs.current += 1;
            if (inkFallthroughs.current === 3) {
                // Strokes are not being drawn: the native layer is missing, disabled or another view's.
                console.warn(`[ink-native] 3 finger touches in ink mode reached the canvas without native ink (handle: ${nativeInk.current ? 'yes' : 'no'})`);
            }
        },
    };
    const jsHandlersRef = useRef(jsHandlers);
    jsHandlersRef.current = jsHandlers;
    const callJs = useCallback(<K extends keyof typeof jsHandlers>(name: K, ...args: Parameters<typeof jsHandlers[K]>) => {
        (jsHandlersRef.current[name] as (...a: unknown[]) => void)(...args);
    }, []);

    const toDoc = (x: number, y: number) => {
        'worklet';
        const s = scaleSV.value * zoom.value;
        return { x: (x - snapPan(tx.value, pixelRatio)) / s, y: (y - snapPan(ty.value, pixelRatio)) / s };
    };

    const hitTextAt = (x: number, y: number, slop: number) => {
        'worklet';
        const boxes = textBoxesSV.value;
        for (let i = boxes.length / 4 - 1; i >= 0; i--) {
            const bx = boxes[i * 4];
            const by = boxes[i * 4 + 1];
            if (x >= bx - slop && x <= bx + boxes[i * 4 + 2] + slop && y >= by - slop && y <= by + boxes[i * 4 + 3] + slop) {
                return i;
            }
        }
        return -1;
    };

    const stopFling = () => {
        'worklet';
        cancelAnimation(tx);
        cancelAnimation(ty);
    };

    /** Lets the page glide on after a scroll, as scroll views do. */
    const fling = (velocityX: number, velocityY: number) => {
        'worklet';
        const limits = scrollLimits(zoom.value, bottomInsetSV.value);
        if (limits.maxX > limits.minX) {
            tx.value = withDecay({ velocity: velocityX, clamp: [limits.minX, limits.maxX], deceleration: 0.997 });
        }
        if (limits.maxY > limits.minY) {
            ty.value = withDecay({ velocity: velocityY, clamp: [limits.minY, limits.maxY], deceleration: 0.997 });
        }
    };

    const settle = (end: TouchEnd) => {
        'worklet';
        const { rev, began } = strokeCfg.value;
        const points = multiTouch.value ? [] : touchPoints.value;
        touchPoints.value = [];
        runOnJS(callJs)('settleTouch', { rev, began }, points, end);
    };

    const pinchStart = useSharedValue({ zoom: 1, tx: 0, ty: 0 });
    // Shared values and callJs are stable, so the gestures never need rebuilding.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const gesture = useMemo(() => {
        const draw = Gesture.Pan()
            .maxPointers(1)
            .minDistance(0)
            .averageTouches(false)
            .onBegin((e) => {
                // A touch stops a gliding page, wherever it lands.
                stopFling();
                const isStylus = e.pointerType === PointerType.STYLUS;
                if (isStylus && !stylusSeen.value) {
                    // Only the first contact matters to the editor; later ones would
                    // just add a JS call to the start of every stroke.
                    stylusSeen.value = true;
                    runOnJS(callJs)('onStylus');
                }
                const cfg = toolSync.getBlocking();
                // The pen's eraser end or side button (see InkInputView) erases with any tool.
                const penErasesNow = penErases(isStylus, e.stylusData?.pressure, ERASER_PRESSURE);
                // (No pick changes what the pen's own eraser does: it is newer than any.)
                const touch = { rev: penErasesNow ? Number.MAX_SAFE_INTEGER : cfg.rev, began: uptimeNow() };
                strokeCfg.value = { tool: cfg.tool, color: cfg.color, size: cfg.size, eraserRadius: cfg.eraserRadius, snapShapes: cfg.snapShapes, ...touch };
                const pressure = isStylus && e.stylusData && e.stylusData.pressure >= 0 ? e.stylusData.pressure : PLAIN_PRESSURE;
                const landed = toDoc(e.x, e.y);
                touchPoints.value = [landed.x, landed.y, pressure];
                if (cfg.blocked) {
                    gestureMode.value = 'blocked';
                    multiTouch.value = false;
                    runOnJS(callJs)('onBlockedTouch', touch);
                    return;
                }
                const action = touchAction({ mode: cfg.mode, stylusOnly: cfg.stylusOnly, isStylus, erasing: penErasesNow, nativeInk: NATIVE_INK });
                if (action === 'scroll') {
                    gestureMode.value = 'scroll';
                    return;
                }
                // On Android the native layer draws a finger's ink. A finger that
                // reaches this gesture in ink mode is the first of two that the
                // layer handed over for a scroll or zoom: it must not leave a dot.
                if (action === 'none') {
                    gestureMode.value = 'none';
                    runOnJS(callJs)('onInkFallthrough');
                    return;
                }
                hover.value = { x: -100, y: -100, visible: false };
                multiTouch.value = false;
                const pt = landed;
                const scale = scaleSV.value * zoom.value;
                if (action === 'text') {
                    gestureMode.value = 'text';
                    textGesture.value = {
                        index: hitTextAt(pt.x, pt.y, 8 / scale),
                        startX: pt.x,
                        startY: pt.y,
                        screenX: e.x,
                        screenY: e.y,
                        moved: false,
                    };
                    return;
                }
                if (action === 'listen') {
                    gestureMode.value = 'listen';
                    textGesture.value = { index: -1, startX: pt.x, startY: pt.y, screenX: e.x, screenY: e.y, moved: false };
                    return;
                }
                if (action === 'select') {
                    const box = selectionBox.value;
                    const action = box && selectionActionAt(box, scale, pt.x, pt.y);
                    const handles = box ? selectionHandles(box, scale) : null;
                    if (handles && action === 'scale') {
                        // Corner handle: scale about the opposite corner.
                        gestureMode.value = 'scale';
                        selectionDragTarget.value = {
                            ...IDENTITY_TRANSFORM, px: handles.left, py: handles.top,
                            startX: pt.x, startY: pt.y, startAngle: 0,
                        };
                    } else if (handles && action === 'rotate') {
                        // Top handle: turn about the centre.
                        gestureMode.value = 'rotate';
                        selectionDragTarget.value = {
                            ...IDENTITY_TRANSFORM, px: handles.centreX, py: handles.centreY,
                            startX: pt.x, startY: pt.y, startAngle: Math.atan2(pt.y - handles.centreY, pt.x - handles.centreX),
                        };
                    } else if (action === 'move') {
                        gestureMode.value = 'move';
                        selectionDragTarget.value = { ...IDENTITY_TRANSFORM, startX: pt.x, startY: pt.y, startAngle: 0 };
                    } else if (NATIVE_INK) {
                        // The native layer draws the loop (see handleNativeLasso). A
                        // touch that reaches here off the selection is the first of
                        // two fingers it handed over for a scroll or zoom.
                        gestureMode.value = 'none';
                    } else {
                        gestureMode.value = 'lasso';
                        lasso.value = [pt.x, pt.y];
                        lassoShown.value = 2;
                    }
                    return;
                }
                if (action === 'erase') {
                    gestureMode.value = 'erase';
                    eraserTarget.value = { x: e.x, y: e.y };
                    eraser.value = { x: e.x, y: e.y, visible: true };
                    lastErase.value = { x: e.x, y: e.y, t: Date.now() };
                    runOnJS(callJs)('onErase', { ...touch, radius: cfg.eraserRadius }, pt.x, pt.y, cfg.eraserRadius / scale);
                    return;
                }
                gestureMode.value = 'draw';
                lastSample.value = { x: e.x, y: e.y, t: Date.now(), p: pressure };
                liveId.value += 1;
                live.value = [pt.x, pt.y, pressure];
                liveShown.value = { t: Date.now(), length: 3 };
                snapped.value = false;
                still.value = { x: e.x, y: e.y, t: Date.now() };
            })
            .onChange((e) => {
                if (gestureMode.value === 'scroll') {
                    tx.value += e.changeX;
                    ty.value += e.changeY;
                    clampPan();
                }
            })
            .onUpdate((e) => {
                const current = gestureMode.value;
                if (current === 'scroll' || current === 'none') {
                    return;
                }
                const pt = toDoc(e.x, e.y);
                if (current !== 'draw') {
                    const pressure = e.pointerType === PointerType.STYLUS && e.stylusData && e.stylusData.pressure >= 0 ? e.stylusData.pressure : PLAIN_PRESSURE;
                    touchPoints.modify((points) => {
                        'worklet';
                        points.push(pt.x, pt.y, pressure);
                        return points;
                    }, false);
                }
                if (current === 'blocked') {
                    return;
                }
                if (current === 'text') {
                    const g = textGesture.value;
                    if (g.index < 0) {
                        return;
                    }
                    if (!g.moved && Math.hypot(e.x - g.screenX, e.y - g.screenY) < DRAG_SLOP) {
                        return;
                    }
                    if (!g.moved) {
                        textGesture.value = { ...g, moved: true };
                        runOnJS(callJs)('setDragIndex', g.index);
                    }
                    dragOffsetTarget.value = { dx: pt.x - g.startX, dy: pt.y - g.startY };
                    return;
                }
                if (current === 'listen') {
                    const g = textGesture.value;
                    if (!g.moved && Math.hypot(e.x - g.screenX, e.y - g.screenY) >= DRAG_SLOP) {
                        textGesture.value = { ...g, moved: true };
                    }
                    return;
                }
                if (current === 'lasso') {
                    const points = lasso.value;
                    const n = points.length;
                    if (Math.hypot(pt.x - points[n - 2], pt.y - points[n - 1]) * scaleSV.value * zoom.value >= 3) {
                        // Redrawn once per display frame (publishInputFrame), not
                        // per input event: a pen reports far more often than that.
                        lasso.modify((loop) => {
                            'worklet';
                            loop.push(pt.x, pt.y);
                            return loop;
                        }, false);
                    }
                    return;
                }
                if (current === 'move' || current === 'scale' || current === 'rotate') {
                    selectionDragTarget.value = selectionDragAt(current, selectionDragTarget.value, pt.x, pt.y);
                    return;
                }
                if (current === 'erase') {
                    eraserTarget.value = { x: e.x, y: e.y };
                    const at = lastErase.value;
                    // Erasing runs on the JS thread over all strokes, so it waits until
                    // the eraser has moved a little. A long jump between two samples is
                    // filled in, so the ink between them is erased too.
                    const distance = Math.hypot(e.x - at.x, e.y - at.y);
                    if (distance >= ERASE_STEP && Date.now() - at.t >= ERASE_INTERVAL_MS) {
                        const { eraserRadius: radius, rev, began } = strokeCfg.value;
                        const steps = Math.ceil(distance / Math.max(ERASE_STEP, radius / 2));
                        const path: number[] = [];
                        for (let i = 1; i < steps; i++) {
                            const between = toDoc(at.x + ((e.x - at.x) * i) / steps, at.y + ((e.y - at.y) * i) / steps);
                            path.push(between.x, between.y);
                        }
                        path.push(pt.x, pt.y);
                        lastErase.value = { x: e.x, y: e.y, t: Date.now() };
                        runOnJS(callJs)('onErase', { rev, began, radius }, path[0], path[1], radius / (scaleSV.value * zoom.value), path.slice(2));
                    }
                    return;
                }
                if (snapped.value) {
                    // The shape stays as it snapped until the pen lifts.
                    return;
                }
                const rest = still.value;
                if (Math.hypot(e.x - rest.x, e.y - rest.y) > SHAPE_STILL_PX) {
                    still.value = { x: e.x, y: e.y, t: Date.now() };
                }
                let pressure: number;
                if (e.pointerType === PointerType.STYLUS && e.stylusData && e.stylusData.pressure >= 0) {
                    pressure = e.stylusData.pressure;
                } else {
                    // A finger has no pressure: faster movement draws thinner, like ink.
                    // Samples come a few ms apart and the clock counts whole ms, so
                    // the speed is measured over at least SPEED_WINDOW_MS.
                    const now = Date.now();
                    const prev = lastSample.value;
                    const dt = now - prev.t;
                    if (dt >= SPEED_WINDOW_MS) {
                        const speed = Math.hypot(e.x - prev.x, e.y - prev.y) / dt;
                        const target = Math.min(0.9, Math.max(0.2, 0.85 - speed * 0.22));
                        pressure = prev.p + (target - prev.p) * 0.3;
                        lastSample.value = { x: e.x, y: e.y, t: now, p: pressure };
                    } else {
                        pressure = prev.p;
                    }
                }
                // Keep every sample without flushing Skia on the input event.
                // publishInputFrame publishes them once per display frame,
                // including while Android's native ink layer is starting up.
                live.modify((points) => {
                    'worklet';
                    points.push(pt.x, pt.y, pressure);
                    return points;
                }, false);
            })
            .onEnd((e, success) => {
                if (gestureMode.value === 'scroll') {
                    fling(e.velocityX, e.velocityY);
                }
                // An active stroke that ends without success was cancelled, not
                // lifted: a second finger landed, or a palm that touched first
                // gave way to the pen (InkInputView cancels it), or Android
                // rejected it as a palm. Its ink is void. (A tap that never
                // moved never activates and does not come here: dots stay.)
                if (gestureMode.value === 'draw' && !success) {
                    multiTouch.value = true;
                }
                if (!success) {
                    touchPoints.value = [];
                }
                const mode = gestureMode.value;
                if (mode === 'move' || mode === 'scale' || mode === 'rotate') {
                    if (!success) multiTouch.value = true;
                    if (!multiTouch.value) {
                        const end = toDoc(e.x, e.y);
                        selectionDragTarget.value = selectionDragAt(mode, selectionDragTarget.value, end.x, end.y);
                    }
                }
                if (gestureMode.value === 'lasso') {
                    if (!success) {
                        multiTouch.value = true;
                    } else {
                        const end = toDoc(e.x, e.y);
                        lasso.modify((points) => {
                            'worklet';
                            const n = points.length;
                            if (n >= 2 && (end.x !== points[n - 2] || end.y !== points[n - 1])) points.push(end.x, end.y);
                            return points;
                        }, false);
                    }
                }
                // The lift-off point ends the line, even when no move reported it.
                // Only on a real lift: a stroke cut short by a second finger ends
                // where it was, not at that finger.
                if (gestureMode.value === 'draw' && success && !snapped.value) {
                    const end = toDoc(e.x, e.y);
                    live.modify((points) => {
                        'worklet';
                        const n = points.length;
                        if (n >= 3 && Math.hypot(end.x - points[n - 3], end.y - points[n - 2]) > 0.5) {
                            points.push(end.x, end.y, points[n - 1]);
                        }
                        return points;
                    });
                }
            })
            // `success` is not used: a touch that never moves (a tap, the dot over an
            // "i") ends without the pan activating, yet it is a real tap or dot.
            .onFinalize(() => {
                const current = gestureMode.value;
                gestureMode.value = 'none';
                if (current === 'text') {
                    const g = textGesture.value;
                    if (g.moved) {
                        // The last samples may not have been shown yet.
                        const offset = dragOffsetTarget.value;
                        dragOffset.value = offset;
                        settle({ type: 'textMove', index: g.index, dx: offset.dx, dy: offset.dy });
                    } else if (!multiTouch.value) {
                        settle({
                            type: 'text',
                            tap: {
                                x: g.startX,
                                y: g.startY,
                                index: g.index,
                                screenX: g.screenX,
                                screenY: g.screenY,
                                scale: scaleSV.value * zoom.value,
                            },
                        });
                    }
                    return;
                }
                if (current === 'listen') {
                    const g = textGesture.value;
                    if (!g.moved && !multiTouch.value) {
                        settle({ type: 'listen', x: g.startX, y: g.startY, radius: LISTEN_REACH / (scaleSV.value * zoom.value) });
                    } else {
                        settle({ type: 'nothing' });
                    }
                    return;
                }
                if (current === 'blocked') {
                    settle({ type: 'nothing' });
                    return;
                }
                if (current === 'erase') {
                    eraser.value = { x: -100, y: -100, visible: false };
                    settle({ type: 'erase' });
                    return;
                }
                if (current === 'lasso') {
                    const loop = lasso.value.slice();
                    lasso.value = [];
                    if (!multiTouch.value) {
                        settle({ type: 'select', loop });
                    }
                    return;
                }
                if (current === 'move' || current === 'scale' || current === 'rotate') {
                    const drag = selectionDragTarget.value;
                    const transform = { dx: drag.dx, dy: drag.dy, scale: drag.scale, angle: drag.angle, px: drag.px, py: drag.py };
                    // Inline, not isIdentityTransform: this runs on the UI thread.
                    if (multiTouch.value || (!transform.dx && !transform.dy && transform.scale === 1 && !transform.angle)) {
                        selectionDragTarget.value = { ...IDENTITY_TRANSFORM, startX: 0, startY: 0, startAngle: 0 };
                        selectionDrag.value = selectionDragTarget.value;
                        settle({ type: 'nothing' });
                        return;
                    }
                    // Where the pen lifted, which the last frame may not have shown yet.
                    selectionDrag.value = drag;
                    settle({ type: 'move', transform });
                    return;
                }
                if (current !== 'draw') {
                    return;
                }
                // A second finger landing (pinch) or a cancel voids the stroke it interrupted.
                if (multiTouch.value) {
                    live.value = [];
                    return;
                }
                const points = live.value.slice();
                const cfg = strokeCfg.value;
                const id = liveId.value;
                const stroke: InkStroke = snapped.value
                    ? { tool: cfg.tool, color: cfg.color, size: cfg.size, points, cut: true, shape: true }
                    : { tool: cfg.tool, color: cfg.color, size: cfg.size, points };
                const touch = { rev: cfg.rev, began: cfg.began };
                const frame = inkFrame.value;
                inkFrame.value = { ...frame, pending: [...frame.pending, { id, stroke, touch }] };
                snapped.value = false;
                live.value = [];
                runOnJS(callJs)('commitLive', stroke, id, touch);
            });

        const pinch = Gesture.Pinch()
            .onStart(() => {
                // Active only once two fingers are down (onBegin fires on the first).
                multiTouch.value = true;
                stopFling();
                zooming.value = true;
                pinchStart.value = { zoom: zoom.value, tx: tx.value, ty: ty.value };
            })
            .onUpdate((e) => {
                const start = pinchStart.value;
                const [minZoom, maxZoom] = zoomLimits();
                const next = Math.min(maxZoom, Math.max(minZoom, start.zoom * e.scale));
                const ratio = next / start.zoom;
                zoom.value = next;
                tx.value = e.focalX - (e.focalX - start.tx) * ratio;
                ty.value = e.focalY - (e.focalY - start.ty) * ratio;
                clampPan();
            })
            .onFinalize(() => {
                zooming.value = false;
            });

        const scroll = Gesture.Pan()
            .minPointers(2)
            .onStart(() => {
                multiTouch.value = true;
                stopFling();
            })
            .onChange((e) => {
                pinchStart.value = {
                    zoom: pinchStart.value.zoom,
                    tx: pinchStart.value.tx + e.changeX,
                    ty: pinchStart.value.ty + e.changeY,
                };
                tx.value += e.changeX;
                ty.value += e.changeY;
                clampPan();
            })
            .onEnd((e) => {
                fling(e.velocityX, e.velocityY);
            });

        const undoTap = Gesture.Tap().minPointers(2).maxDuration(250).onEnd((e, success) => {
            if (success && e.numberOfPointers === 2) {
                runOnJS(callJs)('onUndo');
            }
        });
        const redoTap = Gesture.Tap().minPointers(3).maxDuration(250).onEnd((e, success) => {
            if (success && e.numberOfPointers >= 3) {
                runOnJS(callJs)('onRedo');
            }
        });

        const hoverGesture = Gesture.Hover()
            .onUpdate((e) => {
                hover.value = { x: e.x, y: e.y, visible: true };
            })
            .onEnd(() => {
                hover.value = { x: -100, y: -100, visible: false };
            });

        return Gesture.Simultaneous(draw, pinch, scroll, undoTap, redoTap, hoverGesture);
    }, []);

    const transform = useDerivedValue(() => [
        { translateX: snapPan(tx.value, pixelRatio) },
        { translateY: snapPan(ty.value, pixelRatio) },
        { scale: scaleSV.value * zoom.value },
    ]);
    const dragTransform = useDerivedValue(() => [
        { translateX: dragOffset.value.dx },
        { translateY: dragOffset.value.dy },
    ]);

    const livePath = useDerivedValue(() => {
        const cfg = strokeCfg.value;
        const points = live.value;
        let path: SkPath;
        if (snapped.value) {
            path = shapeSkPath(points, shapeWidth({ tool: cfg.tool, color: cfg.color, size: cfg.size, points }));
        } else if (points.length < 3) {
            // (Also runs once on the JS thread at mount, where the holder must not be touched.)
            if (liveInk.value.ink) {
                liveInk.value.ink = null;
            }
            path = Skia.Path.Make();
        } else {
            // Mutated in place on the UI thread: nothing reacts to it, and it
            // carries over from frame to frame.
            const holder = liveInk.value;
            let ink = holder.ink;
            if (!ink || ink.id !== liveId.value || points.length < ink.trace.consumed * 3) {
                const spec = INK_TOOLS[cfg.tool] || INK_TOOLS.fountain;
                ink = { id: liveId.value, trace: createTrace(cfg.size, spec.thinning, spec.streamline, spec.taper, spec.nib), frozen: null, frozenTo: -1 };
                holder.ink = ink;
            }
            const trace = ink.trace;
            traceAppend(trace, points);
            let piece = nextFrozenPiece(ink.frozenTo, trace.done);
            if (piece) {
                const builder = ink.frozen ? Skia.PathBuilder.MakeFromPath(ink.frozen) : Skia.PathBuilder.Make();
                while (piece) {
                    addOutline(builder, traceOutline(trace, null, piece[0], piece[1], piece[0] === 0, false));
                    ink.frozenTo = piece[1];
                    piece = nextFrozenPiece(ink.frozenTo, trace.done);
                }
                ink.frozen = builder.build();
            }
            const tail = traceTail(trace, points);
            const from = liveTailStart(ink.frozenTo);
            // One path, frozen pieces and tail as separate contours: filled as a
            // union, so a translucent marker does not darken where they overlap.
            const builder = ink.frozen ? Skia.PathBuilder.MakeFromPath(ink.frozen) : Skia.PathBuilder.Make();
            addOutline(builder, traceOutline(trace, tail, from, tail.n - 1, from === 0, true));
            path = builder.build();
        }
        return path;
    });

    // The theme's own paper flips with dark mode, and so does the ink on it; a
    // sheet with its own colour keeps true colours, as it will in the note.
    const invertInk = dark && !paper.color;

    // Direct rendering (iOS) presents the page and any newer pen lifts as
    // one picture. A delayed Skia tree update can no longer show either a
    // blank frame or a second copy of a translucent stroke.
    const framePictureOf = (frame: InkFrame, marks: boolean) => {
        'worklet';
        const base = marks ? frame.marks : frame.ink;
        if (base && !frame.pending.length) return base;
        const recorder = Skia.PictureRecorder();
        const canvas = recorder.beginRecording(Skia.XYWHRect(-CANVAS_EXTENT, -CANVAS_EXTENT, CANVAS_EXTENT * 2, CANVAS_EXTENT * 2));
        if (base) canvas.drawPicture(base);
        frame.pending.forEach(({ stroke }) => {
            if ((invertInk && !invertsInDark(stroke.tool)) === marks) {
                canvas.drawPath(inkSkPath(stroke), makeInkPaint(stroke, marks));
            }
        });
        return recorder.finishRecordingAsPicture();
    };
    // Read the shared value directly in each mapper. Reanimated does not
    // subscribe to values captured only inside a nested worklet.
    const frameInk = useDerivedValue(() => framePictureOf(inkFrame.value, false), [invertInk]);
    const frameMarks = useDerivedValue(() => framePictureOf(inkFrame.value, true), [invertInk]);

    const eraserX = useDerivedValue(() => eraser.value.x);
    const eraserY = useDerivedValue(() => eraser.value.y);
    const eraserOpacity = useDerivedValue(() => (eraser.value.visible ? 1 : 0));
    const eraserR = useDerivedValue(() => toolSV.value.eraserRadius);
    const hoverX = useDerivedValue(() => hover.value.x);
    const hoverY = useDerivedValue(() => hover.value.y);
    const hoverRadius = useDerivedValue(() => {
        const cfg = toolSV.value;
        if (cfg.mode === 'erase') {
            return cfg.eraserRadius;
        }
        return Math.max(1.5, (cfg.mode === 'text' ? 2 : cfg.size / 2) * scaleSV.value * zoom.value);
    });
    // Just a hint of where the nib will land: faint, the size of the line it draws.
    const hoverOpacity = useDerivedValue(() => (hover.value.visible ? 0.18 : 0));

    const sheetColor = paper.color || themePaperColor;
    const lineColor = paperLineColor(paper.color, themeLineColor);
    const nativePages = isPages ? `${docWidth}|${pitch}|${pageCount}` : '';
    useLayoutEffect(() => {
        nativeExtras.current = {
            ...nativeExtras.current,
            blocked: inkBlocked,
            invert: invertInk,
            pages: isPages ? [docWidth, pitch, pageHeight(docWidth), pageCount] : null,
        };
        pushNativeConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [inkBlocked, invertInk, nativePages, pushNativeConfig]);

    const paperPictures = useMemo(
        () => buildPaper(paper, sheets, sheetColor, lineColor, 1 / baseScale),
        [paper, sheets, sheetColor, lineColor, baseScale]
    );
    // The pattern fades out once its cells are only a few pixels on screen.
    const step = paperStep(paper.pattern);
    const patternOpacity = useDerivedValue(() => {
        const cell = step * scaleSV.value * zoom.value;
        return Math.min(1, Math.max(0, (cell - 5) / 5));
    });
    // Pages clip the ink at their edges, like paper; a canvas has none.
    const pageClip = useMemo(() => {
        if (!isPages) {
            return undefined;
        }
        const builder = Skia.PathBuilder.Make();
        sheets.forEach((rect) => builder.addRect(Skia.XYWHRect(rect.x, rect.y, rect.width, rect.height)));
        return builder.build();
    }, [isPages, sheets]);

    // Selected strokes are drawn apart from the rest, on top, so they can move together.
    const selectedStrokes = useMemo(() => new Set(selection.strokes.filter((index) => index < strokes.length)), [selection.strokes, strokes.length]);
    const selectedTexts = useMemo(() => new Set(selection.texts.filter((index) => index < texts.length)), [selection.texts, texts.length]);
    // Working out the outlines of thousands of strokes takes seconds: a large
    // drawing opens with what is on screen, and the rest follows in pieces.
    const openingRef = useRef<Opening>({ seen: [], waiting: new Set(), groups: [] });
    const [openingStep, setOpeningStep] = useState(0);
    const baseStrokes = useMemo(() => {
        const opening = openingRef.current;
        if (opening.seen !== strokes) {
            const { changed } = listChange(opening.seen, strokes);
            opening.seen = strokes;
            if (changed.length > OPENING_STROKES) {
                const here = new Set(strokes);
                const fresh = changed.filter((stroke) => here.has(stroke) && !pathCache.has(stroke) && !isShifted(stroke));
                opening.waiting = new Set(fresh.length > OPENING_STROKES ? fresh : []);
                const top = initialView ? -initialView.ty / (initialView.zoom * baseScale) : 0;
                const first = fresh.findIndex((stroke) => (boundsOf(stroke)?.maxY ?? -Infinity) >= top);
                opening.groups = opening.waiting.size ? openingGroups(fresh, first, INK_CHUNK_SIZE) : [];
                if (opening.waiting.size) {
                    openMore(opening);
                }
            }
        }
        const { waiting } = opening;
        return selectedStrokes.size || waiting.size
            ? strokes.filter((stroke, index) => !selectedStrokes.has(index) && !waiting.has(stroke))
            : strokes;
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [strokes, selectedStrokes, openingStep]);
    useEffect(() => {
        if (!openingRef.current.waiting.size) {
            return;
        }
        const timer = setTimeout(() => {
            openMore(openingRef.current);
            setOpeningStep((step) => step + 1);
        }, 0);
        return () => clearTimeout(timer);
    }, [strokes, openingStep]);
    const selectedImages = useMemo(() => new Set((selection.images || []).filter((index) => index < images.length)), [selection.images, images.length]);
    const imagesPicture = useMemo(
        () => buildImagesPicture(selectedImages.size ? images.filter((_item, index) => !selectedImages.has(index)) : images),
        [images, selectedImages]
    );
    // The model rotates a label's or photo's centre, keeping the item itself
    // upright. Counter-rotate each item during the drag so it doesn't jump on lift.
    const upright = useDerivedValue(() => [{ rotate: -selectionDrag.value.angle }]);
    const selectionImages = useMemo(
        () => [...selectedImages].map((index) => {
            const item = images[index];
            const origin = { x: item.x + item.width / 2, y: item.y + item.height / 2 };
            return (
                <Group key={index} origin={origin} transform={upright}>
                    <Picture picture={buildImagesPicture([item])!} />
                </Group>
            );
        }),
        [images, selectedImages, upright]
    );
    // Ink not yet written at the playing moment stays in the scene (the cached
    // scene is not rebuilt while audio plays) and is veiled with the paper's
    // colour above it, so it shows faint.
    const fadedPicture = useMemo(() => {
        const list = (fadedStrokes || []).filter((index) => strokes[index] && !selectedStrokes.has(index)).map((index) => strokes[index]);
        return list.length ? buildInkPicture({ chunks: [], picture: null }, list).picture : null;
    }, [strokes, fadedStrokes, selectedStrokes]);
    // In dark mode on the theme paper highlighters are drawn apart, over the
    // inverted ink and not inverted themselves (see invertsInDark).
    const splitMarks = useCallback((list: InkStroke[]): [InkStroke[], InkStroke[]] => (invertInk
        ? [list.filter((stroke) => invertsInDark(stroke.tool)), list.filter((stroke) => !invertsInDark(stroke.tool))]
        : [list, []]), [invertInk]);
    const inkCache = useRef<InkCache>({ chunks: [], picture: null });
    const markCache = useRef<InkCache>({ chunks: [], picture: null });
    const [inkPicture, markPicture] = useMemo(() => {
        const [ink, marks] = splitMarks(baseStrokes);
        inkCache.current = buildInkPicture(inkCache.current, ink);
        markCache.current = marks.length ? buildInkPicture(markCache.current, marks, true) : { chunks: [], picture: null };
        return [inkCache.current.picture as SkPicture, markCache.current.picture];
    }, [baseStrokes, splitMarks]);
    const [selectionPicture, selectionMarks] = useMemo(() => {
        if (!selectedStrokes.size) {
            return [null, null];
        }
        const [ink, marks] = splitMarks(strokes.filter((_stroke, index) => selectedStrokes.has(index)));
        return [
            ink.length ? buildInkPicture({ chunks: [], picture: null }, ink).picture : null,
            marks.length ? buildInkPicture({ chunks: [], picture: null }, marks, true).picture : null,
        ];
    }, [strokes, selectedStrokes, splitMarks]);

    // The scene (desk, paper, finished ink) as it was last drawn into the cache,
    // and what changed since: the UI thread redraws only the changed part.
    const sceneVersion = useRef(0);
    const sceneChanges = useRef<SceneChange<AddedInk>[]>([]);
    const sceneStrokes = useRef<InkStroke[]>([]);
    const sceneLook = useRef<unknown[]>([]);
    useLayoutEffect(() => {
        if (!SCENE_CACHE) {
            return;
        }
        sceneVersion.current += 1;
        const version = sceneVersion.current;
        // Pictures are few and large: a change to them draws the whole scene again.
        const look = [paperPictures, pageClip, invertInk, deskColor, surfaceKey, imagesPicture];
        if (look.some((item, index) => item !== sceneLook.current[index])) {
            // A new look: the whole scene is drawn again.
            sceneChanges.current = [];
        } else {
            // (No box: nothing in the scene changed, e.g. only the selection outline did.)
            const { changed, added } = listChange(sceneStrokes.current, baseStrokes);
            // New strokes are drawn on top of the picture as it is. In dark mode
            // the highlighters are above all ink, so new ink goes under them:
            // then the place is drawn again instead.
            const marks = invertInk && changed.length > 0 && changed.every((stroke) => !invertsInDark(stroke.tool));
            const onTop = added && (!invertInk || marks || !markPicture);
            sceneChanges.current = [...sceneChanges.current, {
                version,
                box: strokeBounds(changed),
                added: onTop ? { picture: buildInkChunk(changed, marks), invert: invertInk && !marks } : null,
            }].slice(-SCENE_CHANGES_KEPT);
        }
        sceneLook.current = look;
        sceneStrokes.current = baseStrokes;
        sceneSource.value = {
            version,
            changes: sceneChanges.current,
            sheet: paperPictures.sheet,
            pattern: paperPictures.pattern,
            ink: inkPicture,
            images: imagesPicture,
            marks: markPicture,
            clip: pageClip ?? null,
            invert: invertInk,
            desk: deskColor,
            generation: surfaceKey,
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [inkPicture, markPicture, paperPictures, pageClip, invertInk, deskColor, surfaceKey, imagesPicture]);

    // Publish after the Android scene version has been assigned. On iOS
    // replace the base pictures and retire their previews in ONE UI write.
    // Keep strokes lifted while this render was in flight.
    useLayoutEffect(() => {
        const { waiting, native, previews } = readyStrokeCommits(awaiting.current, strokeRevision, NATIVE_ID_BASE);
        awaiting.current = waiting;
        if (native.length) {
            nativeWaiting.current.push({ ids: native, version: sceneVersion.current });
            releaseNative(sceneShownJs.current);
        }
        if (SCENE_CACHE && !previews.length) return;
        runOnUI((ink: SkPicture | null, marks: SkPicture | null, ids: number[]) => {
            'worklet';
            const pending = inkFrame.value.pending.filter((entry) => !ids.includes(entry.id));
            inkFrame.value = { ink, marks, pending };
        })(SCENE_CACHE ? null : inkPicture, SCENE_CACHE ? null : markPicture, previews);
    }, [strokeRevision, inkPicture, markPicture, inkFrame, releaseNative]);

    // Desk, paper and finished ink drawn once into an offscreen image, which is
    // all a frame then draws of them. Without it every frame replayed every
    // stroke: the eraser ring moving, each erase pass and each new stroke cost
    // as much as the whole page, and a full page fell far behind the pen.
    const sceneImage = useDerivedValue(() => {
        const scene = sceneSource.value;
        // (Also runs once on the JS thread at mount, where there is no surface to draw in.)
        if (!SCENE_CACHE || !scene || !(globalThis as { _WORKLET?: boolean })._WORKLET) {
            return null;
        }
        const width = Math.ceil(viewW.value * pixelRatio);
        const height = Math.ceil(viewH.value * pixelRatio);
        if (width <= 0 || height <= 0) {
            return null;
        }
        const next: SceneView = {
            width,
            height,
            tx: snapPan(tx.value, pixelRatio),
            ty: snapPan(ty.value, pixelRatio),
            s: scaleSV.value * zoom.value,
            fade: patternOpacity.value,
            version: scene.version,
            generation: scene.generation,
        };
        const isZooming = zooming.value;
        // Only read, to run again when it is bumped (see publishInputFrame).
        void sceneRefresh.value;
        const cache = sceneCache.value;
        let plan = planScene(cache.image ? cache.painted : null, next, scene.changes, pixelRatio, isZooming, Date.now());
        const shifted = plan.kind === 'paint' && (plan.dx !== 0 || plan.dy !== 0);
        if ((plan.kind === 'stretch' || shifted) && !cache.spare) {
            cache.spare = Skia.Surface.MakeOffscreen(width, height, SCENE_SURFACE);
            if (!cache.spare) {
                plan = { kind: 'full' };
            }
        }
        const before = cache.painted;
        if (plan.kind === 'stretch' && before && cache.image && cache.spare) {
            // The paper as it is now, for the edges the old picture does not reach, and that picture over it.
            const canvas = cache.spare.getCanvas();
            drawScene(canvas, scene, next, pixelRatio, false);
            const k = next.s / before.s;
            canvas.drawImageRectOptions(
                cache.image,
                Skia.XYWHRect(0, 0, width, height),
                Skia.XYWHRect((next.tx - before.tx * k) * pixelRatio, (next.ty - before.ty * k) * pixelRatio, width * k, height * k),
                FilterMode.Linear,
                MipmapMode.None,
                null,
            );
            cache.spare.flush();
            cache.stretched = true;
            // Same strokes as in `before`, but a change of nothing may have come.
            before.version = scene.version;
            sceneShown.value = scene.version;
            return cache.spare.makeImageSnapshot();
        }
        cache.stretched = false;
        if (plan.kind === 'keep' && before) {
            before.version = scene.version;
            sceneShown.value = scene.version;
            return cache.image;
        }
        const started = Date.now();
        if (plan.kind === 'paint' && before) {
            if (shifted && cache.image && cache.spare) {
                const target = cache.spare;
                cache.spare = cache.surface;
                cache.surface = target;
                target.getCanvas().drawImageOptions(cache.image, plan.dx, plan.dy, FilterMode.Nearest, MipmapMode.None, null);
            }
            const canvas = cache.surface!.getCanvas();
            for (const [left, top, w, h] of plan.rects) {
                canvas.save();
                canvas.clipRect(Skia.XYWHRect(left, top, w, h), ClipOp.Intersect, false);
                drawScene(canvas, scene, next, pixelRatio, true);
                canvas.restore();
            }
        } else if (plan.kind === 'add' && before) {
            const canvas = cache.surface!.getCanvas();
            canvas.save();
            canvas.scale(pixelRatio, pixelRatio);
            canvas.translate(next.tx, next.ty);
            canvas.scale(next.s, next.s);
            if (scene.clip) {
                canvas.clipPath(scene.clip, ClipOp.Intersect, true);
            }
            for (const { picture, invert } of plan.added) {
                drawSceneInk(canvas, picture, invert);
            }
            canvas.restore();
        } else {
            if (!cache.surface || !before || before.width !== width || before.height !== height || before.generation !== scene.generation) {
                // A GPU context lost in the background would leave the old surfaces unusable.
                cache.surface = Skia.Surface.MakeOffscreen(width, height, SCENE_SURFACE);
                cache.spare = null;
                cache.painted = null;
                cache.image = null;
                if (!cache.surface) {
                    return null;
                }
            }
            drawScene(cache.surface.getCanvas(), scene, next, pixelRatio, true);
        }
        cache.surface!.flush();
        cache.image = cache.surface!.makeImageSnapshot();
        const now = Date.now();
        // What a full draw takes, and when the last one was: a shift says nothing of either.
        const whole = plan.kind === 'full' || !before;
        cache.painted = { ...next, cost: whole ? now - started : before.cost, at: whole ? now : before.at };
        sceneShown.value = scene.version;
        return cache.image;
    });
    useLayoutEffect(() => {
        const picked = [...selectedStrokes].map((index) => strokes[index]);
        const captionIndices = [...selectedTexts];
        const box = picked.length || captionIndices.length || selectedImages.size
            ? drawingBounds(picked, captionIndices.map((index) => texts[index]),
                images.filter((_item, index) => selectedImages.has(index)), captionIndices.map((index) => textBoxes[index]))
            : null;
        selectionBox.value = box;
        // A lasso touch on the box or a handle is the canvas's (move, scale, turn).
        nativeExtras.current.keep = box ? [box.minX, box.minY, box.maxX, box.maxY, SELECTION_BOX_PAD, SELECTION_HANDLE_PAD, ROTATE_STEM, HANDLE_HIT] : null;
        pushNativeConfig();
        if (nativeLassoId.current !== null) {
            nativeInk.current?.clearLasso?.(nativeLassoId.current).catch(() => undefined);
            nativeLassoId.current = null;
        }
    }, [strokes, texts, textBoxes, images, selectedStrokes, selectedTexts, selectedImages, selectionBox, pushNativeConfig]);

    const labels = useMemo(() => texts.map((item, index) => (
        index === editingText || index === dragIndex || selectedTexts.has(index) ? null : <Label key={index} item={item} />
    )), [texts, editingText, dragIndex, selectedTexts]);
    const selectedLabels = useMemo(
        () => [...selectedTexts].map((index) => {
            const item = texts[index];
            const box = textBoxes[index];
            const origin = { x: item.x + (box?.width ?? 0) / 2, y: item.y + (box?.height ?? 0) / 2 };
            return (
                <Group key={index} origin={origin} transform={upright}>
                    <Label item={item} />
                </Group>
            );
        }),
        [texts, textBoxes, selectedTexts, upright]
    );
    const selectionTransform = useDerivedValue(() => {
        const d = selectionDrag.value;
        return [
            { translateX: d.px + d.dx },
            { translateY: d.py + d.dy },
            { rotate: d.angle },
            { scale: d.scale },
            { translateX: -d.px },
            { translateY: -d.py },
        ];
    });
    // Handles are drawn outside the transformed group, at their transformed
    // places, so they keep their size on screen while the selection scales.
    const handleGeometry = useDerivedValue(() => {
        const box = selectionBox.value;
        const scale = scaleSV.value * zoom.value;
        if (!box) {
            return null;
        }
        const h = selectionHandles(box, scale);
        const d = selectionDrag.value;
        const place = (x: number, y: number) => {
            const cos = Math.cos(d.angle) * d.scale;
            const sin = Math.sin(d.angle) * d.scale;
            return { x: d.px + (x - d.px) * cos - (y - d.py) * sin + d.dx, y: d.py + (x - d.px) * sin + (y - d.py) * cos + d.dy };
        };
        return {
            scaleAt: place(h.scaleX, h.scaleY),
            rotateAt: place(h.rotateX, h.rotateY),
            stemAt: place(h.centreX, h.top),
            radius: HANDLE_RADIUS / scale,
        };
    });
    const scaleHandleX = useDerivedValue(() => (handleGeometry.value ? handleGeometry.value.scaleAt.x : -1e6));
    const scaleHandleY = useDerivedValue(() => (handleGeometry.value ? handleGeometry.value.scaleAt.y : -1e6));
    const rotateHandleX = useDerivedValue(() => (handleGeometry.value ? handleGeometry.value.rotateAt.x : -1e6));
    const rotateHandleY = useDerivedValue(() => (handleGeometry.value ? handleGeometry.value.rotateAt.y : -1e6));
    const handleRadius = useDerivedValue(() => (handleGeometry.value ? handleGeometry.value.radius : 0));
    const handleStem = useDerivedValue(() => {
        const g = handleGeometry.value;
        const builder = Skia.PathBuilder.Make();
        if (g) {
            builder.moveTo(g.stemAt.x, g.stemAt.y);
            builder.lineTo(g.rotateAt.x, g.rotateAt.y);
        }
        return builder.build();
    });
    const selectionRect = useDerivedValue(() => {
        const box = selectionBox.value;
        const pad = 6 / (scaleSV.value * zoom.value);
        return box
            ? Skia.XYWHRect(box.minX - pad, box.minY - pad, box.maxX - box.minX + pad * 2, box.maxY - box.minY + pad * 2)
            : Skia.XYWHRect(0, 0, 0, 0);
    });
    const selectionStroke = useDerivedValue(() => 1.5 / (scaleSV.value * zoom.value));
    const dash = useDerivedValue(() => {
        const unit = 6 / (scaleSV.value * zoom.value);
        return [unit, unit];
    });
    const lassoPath = useDerivedValue(() => {
        const loop = lasso.value;
        const builder = Skia.PathBuilder.Make();
        builder.setFillType(FillType.EvenOdd);
        if (loop.length >= 4) {
            builder.moveTo(loop[0], loop[1]);
            for (let i = 2; i + 1 < loop.length; i += 2) {
                builder.lineTo(loop[i], loop[i + 1]);
            }
            builder.close();
        }
        return builder.build();
    });

    // The live stroke shows in the pen it started with, as it will be committed.
    const liveColor = useDerivedValue(() => strokeCfg.value.color);
    // A highlighter in dark mode is drawn by the second live path, over the
    // inverted ink (see invertsInDark); each path is blank while the other draws.
    const liveMarks = useDerivedValue(() => invertInk && !invertsInDark(strokeCfg.value.tool), [invertInk]);
    const liveOpacity = useDerivedValue(() => (liveMarks.value ? 0 : inkOpacity(strokeCfg.value.tool, false)));
    const liveBlend = useDerivedValue(() => inkBlend(strokeCfg.value.tool, false) || 'srcOver');
    const liveMarkOpacity = useDerivedValue(() => (liveMarks.value ? inkOpacity(strokeCfg.value.tool, true) : 0));
    const liveGrain = canvasMode === 'ink' && INK_TOOLS[tool]?.grain;
    const inkLayer = useMemo(() => invertInk ? (
        <Paint>
            <ColorMatrix matrix={SMART_INVERT_MATRIX} />
        </Paint>
    ) : undefined, [invertInk]);

    // What the page shows under the ink: the sheet's own colour, or the theme's.
    const fadedVeil = useMemo(() => (
        <Paint opacity={1 - FADED_INK_OPACITY}>
            <BlendColor color={paper.color && !invertInk ? paper.color : themePaperColor} mode="srcIn" />
        </Paint>
    ), [paper.color, invertInk, themePaperColor]);
    const canvasElement = useMemo(() => view.width > 0 ? (
        <Canvas key={surfaceKey} style={styles.fill} opaque>
            {SCENE_CACHE ? (
                <Image image={sceneImage} x={0} y={0} width={view.width} height={view.height} fit="fill" />
            ) : (
                <Fill color={deskColor} />
            )}
            <Group transform={transform}>
                {!SCENE_CACHE && <Picture picture={paperPictures.sheet} />}
                {!SCENE_CACHE && paperPictures.pattern && <Picture picture={paperPictures.pattern} opacity={patternOpacity} />}
                {!SCENE_CACHE && imagesPicture && (
                    <Group clip={pageClip}>
                        <Picture picture={imagesPicture} />
                    </Group>
                )}
                {selectionImages.length > 0 && (
                    <Group clip={pageClip} transform={selectionTransform}>
                        {selectionImages}
                    </Group>
                )}
                <Group layer={inkLayer} clip={pageClip}>
                    <Picture picture={frameInk} />
                    <Path path={livePath} color={liveColor} opacity={liveOpacity} blendMode={liveBlend}>
                        {liveGrain && <PencilGrain color={liveColor} />}
                    </Path>
                    {labels}
                    {dragIndex !== null && texts[dragIndex] && (
                        <Group transform={dragTransform}>
                            <Label item={texts[dragIndex]} />
                        </Group>
                    )}
                    {(selectionPicture || selectedLabels.length > 0) && (
                        <Group transform={selectionTransform}>
                            {selectionPicture && <Picture picture={selectionPicture} />}
                            {selectedLabels}
                        </Group>
                    )}
                </Group>
                {invertInk && (
                    <Group clip={pageClip}>
                        <Picture picture={frameMarks} />
                        <Path path={livePath} color={liveColor} opacity={liveMarkOpacity} blendMode="screen" />
                        {selectionMarks && (
                            <Group transform={selectionTransform}>
                                <Picture picture={selectionMarks} />
                            </Group>
                        )}
                    </Group>
                )}
                {fadedPicture && (
                    <Group clip={pageClip} layer={fadedVeil}>
                        <Picture picture={fadedPicture} />
                    </Group>
                )}
                {(selectionPicture || selectedLabels.length > 0 || selectionImages.length > 0) && (
                    <Group transform={selectionTransform}>
                        <Rect rect={selectionRect} color="rgba(30,136,229,0.06)" />
                        <Rect rect={selectionRect} color="#1E88E5" style="stroke" strokeWidth={selectionStroke}>
                            <DashPathEffect intervals={dash} />
                        </Rect>
                    </Group>
                )}
                {(selectionPicture || selectedLabels.length > 0 || selectionImages.length > 0) && (
                    <Group>
                        <Path path={handleStem} color="#1E88E5" style="stroke" strokeWidth={selectionStroke} />
                        <Circle cx={scaleHandleX} cy={scaleHandleY} r={handleRadius} color="#FFFFFF" />
                        <Circle cx={scaleHandleX} cy={scaleHandleY} r={handleRadius} color="#1E88E5" style="stroke" strokeWidth={selectionStroke} />
                        <Circle cx={rotateHandleX} cy={rotateHandleY} r={handleRadius} color="#FFFFFF" />
                        <Circle cx={rotateHandleX} cy={rotateHandleY} r={handleRadius} color="#1E88E5" style="stroke" strokeWidth={selectionStroke} />
                    </Group>
                )}
                <Path path={lassoPath} color="rgba(30,136,229,0.08)" />
                <Path path={lassoPath} color="#1E88E5" style="stroke" strokeWidth={selectionStroke}>
                    <DashPathEffect intervals={dash} />
                </Path>
            </Group>
            <Circle cx={eraserX} cy={eraserY} r={eraserR} color={lineColor} style="stroke" strokeWidth={1.5} opacity={eraserOpacity} />
            <Circle cx={hoverX} cy={hoverY} r={hoverRadius} color={invertInk && invertsInDark(tool) ? '#FFFFFF' : color} opacity={hoverOpacity} />
        </Canvas>
    ) : null, [
        surfaceKey, view.width, view.height, sceneImage, deskColor, transform,
        paperPictures, patternOpacity, inkLayer, pageClip,
        frameInk, livePath, liveColor, liveOpacity, liveBlend, liveGrain,
        frameMarks, liveMarkOpacity, selectionMarks,
        labels, dragIndex, texts, dragTransform, selectionPicture,
        selectedLabels, selectionTransform, selectionRect, selectionStroke, dash,
        fadedPicture, fadedVeil, imagesPicture, selectionImages,
        handleStem, scaleHandleX, scaleHandleY, rotateHandleX, rotateHandleY, handleRadius,
        lassoPath, eraserX, eraserY, eraserR, lineColor, eraserOpacity,
        hoverX, hoverY, hoverRadius, invertInk, tool, color, hoverOpacity,
    ]);

    const handleLayout = (event: LayoutChangeEvent) => {
        const { width, height } = event.nativeEvent.layout;
        setView({ width, height });
    };

    return (
        <GestureDetector gesture={gesture}>
            <View style={[styles.fill, { backgroundColor: deskColor }]} onLayout={handleLayout} collapsable={false}>
                {canvasElement}
                {NATIVE_INK && view.width > 0 && (
                    <InkLiveView
                        ref={attachNativeInk}
                        style={StyleSheet.absoluteFill}
                        pointerEvents="none"
                        onInkBegin={handleInkBegin}
                        onInkStroke={handleInkStroke}
                        onLasso={handleNativeLasso}
                    />
                )}
                {/* One blank page always follows the last one written on: count once there are two with ink. */}
                {isPages && pageCount > 2 && (
                    <View pointerEvents="none" style={styles.pageBadge}>
                        <Text style={styles.pageBadgeText}>{`${Math.min(currentPage, pageCount - 1) + 1} / ${pageCount}`}</Text>
                    </View>
                )}
            </View>
        </GestureDetector>
    );
});
DrawingCanvas.displayName = 'DrawingCanvas';

const styles = StyleSheet.create({
    fill: { flex: 1 },
    pageBadge: {
        position: 'absolute',
        right: 12,
        bottom: 12,
        paddingHorizontal: 10,
        height: 26,
        borderRadius: 13,
        justifyContent: 'center',
        backgroundColor: 'rgba(0,0,0,0.45)',
    },
    pageBadgeText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] },
});
