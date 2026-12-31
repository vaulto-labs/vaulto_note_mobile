import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    AppState,
    GestureResponderEvent,
    Keyboard,
    Modal,
    Platform,
    Pressable,
    ScrollView,
    StatusBar,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    useWindowDimensions,
    View,
} from 'react-native';
import { MaterialCommunityIcons, MaterialIcons } from '@expo/vector-icons';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { InkInputView } from '../../modules/ink-input';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { colors, getColorScheme, isDarkScheme } from '../theme/colors';
import { createStyles } from '../theme/createStyles';
import { CanvasMode, CanvasView, DrawingCanvas, DrawingCanvasHandle, TextTap, ToolChange } from './DrawingCanvas';
import { ColorPanel } from './ColorPanel';
import { useColorLabel } from './useColorLabel';
import { DrawingDocument, InkRecording } from './drawingFormat';
import { AudioRecording, AudioService } from '../services/AudioService';
import { clock, hasTimedInk, playFrom, strokesAhead, timedStrokeAt } from './inkAudio';
import { InkMoment, SpokenRecording, hasSpokenInk, quoteAt, spokenPhrases } from './inkSpeech';
import { useInkPlayer, useInkRecorder } from './useInkAudio';
import { SingleFlight } from './singleFlight';
import { shareDrawing } from './drawingShare';
import { PDF_MAX_PAGES, pdfImportAvailable, pickPdf, pickPhoto, placePdfPages } from './insertImages';
import { drawingBounds, drawingHasContent, prepareStrokes } from './drawingFormat';
import { pageCountFor, pageHeight as pageHeightOf, pagePitch } from './paper';
import { InkImage, InkText } from './ink';
import { DrawingAction, DrawingState, EMPTY_SELECTION, EraseMode, Selection, SelectionTransform, drawingReducer, emptyContent, initialDrawingState, layoutNeedsFit, selectInLasso } from './drawingModel';
import { INK_COLORS, INK_DEFAULT_COLOR, INK_TEXT_LINE_HEIGHT, INK_TOOL_ORDER, INK_TOOLS, InkStroke, InkTool, invertedInkColor, invertsInDark } from './ink';
import { DEFAULT_PAPER, PAPER_LAYOUTS, PAPER_PATTERNS, PaperStyle, isDarkPaper } from './paper';
import { StoredDrawingPrefs, getInkAiHintSeen, loadDrawingPrefs, markStylusSeenEver, saveDrawingPrefs, setInkAiHintSeen } from './drawingPrefs';
import { PaperPicker } from './PaperPicker';
import { pushRecentColor } from './colorMath';
import { measureText } from './textLayout';
import { RecognizedInk, groupIntoLines, inkSignature, isCurrentReading, labelForRecognized } from './handwriting';
import { handwritingLanguageName } from './handwritingLanguages';
import { chooseHandwritingLanguage, ensureModel, handwritingTag, languageUnsupported, recognitionAvailable, recognizeDrawing, recognizeLines } from './recognizer';
import { HandwritingLanguageRow } from './HandwritingLanguageRow';
import { appAlert } from '../components/AppAlert';
import { getErrorMessage } from '../utils/errorMessage';
import { UsageLimitError } from '../utils/aiLimitState';
import { isOnDeviceAIOnly } from '../utils/onDeviceOnly';
import { isOnDeviceAI } from '../services/AIService';
import { getLocalLLMModelStatus } from '../services/LocalLLMService';
import { InkAssistantSheet } from './InkAssistantSheet';
import { inkPanelSide } from './inkAnswer';
import { selectionArea } from './inkAssist';
import { useInkAssistant } from './useInkAssistant';
import { drawingHeaderLayout } from './drawingHeaderLayout';
import { pressTime } from './toolPick';
import { drawingToolRowLayout, phoneSwatchCount } from './drawingToolRowLayout';
import { isTabletWindow } from '../utils/tabletWindow';
import { DrawingAutosaveSnapshot } from './drawingAutosave';
import { createDrawingCheckpointTimer } from '../utils/drawingCheckpointQueue';

type Props = {
    visible: boolean;
    /** Existing drawing to edit, or a fresh one (no strokes). */
    document: DrawingDocument | null;
    /** False: it could not be kept, the canvas stays open. */
    onSave: (doc: DrawingDocument) => boolean | void;
    onCheckpoint: (doc: DrawingDocument, original: DrawingDocument | null) => Promise<void>;
    onDiscard: (id: string) => void;
    /**
     * Stores the drawing in the note without closing the canvas: called when
     * the app goes to the background, where Android may end it at any time.
     */
    onAutosave: (doc: DrawingDocument) => void;
    onClose: () => void;
    /**
     * Keeps a recording made while drawing in the note (audio card, sync,
     * transcription); resolves with its stored file once saved, or null.
     * Without it the drawing offers no recording.
     */
    onRecordingFinish?: (recording: AudioRecording) => Promise<string | null>;
    /** The microphone writes `source` for the drawing's recording number `index`. */
    onRecordingStart?: (index: number, source: string) => Promise<void>;
    /** The note's recordings with their transcripts: tapped ink shows what was being said. */
    noteRecordings?: SpokenRecording[];
    /** The note's text as Markdown, which the drawing assistant reads along with the page. */
    getNoteText?: () => Promise<string>;
    /** Text the drawing assistant writes into the note (Markdown), added when the drawing closes. */
    onWriteNote?: (markdown: string) => void;
    /** The note may not leave the phone: the assistant uses the model on the device. */
    aiOnDeviceOnly?: boolean;
    /** Not signed in: the server AI is not available, only a downloaded model. */
    aiNeedsAccount?: boolean;
};

type ActiveTool = InkTool | 'eraser' | 'text' | 'lasso';
// The full-screen iOS modal needs its own native safe-area provider.
const ModalSafeAreaProvider = Platform.OS === 'ios' ? SafeAreaProvider : React.Fragment;
type SettingsKey = InkTool | 'text';
type ToolSettings = Record<SettingsKey, { color: string; sizeIndex: number }>;

/** A label being typed: `index` null for a new one. */
type TextEdit = {
    index: number | null;
    x: number;
    y: number;
    screenX: number;
    screenY: number;
    scale: number;
    value: string;
};

const TEXT_SIZES = [14, 18, 24, 32, 44];
/** Eraser radius on screen: the same however far the drawing is zoomed. */
const ERASER_SIZES = [7, 14, 26];
const QUICK_COLORS = ['#1D1D1F', '#1E88E5', '#E53935', '#43A047', '#FDD835'];
/** On a dark sheet black barely shows: white takes its place in the quick row. */
const QUICK_COLORS_DARK_PAPER = ['#FFFFFF', ...QUICK_COLORS.slice(1)];
type EraserSettings = { sizeIndex: number; mode: EraseMode };
/** Palette colours are always on screen, so only other colours go to "Recent". */
const INK_COLOR_SET = new Set(INK_COLORS);

const TOOL_ICONS: Record<InkTool, keyof typeof MaterialCommunityIcons.glyphMap> = {
    fountain: 'fountain-pen-tip',
    ballpoint: 'pen',
    pencil: 'pencil',
    brush: 'brush',
    marker: 'marker',
};

const initialSettings = (): ToolSettings => {
    const settings = INK_TOOL_ORDER.reduce((acc, tool) => {
        acc[tool] = { color: INK_DEFAULT_COLOR[tool], sizeIndex: 1 };
        return acc;
    }, {} as ToolSettings);
    settings.text = { color: '#1D1D1F', sizeIndex: 1 };
    return settings;
};

// Settings survive closing the canvas, like a pen case.
let rememberedSettings: ToolSettings | null = null;
/** Ink copied with the lasso, for pasting into this or another drawing (kept while the app runs). */
let inkClipboard: { strokes: InkStroke[]; texts: InkText[]; images: InkImage[]; from: string } | null = null;

let rememberedTool: ActiveTool = 'fountain';
/** The last pen, pencil, brush or marker, which a drawing opens with. */
let rememberedInkTool: InkTool = 'fountain';
let rememberedPaper: PaperStyle = DEFAULT_PAPER;
let rememberedRecent: string[] = [];
let rememberedEraser: EraserSettings = { sizeIndex: 1, mode: 'partial' };
let rememberedToolsHidden = false;
let rememberedSnapShapes = true;

/**
 * A drawing open while the note screen is mounted anew (a change of theme did
 * that until the screen followed it in place), and with it this editor.
 * The session is parked here on unmount and the editor that mounts next takes it
 * back and reopens itself, so that never loses a drawing.
 */
type ParkedDrawing = {
    document: DrawingDocument;
    originalDocument: DrawingDocument | null;
    didAutosave: boolean;
    autosaveSnapshot: DrawingAutosaveSnapshot | null;
    state: DrawingState;
    docWidth: number;
    /** Where the page was scrolled and zoomed to: the new canvas opens there, not at the top. */
    view: CanvasView | null;
    /** The pen seen and fingers off: the hand toggle and palm rejection stay as they were. */
    stylusSeen: boolean;
    stylusOnly: boolean;
    at: number;
};
let parkedDrawing: ParkedDrawing | null = null;
/** The remount happens at once; an older parked drawing belongs to something else. */
const PARKED_TTL_MS = 10_000;
const peekParkedDrawing = (): ParkedDrawing | null =>
    parkedDrawing && Date.now() - parkedDrawing.at < PARKED_TTL_MS ? parkedDrawing : null;
/** How long the app's own window must keep focus before the canvas counts as gone (see B2 effect). */
const LOST_WINDOW_MS = 400;

/** Width a header button takes, with its gap. */
const HEADER_BUTTON_WIDTH = 48;
/** Lines of the transcript quote under the canvas while listening. */
const SPEECH_LINES = 3;

/** Stroke start ≈ lift time minus its samples × this (ms); capped for long strokes. */
const SAMPLE_MS = 6;
const STROKE_TIME_CAP_MS = 4000;

/** Writing is read this long after the last change (ms). */
const RECOGNIZE_DELAY_MS = 1500;
/** The strokes are made ready to be stored this long after the last change, in steps with pauses in between (ms). */
const PREPARE_DELAY_MS = 600;
const PREPARE_STEP_MS = 8;
const PREPARE_PAUSE_MS = 16;
/** How long Done may wait for the last writing to be read (ms). */
const SAVE_RECOGNIZE_WAIT_MS = 1200;

const ACTIVE_TOOLS: ActiveTool[] = [...INK_TOOL_ORDER, 'eraser', 'text', 'lasso'];
const isColor = (value: unknown): value is string => typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value);
const isIndex = (value: unknown, count: number): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) < count;

const luminance = (hex: string): number => {
    const value = parseInt(hex.replace('#', ''), 16) || 0;
    const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) => {
        const c = channel / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** WCAG contrast ratio of two #RRGGBB colours (1..21). */
const contrast = (a: string, b: string): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
};

/** Takes what was stored on the device, field by field, ignoring anything malformed. */
const applyStoredPrefs = (saved: StoredDrawingPrefs) => {
    const settings = initialSettings();
    const storedSettings = (saved.settings && typeof saved.settings === 'object' ? saved.settings : {}) as Record<string, any>;
    (Object.keys(settings) as SettingsKey[]).forEach((key) => {
        const item = storedSettings[key];
        if (item && isColor(item.color)) {
            settings[key].color = item.color.toUpperCase();
        }
        if (item && isIndex(item.sizeIndex, 5)) {
            settings[key].sizeIndex = item.sizeIndex;
        }
    });
    rememberedSettings = settings;
    if (ACTIVE_TOOLS.includes(saved.tool as ActiveTool)) {
        rememberedTool = saved.tool as ActiveTool;
    }
    if (INK_TOOL_ORDER.includes(saved.inkTool as InkTool)) {
        rememberedInkTool = saved.inkTool as InkTool;
    } else if (INK_TOOL_ORDER.includes(saved.tool as InkTool)) {
        rememberedInkTool = saved.tool as InkTool;
    }
    const paper = saved.paper as Record<string, unknown> | undefined;
    if (paper && PAPER_PATTERNS.includes(paper.pattern as any) && PAPER_LAYOUTS.includes(paper.layout as any)
        && (paper.color === null || isColor(paper.color))) {
        rememberedPaper = { pattern: paper.pattern as any, layout: paper.layout as any, color: paper.color as string | null };
    }
    if (Array.isArray(saved.recent)) {
        rememberedRecent = saved.recent.filter(isColor).slice(0, 12);
    }
    const eraser = saved.eraser as Record<string, unknown> | undefined;
    if (eraser && isIndex(eraser.sizeIndex, ERASER_SIZES.length) && (eraser.mode === 'partial' || eraser.mode === 'stroke')) {
        rememberedEraser = { sizeIndex: eraser.sizeIndex as number, mode: eraser.mode };
    }
    if (typeof saved.toolsHidden === 'boolean') {
        rememberedToolsHidden = saved.toolsHidden;
    }
    if (typeof saved.snapShapes === 'boolean') {
        rememberedSnapShapes = saved.snapShapes;
    }
};

const persistPrefs = () => saveDrawingPrefs({
    settings: rememberedSettings,
    tool: rememberedTool,
    inkTool: rememberedInkTool,
    paper: rememberedPaper,
    recent: rememberedRecent,
    eraser: rememberedEraser,
    toolsHidden: rememberedToolsHidden,
    snapShapes: rememberedSnapShapes,
});

// Read once when the app loads this screen; an editor that opens before it
// finishes waits for it (see the load effect), so stored choices never lose
// to the defaults.
let prefsLoaded = false;
const prefsReady = loadDrawingPrefs().then((saved) => {
    if (saved) {
        applyStoredPrefs(saved);
    }
    prefsLoaded = true;
});

export const DrawingEditor: React.FC<Props> = ({ visible, document, onSave, onAutosave, onCheckpoint, onDiscard, onClose, onRecordingStart, onRecordingFinish, noteRecordings, getNoteText, onWriteNote, aiOnDeviceOnly, aiNeedsAccount }) => {
    const { t } = useTranslation();
    const { width, height, fontScale } = useWindowDimensions();
    const insets = useSafeAreaInsets();
    const headerWidth = width - insets.left - insets.right;
    const isTablet = isTabletWindow(width, height);
    /**
     * Wide enough for the tools to sit in the header row itself, next to the
     * header's own buttons (share, and record + listen where recording is offered:
     * the listen slot is counted even before there is anything to hear, so the
     * bar does not jump between layouts after the first recording).
     */
    const inlineTools = headerWidth >= 1250 + (onRecordingFinish ? 2 : 0) * HEADER_BUTTON_WIDTH;
    // Close and Done always stay in the header: the other actions move to the row
    // under it when the buttons do not fit (counted, not a fixed width threshold).
    const headerLayout = drawingHeaderLayout({
        width: headerWidth,
        fontScale,
        doneLabel: t('drawing.done', 'Done'),
        inlineTools,
        recording: !!onRecordingFinish,
    });
    const compactDone = !headerLayout.labelDone;
    // A phone shows only what every drawing needs, whole and without scrolling: one pen,
    // eraser, lasso, text and colours. Kinds of pen and thickness open from the pen,
    // everything rare from the ⋯ in the header.
    const phoneToolbar = !isTablet && !inlineTools;
    const settingsInToolRow = !headerLayout.actionsInHeader && !phoneToolbar;
    // A 600–850dp tablet puts the options in a second row instead of cutting the palette off.
    const toolRowSplit = !inlineTools && drawingToolRowLayout({ width: headerWidth, tablet: isTablet }).twoRows;
    const phoneSwatches = phoneSwatchCount(headerWidth);
    const dark = isDarkScheme();
    const colorLabel = useColorLabel();

    // A drawing parked by a theme remount (see parkedDrawing) reopens here with
    // its history; the parent knows nothing of it, so `open` covers both cases.
    const [restored, setRestored] = useState<ParkedDrawing | null>(null);
    const open = visible || !!restored;
    const activeDocument = visible ? document : restored?.document ?? null;

    // The reducer runs here, not in React: stateRef always holds every action
    // dispatched so far, even one React has not rendered yet or never will.
    // A theme switch unmounts the editor right after the canvas hands over the
    // stroke under the pen (see DrawingCanvas), and the parked drawing must
    // include it; useReducer would drop an action sent while unmounting.
    // This counter belongs to a rendered snapshot, never to undo history. Even
    // a stroke added and undone in one React batch must retire its preview.
    const strokeRevisionRef = useRef(0);
    const [{ state, strokeRevision }, setRenderedState] = useState(() => ({ state: initialDrawingState(), strokeRevision: 0 }));
    const stateRef = useRef(state);
    const autosaveSnapshot = useRef<DrawingAutosaveSnapshot | null>(null);
    const originalDocument = useRef<DrawingDocument | null>(null);
    const didAutosave = useRef(false);
    const dispatch = useCallback((action: DrawingAction) => {
        const next = drawingReducer(stateRef.current, action);
        if (next === stateRef.current) return;
        if (action.type === 'addStroke') strokeRevisionRef.current++;
        stateRef.current = next;
        setRenderedState({ state: next, strokeRevision: strokeRevisionRef.current });
    }, []);
    const { strokes, texts, paper } = state.content;
    const [settings, setSettings] = useState<ToolSettings>(() => rememberedSettings || initialSettings());
    const [activeTool, setActiveTool] = useState<ActiveTool>(rememberedTool);
    const [recent, setRecent] = useState<string[]>(rememberedRecent);
    const [eraser, setEraser] = useState<EraserSettings>(rememberedEraser);
    // What is picked now. Several taps can be handled before one render (a busy
    // JS thread), and each has to go on from the one before it.
    const pickedRef = useRef({ tool: activeTool, settings, eraser });
    pickedRef.current = { tool: activeTool, settings, eraser };
    const [toolsHidden, setToolsHidden] = useState(rememberedToolsHidden);
    const [snapShapes, setSnapShapes] = useState(rememberedSnapShapes);
    /** A short tip over the canvas, e.g. how shapes are drawn. */
    const [tip, setTip] = useState<string | null>(null);
    const [selection, setSelection] = useState<Selection>(EMPTY_SELECTION);
    const selectionRef = useRef(selection);
    selectionRef.current = selection;
    const hasSelection = selection.strokes.length > 0 || selection.texts.length > 0 || (selection.images?.length ?? 0) > 0;
    const [popover, setPopover] = useState<'tool' | 'paper' | 'more' | null>(null);
    const [stylusSeen, setStylusSeen] = useState(false);
    const [stylusOnly, setStylusOnly] = useState(false);
    // 0 until the canvas has measured itself (a new drawing takes its width).
    const [docWidth, setDocWidth] = useState(0);
    const [textEdit, setTextEdit] = useState<TextEdit | null>(null);
    const customColorUsed = useRef(false);
    const canvasRef = useRef<DrawingCanvasHandle | null>(null);
    /** What the device last read in the writing (stored with the drawing for search and AI). */
    const recognizedRef = useRef<RecognizedInk | undefined>(undefined);
    /** This drawing's session; `reread` once a handwriting language was picked in it. */
    const reading = useRef({ reread: false });
    const [languagePicks, setLanguagePicks] = useState(0);
    const pickHandwritingLanguage = (choice: string) => {
        const session = reading.current;
        void chooseHandwritingLanguage(choice).then((switched) => {
            // A download that ends after this drawing closed must not reread the next one.
            if (switched && session === reading.current) {
                session.reread = true;
                setLanguagePicks((count) => count + 1);
            }
        });
    };
    const [converting, setConverting] = useState(false);
    /** The drawing's recordings; the one in progress has no path until it is saved. */
    const recordingsRef = useRef<InkRecording[]>([]);
    const [recordingsVersion, setRecordingsVersion] = useState(0);
    /** Index in recordingsRef of the recording in progress. */
    const recordingIndex = useRef(-1);
    /** Recordings still being stored, awaited before the drawing is saved. */
    const recordingsSaving = useRef(new Set<Promise<void>>());
    /** Stores a finished recording in the note and links it to the drawing it was made in. */
    const saveRecordingRef = useRef<(recording: AudioRecording | null, index: number) => void>(() => undefined);
    const recorder = useInkRecorder({
        onStoppedByItself: (recording) => {
            const index = recordingIndex.current;
            recordingIndex.current = -1;
            // Done/Stop may already have taken ownership of this same stop.
            if (index >= 0) saveRecordingRef.current(recording, index);
        },
    });
    const player = useInkPlayer();
    const [listening, setListening] = useState(false);
    /** The moment of the last tapped ink while listening, for its quote. */
    const [moment, setMoment] = useState<InkMoment | null>(null);
    useEffect(() => {
        recognizedRef.current = activeDocument?.recognized;
        reading.current = { reread: false };
        recordingsRef.current = (activeDocument?.recordings || []).slice();
        setRecordingsVersion((v) => v + 1);
        // The editor stays mounted between drawings: each one opens for writing.
        setListening(false);
    }, [activeDocument]);
    // Reads the writing a moment after the pen stops, on the device, so a save
    // already carries the text. Nothing runs where there is no recognizer.
    useEffect(() => {
        if (!open || !recognitionAvailable()) {
            return;
        }
        let cancelled = false;
        const timer = setTimeout(() => {
            const ink = stateRef.current.content.strokes;
            recognizeDrawing(ink, recognizedRef.current, reading.current.reread, () => !cancelled).then((result) => {
                if (!cancelled && result && result.sig === inkSignature(stateRef.current.content.strokes)) {
                    recognizedRef.current = result;
                }
            });
        }, RECOGNIZE_DELAY_MS);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [open, strokes, languagePicks]);
    // Works out in small pieces, while the pen rests, what storing the strokes
    // takes: Done then only puts it together, however large the drawing is.
    useEffect(() => {
        if (!open) {
            return;
        }
        let next = 0;
        const step = () => {
            const ink = stateRef.current.content.strokes;
            next = prepareStrokes(ink, next, PREPARE_STEP_MS);
            if (next < ink.length) {
                timer = setTimeout(step, PREPARE_PAUSE_MS);
            }
        };
        let timer = setTimeout(step, PREPARE_DELAY_MS);
        return () => clearTimeout(timer);
    }, [open, strokes]);
    // The canvas's handle is gone by the time the editor's unmount effect parks
    // the session (refs detach first); its last one still reads the scroll.
    const lastCanvas = useRef<DrawingCanvasHandle | null>(null);
    const attachCanvas = useCallback((handle: DrawingCanvasHandle | null) => {
        canvasRef.current = handle;
        if (handle) {
            lastCanvas.current = handle;
        }
    }, []);
    const canvasAreaRef = useRef<View>(null);
    /** Screen y of the keyboard's top edge while it is open. */
    const [keyboardTop, setKeyboardTop] = useState<number | null>(null);

    // Taken in an effect, not while rendering: the new tree renders before the
    // old one unmounts, and only the old one's cleanup parks the drawing. The
    // content comes back in the same render that opens the canvas, so the
    // editor is never open with an empty sheet (another remount right then
    // would park that).
    useEffect(() => {
        const parked = peekParkedDrawing();
        parkedDrawing = null;
        if (parked) {
            originalDocument.current = parked.originalDocument;
            didAutosave.current = parked.didAutosave;
            autosaveSnapshot.current = parked.autosaveSnapshot;
            dispatch({ type: 'restore', state: parked.state });
            setDocWidth(parked.docWidth);
            setStylusSeen(parked.stylusSeen);
            setStylusOnly(parked.stylusOnly);
            setRestored(parked);
        }
    }, []);

    useEffect(() => {
        const show = Keyboard.addListener('keyboardDidShow', (event) => setKeyboardTop(event.endCoordinates.screenY));
        const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardTop(null));
        return () => {
            show.remove();
            hide.remove();
        };
    }, []);

    useEffect(() => {
        if (!open) {
            return;
        }
        let cancelled = false;
        // A restored session already holds its content (see above).
        const restoring = !visible;
        if (!restoring) {
            autosaveSnapshot.current = null;
        }
        void prefsReady.then(() => {
            if (cancelled) {
                return;
            }
            // The tools come back as they were last used, even after a restart.
            setSettings(rememberedSettings || initialSettings());
            // A drawing opens with a pen in hand: the eraser, lasso or text tool
            // used last made the first stroke do nothing visible.
            setActiveTool(INK_TOOL_ORDER.includes(rememberedTool as InkTool) ? rememberedTool : rememberedInkTool);
            setRecent(rememberedRecent);
            setEraser(rememberedEraser);
            setToolsHidden(rememberedToolsHidden);
            setSnapShapes(rememberedSnapShapes);
            if (restoring) {
                return;
            }
            originalDocument.current = document;
            didAutosave.current = false;
            dispatch({
                type: 'load',
                content: document
                    // A parsed drawing always carries its paper; a new one (no paper
                    // yet) starts on the paper used last.
                    ? { strokes: document.strokes, texts: document.texts || [], paper: document.paper ?? rememberedPaper, images: document.images || [] }
                    : emptyContent(rememberedPaper),
            });
            storedContent.current = stateRef.current.content;
            autosaveSnapshot.current = {
                content: stateRef.current.content,
                pendingText: '',
                recordings: JSON.stringify(recordingsRef.current),
            };
        });
        setPopover(null);
        setTextEdit(null);
        setSelection(EMPTY_SELECTION);
        if (!restoring) {
            setDocWidth(document?.width || 0);
        }
        return () => {
            cancelled = true;
        };
    }, [visible, document, open]);

    useEffect(() => {
        // Before the stored choices are read, the state still holds defaults.
        if (!prefsLoaded || !open) {
            return;
        }
        rememberedSettings = settings;
        rememberedTool = activeTool;
        if (INK_TOOL_ORDER.includes(activeTool as InkTool)) {
            rememberedInkTool = activeTool as InkTool;
        }
        rememberedRecent = recent;
        rememberedEraser = eraser;
        rememberedToolsHidden = toolsHidden;
        rememberedSnapShapes = snapShapes;
        persistPrefs();
    }, [settings, activeTool, recent, eraser, toolsHidden, snapShapes, open]);

    useEffect(() => {
        if (!tip) {
            return;
        }
        const timer = setTimeout(() => setTip(null), 3000);
        return () => clearTimeout(timer);
    }, [tip]);

    const textBoxes = useMemo(() => texts.map(measureText), [texts]);
    const textBoxesRef = useRef(textBoxes);
    textBoxesRef.current = textBoxes;

    // A label typed low on the page would sit under the keyboard: scroll the page
    // up until the field (and a line below it) is visible, as notebook apps do.
    const editingLines = textEdit ? textEdit.value.split('\n').length : 0;
    useEffect(() => {
        if (!textEdit || keyboardTop === null || !canvasAreaRef.current) {
            return;
        }
        canvasAreaRef.current.measureInWindow((_x, areaY) => {
            const lineHeight = (TEXT_SIZES[settings.text.sizeIndex] ?? 18) * INK_TEXT_LINE_HEIGHT * textEdit.scale;
            const fieldBottom = areaY + textEdit.screenY + lineHeight * (editingLines + 1) + 16;
            const overlap = fieldBottom - keyboardTop;
            if (overlap > 0) {
                const applied = canvasRef.current?.panBy(-overlap) ?? 0;
                if (applied) {
                    setTextEdit((edit) => (edit ? { ...edit, screenY: edit.screenY + applied } : edit));
                }
            }
        });
    // Re-check when the keyboard opens, the label grows a line or its size changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [keyboardTop, editingLines, settings.text.sizeIndex, textEdit?.index, textEdit?.x, textEdit?.y]);

    const settingsKey: SettingsKey = activeTool === 'text' ? 'text' : activeTool === 'eraser' || activeTool === 'lasso' ? 'fountain' : activeTool;
    const current = settings[settingsKey];
    const inkTool: InkTool = activeTool === 'text' || activeTool === 'eraser' || activeTool === 'lasso' ? 'fountain' : activeTool;
    const sizes = activeTool === 'text' ? TEXT_SIZES : INK_TOOLS[inkTool].sizes;
    const size = sizes[current.sizeIndex] ?? sizes[1];
    const mode: CanvasMode = listening ? 'listen' : activeTool === 'eraser' ? 'erase' : activeTool === 'text' ? 'text' : activeTool === 'lasso' ? 'select' : 'ink';

    /** The action that stores the label being typed, if any. */
    const textEditAction = useCallback((edit: TextEdit | null): DrawingAction | null => {
        if (!edit) {
            return null;
        }
        const style = { size: TEXT_SIZES[settings.text.sizeIndex] ?? 18, color: settings.text.color };
        return edit.index === null
            ? { type: 'addText', text: { x: edit.x, y: edit.y, text: edit.value, ...style } }
            : { type: 'updateText', index: edit.index, patch: { text: edit.value, ...style } };
    }, [settings.text]);

    const commitTextEdit = useCallback(() => {
        const action = textEditAction(textEdit);
        if (action) {
            dispatch(action);
        }
        setTextEdit(null);
    }, [textEdit, textEditAction]);

    const closePopover = useCallback(() => {
        if (customColorUsed.current) {
            customColorUsed.current = false;
            setRecent((list) => pushRecentColor(list, settings[settingsKey].color));
        }
        setPopover(null);
    }, [settings, settingsKey]);

    /** Written during a recording: remember when, so a tap on it plays that moment. */
    const timedStroke = (stroke: InkStroke): InkStroke => {
        // The stroke is committed as the pen lifts; its start is a little earlier.
        const position = recorder.positionMs();
        return position !== null && recordingIndex.current >= 0
            ? { ...stroke, rec: recordingIndex.current, at: Math.max(0, Math.round(position - Math.min(STROKE_TIME_CAP_MS, (stroke.points.length / 3) * SAMPLE_MS))) }
            : stroke;
    };
    const handleCommit = useCallback((stroke: InkStroke) => {
        dispatch({ type: 'addStroke', stroke: timedStroke(stroke) });
        closePopover();
        return strokeRevisionRef.current;
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [closePopover, recorder.positionMs]);

    const handleErase = useCallback((x: number, y: number, radius: number, path?: number[]) => {
        setSelection(EMPTY_SELECTION);
        dispatch({ type: 'eraseAt', x, y, path, radius, boxes: textBoxes, mode: pickedRef.current.eraser.mode });
    }, [textBoxes]);

    const handleEraseEnd = useCallback(() => dispatch({ type: 'eraseEnd' }), []);
    // A fit changes both the coordinates and the viewport. Track only those
    // history entries so ordinary undo never interrupts a student's scrolling.
    const fitViews = useRef(new WeakMap<DrawingState['content'], CanvasView>());
    // Indices in a selection stop meaning the same items once history moves.
    const handleUndo = useCallback(() => {
        setSelection(EMPTY_SELECTION);
        const before = stateRef.current.content;
        dispatch({ type: 'undo' });
        const saved = fitViews.current.get(before);
        if (saved && stateRef.current.content !== before) canvasRef.current?.restoreView(saved);
    }, []);
    const handleRedo = useCallback(() => {
        setSelection(EMPTY_SELECTION);
        const before = stateRef.current.content;
        dispatch({ type: 'redo' });
        if (stateRef.current.content !== before && fitViews.current.has(stateRef.current.content)) {
            canvasRef.current?.showFirstPage();
        }
    }, []);

    const handleLasso = useCallback((polygon: number[]) => {
        const picked = selectInLasso(stateRef.current.content, textBoxes, polygon);
        setSelection(picked);
        return picked;
    }, [textBoxes]);
    const handleSelectionTransform = useCallback((transform: SelectionTransform) => {
        dispatch({ type: 'transformSelection', selection: selectionRef.current, transform, boxes: textBoxes });
    }, [textBoxes]);
    const duplicateSelection = () => {
        const { strokes: allStrokes, texts: allTexts } = stateRef.current.content;
        const allImages = stateRef.current.content.images || [];
        const copied = {
            strokes: selection.strokes.filter((index) => allStrokes[index]).length,
            texts: selection.texts.filter((index) => allTexts[index]).length,
            images: (selection.images || []).filter((index) => allImages[index]).length,
        };
        dispatch({ type: 'duplicateSelection', selection, dx: 24, dy: 24 });
        // The copies are the last items: they become the selection, ready to be moved.
        setSelection({
            strokes: Array.from({ length: copied.strokes }, (_, i) => allStrokes.length + i),
            texts: Array.from({ length: copied.texts }, (_, i) => allTexts.length + i),
            images: Array.from({ length: copied.images }, (_, i) => allImages.length + i),
        });
    };
    const recordingRequest = useRef(0);
    const startingRecording = useRef<Promise<void> | null>(null);
    const savingDrawing = useRef(false);
    const finishingRecording = useRef(new SingleFlight<void>());
    const startRecording = () => {
        if (!onRecordingFinish || recorder.state !== 'idle' || startingRecording.current || savingDrawing.current || finishingRecording.current.isRunning) return;
        const request = ++recordingRequest.current;
        const pending = (async () => {
            await player.close();
            if (request !== recordingRequest.current) return;
            setListening(false);
            const started = await recorder.start();
            if (request !== recordingRequest.current) {
                if (started) await recorder.cancel();
                return;
            }
            if (started) {
                recordingIndex.current = recordingsRef.current.length;
                recordingsRef.current.push({ path: '', duration: 0 });
                const source = AudioService.inkSource;
                if (source) {
                    void onRecordingStart?.(recordingIndex.current, source).catch((error) => {
                        console.warn('[Drawing] Could not link the recording', error);
                    });
                }
                setRecordingsVersion((v) => v + 1);
                setTip(t('drawing.recordingTip', 'Recording. Later, tap any ink to hear what was said as it was written.'));
            } else {
                appAlert(t('drawing.recordFailedTitle', 'Can’t record'), t('drawing.recordFailed', 'Allow microphone access for Vaulto Note and try again.'));
            }
        })();
        startingRecording.current = pending;
        const clear = () => { if (startingRecording.current === pending) startingRecording.current = null; };
        void pending.then(clear, clear);
    };
    useEffect(() => () => { recordingRequest.current += 1; }, []);
    saveRecordingRef.current = (recording, index) => {
        // The list of the drawing it was made in: a save that ends after another
        // drawing was opened must not write into that one.
        const target = recordingsRef.current;
        const forget = () => {
            // Nothing saved: the ink keeps no times that point nowhere (the encoder drops them).
            if (index >= 0 && recordingsRef.current === target) {
                target[index] = { path: '', duration: 0 };
                setRecordingsVersion((v) => v + 1);
            }
        };
        if (!recording || !onRecordingFinish) {
            forget();
            if (!recording && index >= 0) {
                appAlert(t('voice.finishError'), t('drawing.recordInterrupted', 'Recording interrupted. Reopen the app to check for recoverable audio.'));
            }
            return;
        }
        const saving: Promise<void> = onRecordingFinish(recording).then((path) => {
            if (!path) {
                forget();
            } else if (index >= 0 && recordingsRef.current === target) {
                target[index] = { path, duration: recording.duration };
                setRecordingsVersion((v) => v + 1);
            }
        }).catch(forget).finally(() => {
            recordingsSaving.current.delete(saving);
        });
        recordingsSaving.current.add(saving);
    };
    // A stop includes both closing the recorder and storing the resulting file.
    // Done can be pressed while either step is still in progress.
    const finishRecording = (): Promise<void> => finishingRecording.current.run(async () => {
        const index = recordingIndex.current;
        if (index < 0) {
            await Promise.all([...recordingsSaving.current]);
            return;
        }
        recordingIndex.current = -1;
        saveRecordingRef.current(await recorder.stop(), index);
        await Promise.all([...recordingsSaving.current]);
    });
    // What was said, read only while listening: drawing does not pay for it.
    const spoken = useMemo(
        () => (listening && noteRecordings ? spokenPhrases(recordingsRef.current, noteRecordings) : []),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [listening, noteRecordings, recordingsVersion]
    );
    const showsSpeech = useMemo(() => listening && hasSpokenInk(strokes, spoken), [listening, strokes, spoken]);
    // Derived, so the words appear by themselves if the transcript arrives after the tap.
    const quote = useMemo(() => quoteAt(spoken, moment), [spoken, moment]);
    const playMoment = useCallback(({ rec, at }: InkMoment) => {
        void player.playAt(rec, recordingsRef.current[rec]?.path || '', playFrom(at)).then((played) => {
            if (!played) {
                // Recordings stay on the device they were made on (only a note's first one syncs).
                setTip(t('drawing.listenUnavailable', 'This recording is not on this device'));
            }
        });
    }, [player.playAt, t]);
    const handleListenTap = useCallback((x: number, y: number, radius: number) => {
        const ink = stateRef.current.content.strokes;
        const index = timedStrokeAt(ink, x, y, radius);
        const stroke = ink[index];
        const recording = stroke && stroke.rec !== undefined ? recordingsRef.current[stroke.rec] : undefined;
        if (!stroke || stroke.at === undefined || !recording?.path) {
            setTip(t('drawing.listenMiss', 'Tap ink written during a recording'));
            return;
        }
        const tapped = { rec: stroke.rec as number, at: stroke.at };
        setMoment(tapped);
        // The words appear under the page and the sound plays from there at once.
        playMoment(tapped);
    }, [playMoment, t]);
    const toggleListening = (event?: GestureResponderEvent) => {
        if (listening) {
            setListening(false);
            void player.close();
            canvasRef.current?.applyTool(canvasTool(pickedRef.current.tool), pressTime(event));
            return;
        }
        closePopover();
        setSelection(EMPTY_SELECTION);
        setMoment(null);
        setListening(true);
        canvasRef.current?.applyTool({ mode: 'listen', tool: inkTool, color: current.color, size, blocked: false }, pressTime(event));
        // With a transcript the bar under the page says what a tap does.
        if (!noteRecordings || !hasSpokenInk(strokes, spokenPhrases(recordingsRef.current, noteRecordings))) {
            setTip(t('drawing.listenTip', 'Tap ink to hear that moment'));
        }
    };
    // While a recording plays, ink written after that moment is faint.
    const playbackRec = player.playback?.rec;
    const playbackPosition = player.playback?.positionMs ?? 0;
    const fadedStrokes = useMemo(
        () => (listening && playbackRec !== undefined ? strokesAhead(strokes, playbackRec, playbackPosition) : undefined),
        [listening, strokes, playbackRec, playbackPosition]
    );
    const fadedKey = fadedStrokes ? fadedStrokes.join(',') : '';
    // Same list, same object: the canvas rebuilds the faint layer only when it changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const stableFaded = useMemo(() => fadedStrokes, [fadedKey]);
    const canListen = useMemo(() => hasTimedInk(strokes, recordingsRef.current), [strokes, recordingsVersion]);

    const convertSelectionToText = async () => {
        const picked = selection.strokes;
        const ink = stateRef.current.content.strokes;
        const lines = groupIntoLines(ink, picked);
        if (!lines.length || converting) {
            return;
        }
        setConverting(true);
        try {
            if (!(await ensureModel(true))) {
                appAlert(
                    t('drawing.recognizeUnavailableTitle', 'Can’t read handwriting'),
                    await languageUnsupported()
                        ? t('drawing.recognizeUnsupported', {
                            language: handwritingLanguageName(handwritingTag()),
                            defaultValue: 'This device cannot read handwriting in this language yet: {{language}}. Choose another one in Paper → Handwriting language.',
                        })
                        : t('drawing.recognizeUnavailable', 'The handwriting model for your language could not be downloaded. Check the connection and try again.')
                );
                return;
            }
            const text = await recognizeLines(ink, lines);
            const label = labelForRecognized(ink, lines, text);
            if (!label || stateRef.current.content.strokes !== ink) {
                if (!label) {
                    setTip(t('drawing.recognizeNothing', 'No text found in the selection'));
                }
                return;
            }
            dispatch({ type: 'convertToText', strokes: lines.flatMap((line) => line.strokes), text: label });
            setSelection(EMPTY_SELECTION);
        } catch {
            setTip(t('drawing.recognizeNothing', 'No text found in the selection'));
        } finally {
            setConverting(false);
        }
    };
    const [clipboardFull, setClipboardFull] = useState(() => inkClipboard !== null);
    const copySelection = () => {
        const { strokes: allStrokes, texts: allTexts } = stateRef.current.content;
        inkClipboard = {
            strokes: selection.strokes.filter((index) => allStrokes[index]).map((index) => allStrokes[index]),
            texts: selection.texts.filter((index) => allTexts[index]).map((index) => allTexts[index]),
            images: (selection.images || []).filter((index) => stateRef.current.content.images?.[index]).map((index) => (stateRef.current.content.images || [])[index]),
            from: activeDocument?.id || '',
        };
        setClipboardFull(true);
        setTip(t('drawing.copied', 'Copied. Paste it here or in another drawing with the lasso.'));
    };
    const pasteClipboard = () => {
        const clip = inkClipboard;
        if (!clip) {
            return;
        }
        const { strokes: allStrokes, texts: allTexts } = stateRef.current.content;
        // Into the same drawing: a little apart from the original, as Duplicate does.
        const offset = clip.from === (activeDocument?.id || '') ? 24 : 0;
        const allImages = stateRef.current.content.images || [];
        dispatch({ type: 'paste', strokes: clip.strokes, texts: clip.texts, images: clip.images, dx: offset, dy: offset });
        setSelection({
            strokes: Array.from({ length: clip.strokes.length }, (_, i) => allStrokes.length + i),
            texts: Array.from({ length: clip.texts.length }, (_, i) => allTexts.length + i),
            images: Array.from({ length: clip.images.length }, (_, i) => allImages.length + i),
        });
    };
    const [sharing, setSharing] = useState(false);
    const shareAs = async (kind: 'pdf' | 'png') => {
        setSharing(true);
        try {
            // Let the busy state paint before the (synchronous) render.
            await new Promise((resolve) => setTimeout(resolve, 30));
            await shareDrawing(stateRef.current.content, docWidth || width, kind, t('drawing.share', 'Share drawing'));
        } catch (error) {
            console.warn('[Drawing] Share failed', error);
            appAlert(t('drawing.shareFailedTitle', 'Can’t share the drawing'), t('drawing.shareFailed', 'Please try again.'));
        } finally {
            setSharing(false);
        }
    };
    const [inserting, setInserting] = useState(false);
    /** The top of what is on screen, in document units (new pictures go there). */
    const visibleTop = () => {
        const view = canvasRef.current?.getView();
        const docW = docWidth || width;
        if (!view) {
            return 0;
        }
        return Math.max(0, -view.ty / (Math.min(1, width / docW) * view.zoom));
    };
    const insertPhoto = async () => {
        setInserting(true);
        try {
            const docW = docWidth || width;
            const image = await pickPhoto({ x: docW * 0.25, y: visibleTop() + 40 }, docW * 0.5);
            if (image) {
                const count = stateRef.current.content.images?.length ?? 0;
                dispatch({ type: 'addImages', images: [image] });
                // Picked, ready to be moved or resized.
                selectTool('lasso');
                setSelection({ strokes: [], texts: [], images: [count] });
            }
        } catch (error) {
            console.warn('[Drawing] Photo insert failed', error);
            appAlert(t('drawing.insertFailedTitle', 'Can’t add it'), t('drawing.insertFailed', 'Please try again.'));
        } finally {
            setInserting(false);
        }
    };
    const insertPdf = async () => {
        setInserting(true);
        try {
            const imported = await pickPdf();
            if (!imported || !imported.pages.length) {
                return;
            }
            const content = stateRef.current.content;
            const docW = docWidth || width;
            const bounds = drawingBounds(content.strokes, content.texts, content.images || []);
            const isPages = content.paper.layout !== 'canvas';
            const placed = placePdfPages(imported.pages, {
                pages: isPages,
                docWidth: docW,
                pageHeight: pageHeightOf(docW),
                pitch: pagePitch(docW),
                // After what is already there: an empty drawing starts on its first page.
                // pageCountFor counts a blank page after the content: the PDF starts there.
                firstPage: bounds ? pageCountFor(docW, bounds.maxY) - 1 : 0,
                top: bounds ? bounds.maxY + 40 : 0,
            });
            dispatch({ type: 'addImages', images: placed });
            if (imported.total > imported.pages.length) {
                setTip(t('drawing.pdfLimited', 'Added the first {{count}} pages', { count: PDF_MAX_PAGES }));
            }
        } catch (error) {
            console.warn('[Drawing] PDF import failed', error);
            appAlert(t('drawing.insertFailedTitle', 'Can’t add it'), t('drawing.pdfFailed', 'This PDF could not be opened.'));
        } finally {
            setInserting(false);
        }
    };
    const openInsert = () => {
        closePopover();
        appAlert(t('drawing.insert', 'Insert'), undefined, [
            { text: t('drawing.insertPhoto', 'Photo'), onPress: () => void insertPhoto() },
            ...(pdfImportAvailable() ? [{ text: t('drawing.insertPdf', 'PDF to write on'), onPress: () => void insertPdf() }] : []),
            { text: t('common.cancel', 'Cancel'), style: 'cancel' as const },
        ]);
    };
    const openShare = () => {
        closePopover();
        appAlert(t('drawing.share', 'Share drawing'), undefined, [
            { text: t('drawing.sharePdf', 'PDF document'), onPress: () => void shareAs('pdf') },
            { text: t('drawing.sharePng', 'Image (PNG)'), onPress: () => void shareAs('png') },
            { text: t('common.cancel', 'Cancel'), style: 'cancel' },
        ]);
    };
    const deleteSelection = () => {
        dispatch({ type: 'deleteSelection', selection });
        setSelection(EMPTY_SELECTION);
    };

    const handleTextTap = useCallback((tap: TextTap) => {
        if (textEdit) {
            // The first tap outside the field finishes the label being typed.
            commitTextEdit();
            return;
        }
        closePopover();
        if (tap.index >= 0) {
            const item = texts[tap.index];
            setSettings((prev) => ({
                ...prev,
                text: { color: item.color, sizeIndex: Math.max(0, TEXT_SIZES.indexOf(item.size)) },
            }));
            setTextEdit({
                index: tap.index,
                x: item.x,
                y: item.y,
                screenX: tap.screenX - (tap.x - item.x) * tap.scale,
                screenY: tap.screenY - (tap.y - item.y) * tap.scale,
                scale: tap.scale,
                value: item.text,
            });
            return;
        }
        const textSize = TEXT_SIZES[settings.text.sizeIndex] ?? 18;
        // Put the first line where the finger is, not below it.
        const lift = (textSize * INK_TEXT_LINE_HEIGHT) / 2;
        setTextEdit({
            index: null,
            x: tap.x,
            y: tap.y - lift,
            screenX: tap.screenX,
            screenY: tap.screenY - lift * tap.scale,
            scale: tap.scale,
            value: '',
        });
    }, [textEdit, commitTextEdit, closePopover, texts, settings.text.sizeIndex]);

    const handleTextMove = useCallback((index: number, dx: number, dy: number) => {
        const item = texts[index];
        if (item) {
            dispatch({ type: 'updateText', index, patch: { x: item.x + dx, y: item.y + dy } });
        }
    }, [texts]);

    const handleStylus = useCallback(() => {
        setStylusSeen((seen) => {
            if (!seen) {
                // First pen contact: switch to pen-only drawing (palm rejection).
                setStylusOnly(true);
                markStylusSeenEver();
            }
            return true;
        });
    }, []);

    const handleMeasure = useCallback((canvasWidth: number) => {
        setDocWidth((value) => value || Math.round(canvasWidth));
    }, []);

    /** What the canvas draws with for a tool; mirrors the values derived above, before the re-render lands. */
    const canvasTool = (next: ActiveTool): ToolChange => {
        const nextInk: InkTool = next === 'text' || next === 'eraser' || next === 'lasso' ? 'fountain' : next;
        const nextSizes = next === 'text' ? TEXT_SIZES : INK_TOOLS[nextInk].sizes;
        const picked = pickedRef.current.settings[next === 'text' ? 'text' : nextInk];
        return {
            mode: next === 'eraser' ? 'erase' : next === 'text' ? 'text' : next === 'lasso' ? 'select' : 'ink',
            tool: nextInk,
            color: picked.color,
            size: nextSizes[picked.sizeIndex] ?? nextSizes[1],
        };
    };

    /** `at`: when the finger lifted from the button, for a stroke begun before this ran (see applyTool). */
    const selectTool = (next: ActiveTool, at?: number, keepsPopover = false) => {
        // Nothing covers the canvas any more, as the next render will say.
        const uncovered: ToolChange = keepsPopover ? {} : { blocked: false, inkBlocked: aiOpen };
        if (textEdit) {
            commitTextEdit();
        }
        if (listening) {
            setListening(false);
            void player.close();
        }
        if (next === pickedRef.current.tool && next !== 'eraser' && next !== 'lasso') {
            // (Back from listening: the canvas has to draw again.)
            canvasRef.current?.applyTool({ ...canvasTool(next), ...(popover === 'tool' ? uncovered : {}) }, at);
            if (popover === 'tool') {
                closePopover();
            } else {
                setPopover('tool');
            }
            return;
        }
        closePopover();
        setSelection(EMPTY_SELECTION);
        setActiveTool(next);
        pickedRef.current = { ...pickedRef.current, tool: next };
        canvasRef.current?.applyTool({ ...canvasTool(next), ...uncovered }, at);
    };

    /** A colour or thickness for the tool in hand. */
    const changeSettings = (patch: Partial<ToolSettings[SettingsKey]>, at?: number) => {
        const { tool, settings: before } = pickedRef.current;
        const key: SettingsKey = tool === 'eraser' || tool === 'lasso' ? 'fountain' : tool;
        pickedRef.current = { ...pickedRef.current, settings: { ...before, [key]: { ...before[key], ...patch } } };
        setSettings((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
        const { tool: ink, color, size: thickness } = canvasTool(tool);
        canvasRef.current?.applyTool({ tool: ink, color, size: thickness }, at);
    };

    const changeEraser = (patch: Partial<EraserSettings>, at?: number) => {
        const next = { ...pickedRef.current.eraser, ...patch };
        pickedRef.current = { ...pickedRef.current, eraser: next };
        setEraser((prev) => ({ ...prev, ...patch }));
        canvasRef.current?.applyTool({ eraserRadius: ERASER_SIZES[next.sizeIndex] ?? ERASER_SIZES[1] }, at);
    };

    const toggleStylusOnly = () => {
        const next = !stylusOnly;
        setStylusOnly(next);
        canvasRef.current?.applyTool({ stylusOnly: next });
    };

    const setColor = (color: string, source: 'swatch' | 'custom', at?: number) => {
        if (source === 'custom') {
            customColorUsed.current = true;
        } else {
            setRecent((list) => (INK_COLOR_SET.has(color) ? list : pushRecentColor(list, color)));
        }
        changeSettings({ color }, at);
    };

    const setPaper = (next: PaperStyle) => {
        const sheetWidth = docWidth || width;
        const fit = paper.layout === 'canvas' && next.layout === 'pages'
            && layoutNeedsFit(stateRef.current.content, sheetWidth, textBoxes);
        const apply = () => {
            rememberedPaper = next;
            persistPrefs();
            const previousView = fit && canvasRef.current?.getView();
            dispatch({ type: 'setPaper', paper: next, docWidth: sheetWidth, boxes: textBoxes });
            if (fit) {
                if (previousView) fitViews.current.set(stateRef.current.content, previousView);
                setSelection(EMPTY_SELECTION);
                closePopover();
                canvasRef.current?.showFirstPage();
            }
        };
        if (!fit) {
            apply();
            return;
        }
        appAlert(
            t('drawing.paper.fitTitle', 'Fit the drawing on one page?'),
            t('drawing.paper.fitBody', 'Some content would be cut off. Fit everything on one page, or keep the canvas. You can undo this change.'),
            [
                { text: t('common.cancel', 'Cancel'), style: 'cancel' },
                { text: t('drawing.paper.fitAction', 'Fit on page'), onPress: apply },
            ],
        );
    };

    const currentDocument = (pending: InkStroke[] = []): DrawingDocument => {
        // Include the label still being typed: the reducer is pure, so the final
        // content can be computed right here instead of waiting for a render.
        const action = textEditAction(textEdit);
        const latest = stateRef.current;
        const edited = action ? drawingReducer(latest, action).content : latest.content;
        const content = pending.length ? { ...edited, strokes: [...edited.strokes, ...pending] } : edited;
        // Text read from older ink is not kept for writing that has changed since
        // (it would stay findable after the words were erased).
        const read = recognizedRef.current;
        const recognized = read && read.sig === inkSignature(content.strokes) ? read : undefined;
        const recordings = recordingsRef.current;
        return {
            id: activeDocument?.id || '', width: docWidth || width, pos: activeDocument?.pos, ...content,
            ...(recognized && recognized.text ? { recognized } : {}),
            ...(recordings.length ? { recordings: recordings.slice() } : {}),
        };
    };
    const latestDocument = useRef(currentDocument);
    latestDocument.current = currentDocument;

    // Parks the open session when a colour-scheme change unmounts the editor (the
    // scheme is already switched by then); any other unmount parks nothing.
    const renderedScheme = getColorScheme();
    const parkSession = useRef<() => void>(() => undefined);
    parkSession.current = () => {
        if (!open || getColorScheme() === renderedScheme) {
            return;
        }
        const action = textEditAction(textEdit);
        let view: CanvasView | null = null;
        try {
            view = lastCanvas.current?.getView() ?? null;
        } catch {
            // The UI runtime is already gone: the page opens at the top.
        }
        parkedDrawing = {
            document: currentDocument(),
            originalDocument: originalDocument.current,
            didAutosave: didAutosave.current,
            autosaveSnapshot: autosaveSnapshot.current,
            state: action ? drawingReducer(stateRef.current, action) : stateRef.current,
            docWidth,
            view,
            stylusSeen,
            stylusOnly,
            at: Date.now(),
        };
    };
    // The latest session is wanted at unmount, hence the ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => () => parkSession.current(), []);

    // Checkpoints stay local and encrypted. The timer has a maximum wait so
    // continuous drawing cannot indefinitely postpone a disk write.
    const checkpointRef = useRef<() => void>(() => undefined);
    /** The drawing this session already has a checkpoint of: erasing everything must reach it too. */
    const checkpointedId = useRef<string | null>(null);
    checkpointRef.current = () => {
        const doc = latestDocument.current(canvasRef.current?.getUncommittedInk().map(timedStroke));
        if (!doc.id || (!drawingHasContent(doc) && !drawingHasContent(originalDocument.current ?? { strokes: [], width: 0, id: '' }) && checkpointedId.current !== doc.id)) return;
        checkpointedId.current = doc.id;
        void onCheckpoint(doc, originalDocument.current).catch(error => {
            console.warn('[Drawing] Checkpoint failed', error);
        });
    };
    /** The content the note holds: as opened, or as written on the way to the background. */
    const storedContent = useRef<DrawingState['content'] | null>(null);
    const autosaveRef = useRef(onAutosave);
    autosaveRef.current = onAutosave;
    const checkpointTimer = useRef<ReturnType<typeof createDrawingCheckpointTimer> | null>(null);
    if (!checkpointTimer.current) checkpointTimer.current = createDrawingCheckpointTimer(() => checkpointRef.current());
    useEffect(() => {
        if (open && autosaveSnapshot.current && state.content !== autosaveSnapshot.current.content) {
            autosaveSnapshot.current = { content: state.content, pendingText: '', recordings: '' };
            checkpointTimer.current?.schedule();
        }
    }, [open, state.content]);
    useEffect(() => {
        if (open && textEdit) checkpointTimer.current?.schedule();
    }, [open, textEdit]);
    useEffect(() => {
        if (open) checkpointTimer.current?.schedule();
    }, [open, recordingsVersion]);
    useEffect(() => {
        if (!open) return;
        const flush = () => checkpointTimer.current?.flush();
        const change = AppState.addEventListener('change', next => {
            if (next === 'background' || next === 'inactive') flush();
            // Once per trip to the background the note itself gets the drawing, if
            // it changed: the note is in the list even if the app never comes back.
            // Never to delete: an empty canvas is not a draft.
            if (next === 'background' && stateRef.current.content !== storedContent.current) {
                const doc = latestDocument.current();
                if (!drawingHasContent(doc)) return;
                storedContent.current = stateRef.current.content;
                didAutosave.current = true;
                autosaveRef.current(doc);
            }
        });
        const blur = AppState.addEventListener('blur', flush);
        // A single long stroke may not dispatch a reducer action until pen-up.
        let lastPending = '';
        const live = setInterval(() => {
            const pending = canvasRef.current?.getUncommittedInk() ?? [];
            const signature = pending.map(stroke => {
                const p = stroke.points;
                return [p.length, ...p.slice(-3)].join(',');
            }).join('|');
            if (signature && signature !== lastPending) checkpointTimer.current?.flush();
            lastPending = signature;
        }, 1000);
        return () => {
            clearInterval(live);
            change.remove();
            blur.remove();
            checkpointTimer.current?.cancel();
        };
    }, [open]);

    const handleDone = async () => {
        if (savingDrawing.current) return;
        savingDrawing.current = true;
        // Closing the recording takes a while: the last strokes are safe before it.
        checkpointTimer.current?.flush();
        const request = recordingRequest.current;
        try {
            if (startingRecording.current) await startingRecording.current;
            if (request !== recordingRequest.current) return;
            await finishRecording();
            await Promise.all([...recordingsSaving.current]);
            await player.close();
            setListening(false);
            // Writing added in the last moment is read before saving (briefly; a
            // missing model or a slow read never holds the save up for long).
            const ink = stateRef.current.content.strokes;
            const { reread } = reading.current;
            if (recognitionAvailable() && !isCurrentReading(recognizedRef.current, inkSignature(ink), reread ? handwritingTag() : undefined)) {
                const result = await Promise.race([
                    recognizeDrawing(ink, recognizedRef.current, reread),
                    new Promise<null>((resolve) => setTimeout(() => resolve(null), SAVE_RECOGNIZE_WAIT_MS)),
                ]);
                if (result) {
                    recognizedRef.current = result;
                }
            }
            if (request !== recordingRequest.current) return;
            // Do not wait for unmount to catch up with a last pen lift.
            const doc = currentDocument(canvasRef.current?.getUncommittedInk());
            checkpointTimer.current?.cancel();
            // Queue the final pen-up snapshot before the note save and cleanup.
            void onCheckpoint(doc, originalDocument.current).catch(error => {
                console.warn('[Drawing] Final checkpoint failed', error);
            });
            if (onSave(doc) === false) return;
            setRestored(null);
        } finally {
            savingDrawing.current = false;
        }
    };

    const closeEditor = () => {
        checkpointTimer.current?.cancel();
        const id = activeDocument?.id;
        if (id) onDiscard(id);
        // Background saves are recovery points. Discarding the editing session
        // also restores the drawing that was in the note when it was opened.
        if (didAutosave.current) {
            didAutosave.current = false;
            const original = originalDocument.current;
            if (original) {
                onAutosave(original);
            }
        }
        // A recording still running was asked about (handleClose); a finished
        // one is already in the note (its audio card stays).
        recordingRequest.current += 1;
        // A manual stop already owns the file and is saving it to the note.
        if (!finishingRecording.current.isRunning) void recorder.cancel();
        if (recordingIndex.current >= 0) {
            recordingsRef.current.splice(recordingIndex.current, 1);
            recordingIndex.current = -1;
        }
        void player.close();
        setListening(false);
        setRestored(null);
        onClose();
    };


    const hasChanges = () => {
        const latest = stateRef.current;
        const action = textEditAction(textEdit);
        return latest.undo.length > 0 || !!action && drawingReducer(latest, action).content !== latest.content;
    };

    /** Running, or being closed at its limit, and not yet on its way into the note. */
    const recordingAtRisk = () => recordingIndex.current >= 0;

    /** A recording can be a whole lecture: never deleted by closing the canvas without a word. */
    const askAboutRecording = (then: () => void) => {
        appAlert(
            t('voice.exitTitle', 'Keep this recording?'),
            t('voice.exitDesc', 'Going back would delete what you have recorded.'),
            [
                { text: t('voice.continueRecording', 'Continue recording'), style: 'cancel' },
                {
                    text: t('common.delete'),
                    style: 'destructive',
                    onPress: () => {
                        const index = recordingIndex.current;
                        // Reached its limit behind the question: saved already.
                        if (index >= 0) {
                            recordingIndex.current = -1;
                            void recorder.cancel();
                            // The ink keeps no times that point nowhere (as in saveRecordingRef).
                            recordingsRef.current[index] = { path: '', duration: 0 };
                            setRecordingsVersion((v) => v + 1);
                        }
                        then();
                    },
                },
                { text: t('voice.saveRecording', 'Save'), onPress: () => { void finishRecording().then(then); } },
            ],
            // Dismissing the question keeps recording.
            { cancelable: true }
        );
    };

    const handleClose = () => {
        if (recordingAtRisk()) {
            askAboutRecording(closeDrawing);
            return;
        }
        closeDrawing();
    };

    const closeDrawing = () => {
        if (!hasChanges()) {
            closeEditor();
            return;
        }
        appAlert(
            t('drawing.discardTitle', 'Discard changes?'),
            t('drawing.discardBody', 'Your changes to this drawing will be lost.'),
            [
                { text: t('drawing.keepEditing', 'Keep editing'), style: 'cancel' },
                { text: t('drawing.discard', 'Discard'), style: 'destructive', onPress: closeEditor },
            ]
        );
    };

    // A hardware Escape key makes Android cancel the Modal's window itself,
    // without the onRequestClose that Back sends: the canvas would vanish while
    // React still thinks it is open. The only trace is the app's own window
    // getting focus back and keeping it (a window shown on top takes it away
    // again within moments). Then the canvas is shown again in a fresh window
    // and closing goes the usual way, through "Discard changes?" when needed.
    // Focus changes before our window is up (opening, a theme remount) say nothing.
    const [modalKey, setModalKey] = useState(0);
    const windowShown = useRef(false);
    const askOnShow = useRef(false);
    const windowLost = useRef<() => void>(() => undefined);
    windowLost.current = () => {
        if (!windowShown.current) {
            return;
        }
        windowShown.current = false;
        if (!hasChanges() && !recordingAtRisk()) {
            closeEditor();
            return;
        }
        // Asked once the new window is up, so the dialog opens above it.
        askOnShow.current = true;
        setModalKey((key) => key + 1);
    };
    const closeRef = useRef(handleClose);
    closeRef.current = handleClose;
    const handleShow = useCallback(() => {
        windowShown.current = true;
        // The modal is its own window on Android and its status bar icons do not
        // follow the app's theme: set them now that the window exists (StatusBar
        // styles every open window). The app's <StatusBar> skips unchanged values.
        StatusBar.setBarStyle(isDarkScheme() ? 'light-content' : 'dark-content');
        if (askOnShow.current) {
            askOnShow.current = false;
            closeRef.current();
        }
    }, []);
    useEffect(() => {
        if (!open || Platform.OS !== 'android') {
            windowShown.current = false;
            return;
        }
        let timer: ReturnType<typeof setTimeout> | null = null;
        const cancel = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        };
        const focus = AppState.addEventListener('focus', () => {
            cancel();
            if (!windowShown.current) {
                return;
            }
            timer = setTimeout(() => {
                timer = null;
                windowLost.current();
            }, LOST_WINDOW_MS);
        });
        const blur = AppState.addEventListener('blur', cancel);
        return () => {
            cancel();
            focus.remove();
            blur.remove();
        };
    }, [open]);

    const editingTextSize = TEXT_SIZES[settings.text.sizeIndex] ?? 18;
    // The canvas shows ink inverted in dark mode on the theme paper: the toolbar
    // shows each colour the same way, so black reads as the white it draws. A
    // highlighter keeps its own colour there (see invertsInDark).
    const shownAs = useCallback((value: string, tool: string) => (
        dark && !paper.color && invertsInDark(tool) ? invertedInkColor(value) : value
    ), [dark, paper.color]);
    const shown = useCallback((value: string) => shownAs(value, settingsKey), [shownAs, settingsKey]);
    // A colour as dark (or as light) as the bar behind it would vanish there, as
    // black does on a coloured sheet in dark mode: such a swatch gets a clear ring.
    const barColor = inlineTools ? colors.background : colors.surface;
    const outlineOf = (value: string, tool: string = settingsKey) => (contrast(shownAs(value, tool), barColor) < 1.6 ? colors.textSecondary : colors.border);
    const quickBase = isDarkPaper(paper.color) ? QUICK_COLORS_DARK_PAPER : QUICK_COLORS;

    // Swatches always at hand in the bar, each in a fixed place (a colour picked
    // from the full palette takes the last one); the palette opens from the button after them.
    const quickColors = quickBase.includes(current.color) ? quickBase : [...quickBase.slice(0, -1), current.color];

    // Fewer on a phone: the colour in hand is always among them, the rest are in the palette.
    const phoneColors = quickColors.indexOf(current.color) < phoneSwatches
        ? quickColors.slice(0, phoneSwatches)
        : [...quickColors.slice(0, phoneSwatches - 1), current.color];
    // The one pen of the phone's row: the pen in hand, else the last one used.
    const lastPenRef = useRef<InkTool>(rememberedInkTool);
    if (INK_TOOL_ORDER.includes(activeTool as InkTool)) lastPenRef.current = activeTool as InkTool;

    const penButton = (inkToolOption: InkTool, onPress = (event?: GestureResponderEvent) => selectTool(inkToolOption, pressTime(event))) => {
                const active = activeTool === inkToolOption;
                return (
                    <TouchableOpacity
                        key={inkToolOption}
                        onPress={onPress}
                        style={[styles.toolButton, active && styles.toolButtonActive]}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={t(`drawing.tool.${inkToolOption}`, inkToolOption)}
                    >
                        <MaterialCommunityIcons name={TOOL_ICONS[inkToolOption]} size={22} color={active ? colors.primary : colors.textSecondary} />
                        <View style={[styles.toolInk, { backgroundColor: shownAs(settings[inkToolOption].color, inkToolOption), borderColor: outlineOf(settings[inkToolOption].color, inkToolOption) }]} />
                    </TouchableOpacity>
                );
    };
    const textButton = (
            <TouchableOpacity
                onPress={(event) => selectTool('text', pressTime(event))}
                style={[styles.toolButton, activeTool === 'text' && styles.toolButtonActive]}
                accessibilityRole="button"
                accessibilityState={{ selected: activeTool === 'text' }}
                accessibilityLabel={t('drawing.tool.text', 'Text')}
            >
                <MaterialCommunityIcons name="format-text" size={22} color={activeTool === 'text' ? colors.primary : colors.textSecondary} />
                <View style={[styles.toolInk, { backgroundColor: shownAs(settings.text.color, 'text'), borderColor: outlineOf(settings.text.color, 'text') }]} />
            </TouchableOpacity>
    );
    const eraserAndLassoButtons = (
        <>
            <TouchableOpacity
                onPress={(event) => selectTool('eraser', pressTime(event))}
                style={[styles.toolButton, activeTool === 'eraser' && styles.toolButtonActive]}
                accessibilityRole="button"
                accessibilityState={{ selected: activeTool === 'eraser' }}
                accessibilityLabel={t('drawing.eraser', 'Eraser')}
            >
                <MaterialCommunityIcons name="eraser" size={22} color={activeTool === 'eraser' ? colors.primary : colors.textSecondary} />
            </TouchableOpacity>
            <TouchableOpacity
                onPress={(event) => selectTool('lasso', pressTime(event))}
                style={[styles.toolButton, activeTool === 'lasso' && styles.toolButtonActive]}
                accessibilityRole="button"
                accessibilityState={{ selected: activeTool === 'lasso' }}
                accessibilityLabel={t('drawing.tool.lasso', 'Lasso')}
            >
                <MaterialCommunityIcons name="lasso" size={22} color={activeTool === 'lasso' ? colors.primary : colors.textSecondary} />
            </TouchableOpacity>
        </>
    );
    const toggleShapes = () => {
        const next = !snapShapes;
        setSnapShapes(next);
        canvasRef.current?.applyTool({ snapShapes: next });
        setTip(next ? t('drawing.shapesOn', 'Draw a shape and hold the pen still to straighten it') : t('drawing.shapesOff', 'Shapes stay as drawn'));
    };
    const toolButtons = (
        <>
            {INK_TOOL_ORDER.map((tool) => penButton(tool))}
            {textButton}
            {eraserAndLassoButtons}
            {/* A setting, not a tool: set apart, and no tool's highlight, so it is
                never read as a second tool in hand. The icon's colour says on/off. */}
            <View style={styles.paletteDivider} />
            <TouchableOpacity
                onPress={toggleShapes}
                style={styles.toolButton}
                accessibilityRole="switch"
                accessibilityState={{ checked: snapShapes }}
                accessibilityLabel={t('drawing.shapes', 'Shapes')}
            >
                <MaterialCommunityIcons name="shape-outline" size={22} color={snapShapes ? colors.primary : colors.textSecondary} />
            </TouchableOpacity>
        </>
    );

    // Thickness of the active tool, right in the bar: one tap, no menu.
    const sizeButtons = activeTool === 'eraser'
        ? ERASER_SIZES.map((value, index) => {
            const active = index === eraser.sizeIndex;
            return (
                <TouchableOpacity
                    key={value}
                    onPress={(event) => changeEraser({ sizeIndex: index }, pressTime(event))}
                    style={[styles.sizeButton, active && styles.toolButtonActive]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={`${t('drawing.size', 'Size')} ${index + 1}`}
                >
                    <View style={{ width: 6 + index * 7, height: 6 + index * 7, borderRadius: 12, borderWidth: 1.5, borderColor: active ? colors.primary : colors.textSecondary }} />
                </TouchableOpacity>
            );
        })
        : sizes.map((value, index) => {
            const active = index === current.sizeIndex;
            const dot = 4 + (14 * index) / (sizes.length - 1);
            return (
                <TouchableOpacity
                    key={value}
                    onPress={(event) => changeSettings({ sizeIndex: index }, pressTime(event))}
                    style={[styles.sizeButton, active && styles.toolButtonActive]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={`${t('drawing.size', 'Size')} ${index + 1}`}
                >
                    {activeTool === 'text' ? (
                        <Text style={{ fontSize: 10 + index * 3, color: active ? colors.primary : colors.textSecondary, fontWeight: '700' }}>A</Text>
                    ) : (
                        <View
                            style={{
                                width: dot,
                                height: dot,
                                borderRadius: 10,
                                backgroundColor: shown(current.color),
                                borderWidth: 1,
                                borderColor: outlineOf(current.color),
                                opacity: INK_TOOLS[inkTool].opacity < 1 ? 0.6 : 1,
                            }}
                        />
                    )}
                </TouchableOpacity>
            );
        });

    // The eraser has no colour; its two ways of erasing take the swatches' place.
    const colorButtons = activeTool === 'eraser'
        ? (['partial', 'stroke'] as EraseMode[]).map((value) => {
            const active = eraser.mode === value;
            return (
                <TouchableOpacity
                    key={value}
                    onPress={(event) => changeEraser({ mode: value }, pressTime(event))}
                    style={[styles.modeButton, active && styles.toolButtonActive]}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: active }}
                >
                    <MaterialCommunityIcons name={value === 'partial' ? 'eraser' : 'gesture'} size={18} color={active ? colors.primary : colors.textSecondary} />
                    <Text style={[styles.modeText, { color: active ? colors.primary : colors.textSecondary }]} numberOfLines={1}>
                        {value === 'partial' ? t('drawing.erasePartial', 'Erase part') : t('drawing.eraseStroke', 'Whole stroke')}
                    </Text>
                </TouchableOpacity>
            );
        })
        : (
            <>
                {(phoneToolbar ? phoneColors : quickColors).map((value) => {
                    const active = value === current.color;
                    return (
                        <TouchableOpacity
                            key={value}
                            onPress={(event) => setColor(value, 'swatch', pressTime(event))}
                            style={styles.swatchButton}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            accessibilityLabel={colorLabel(value)}
                        >
                            <View style={[styles.swatch, { backgroundColor: shown(value), borderColor: outlineOf(value) }, active && { borderColor: colors.primary, borderWidth: 2.5 }]} />
                        </TouchableOpacity>
                    );
                })}
                <TouchableOpacity
                    onPress={() => setPopover((open) => (open === 'tool' ? null : 'tool'))}
                    style={[styles.swatchButton, popover === 'tool' && styles.toolButtonActive]}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: popover === 'tool' }}
                    accessibilityLabel={t('drawing.color.palette', 'Palette')}
                >
                    <MaterialCommunityIcons name="palette-outline" size={22} color={popover === 'tool' ? colors.primary : colors.textSecondary} />
                </TouchableOpacity>
            </>
        );

    // With the lasso the swatches recolour what is selected.
    const recolorButtons = quickBase.map((value) => (
        <TouchableOpacity
            key={value}
            onPress={() => dispatch({ type: 'recolorSelection', selection, color: value })}
            disabled={!hasSelection}
            style={[styles.swatchButton, !hasSelection && styles.disabled]}
            accessibilityRole="button"
            accessibilityLabel={colorLabel(value)}
        >
            <View style={[styles.swatch, { backgroundColor: shown(value), borderColor: outlineOf(value) }]} />
        </TouchableOpacity>
    ));

    // The drawing assistant: one panel, any request in the user's words.
    const [aiOpen, setAiOpen] = useState(false);
    const [aiSide, setAiSide] = useState<'left' | 'right'>('right');
    const modelRequiredText = aiNeedsAccount
        ? t('drawing.ai.needsAccount', 'Sign in to use AI on drawings. Without an account it works only with a model downloaded in Settings.')
        : isOnDeviceAIOnly()
            ? t('vaultoAI.modelMissing', 'Vaulto AI works right on this device. It needs one download first.')
            : t('drawing.ai.needsModel', 'This note stays on the device, so AI runs here too. Download the on-device model in Settings.');
    const [aiInset, setAiInset] = useState(0);
    const assistant = useInkAssistant({
        stateRef,
        dispatch,
        selectionRef,
        clearSelection: () => setSelection(EMPTY_SELECTION),
        textBoxesRef,
        canvasRef,
        docWidth: docWidth || width,
        fallbackColor: settings.fountain.color,
        getNoteText,
        onWriteNote,
        onDeviceOnly: aiOnDeviceOnly,
        labels: {
            done: t('drawing.ai.done', 'Done.'),
            noted: t('drawing.ai.noted', 'Added to the note.'),
            failed: (error) => {
                // On the device without a downloaded model: say what to do, not the engine's error.
                // The limit sheet tells the rest (reset date, Pro).
                if (error instanceof UsageLimitError) return t('aux.aiLimitTitle', 'AI limit reached');
                const message = error instanceof Error ? error.message : String(error ?? '');
                if (/not downloaded/i.test(message)) {
                    return modelRequiredText;
                }
                return getErrorMessage(error, t('drawing.ai.failed', 'Could not get an answer. Try again.'));
            },
        },
    });
    const resetAssistant = assistant.reset;
    useEffect(() => {
        // Each drawing starts its own conversation.
        setAiOpen(false);
        resetAssistant();
    }, [activeDocument, resetAssistant]);
    // The panel sits on the keyboard while it is open.
    useEffect(() => {
        if (!aiOpen || keyboardTop === null || !canvasAreaRef.current) {
            setAiInset(0);
            return;
        }
        canvasAreaRef.current.measureInWindow((_x, areaY, _w, areaH) => {
            setAiInset(Math.max(0, areaY + areaH - keyboardTop));
        });
    }, [aiOpen, keyboardTop]);
    const openAssistant = () => {
        closePopover();
        setListening(false);
        setAiSide(inkPanelSide(
            selectionArea(stateRef.current.content, textBoxesRef.current, selectionRef.current),
            canvasRef.current?.getVisibleArea(),
        ));
        setAiRoute(null);
        setAiOpen(true);
        dismissAiHint();
    };

    // Once, on the first drawing where the assistant can change the page: how
    // to use it. Without this the ✨ button is easy to miss entirely.
    const [aiHint, setAiHint] = useState(false);
    useEffect(() => {
        if (!open || aiOnDeviceOnly) return;
        let cancelled = false;
        // Not when the phone's own model answers (device-only AI): it cannot tidy up the page.
        void Promise.all([getInkAiHintSeen(), isOnDeviceAI().catch(() => true)]).then(([seen, local]) => {
            if (!cancelled && !seen && !local) setAiHint(true);
        });
        return () => {
            cancelled = true;
        };
    }, [open, aiOnDeviceOnly]);
    const dismissAiHint = () => {
        if (!aiHint) return;
        setAiHint(false);
        void setInkAiHintSeen();
    };

    // The phone's own model reads the handwriting but cannot change the page;
    // the panel says so instead of quietly not drawing.
    // Check availability before opening the microphone. A guest without a
    // local model should see setup instructions before speaking or typing.
    const [aiRoute, setAiRoute] = useState<'remote' | 'local' | 'missing' | null>(null);
    useEffect(() => {
        if (!open || !aiOpen) return;
        let cancelled = false;
        void (async () => {
            const local = aiOnDeviceOnly || await isOnDeviceAI().catch(() => true);
            const model = local ? await getLocalLLMModelStatus().catch(() => null) : null;
            if (!cancelled) setAiRoute(!local ? 'remote' : model?.isDownloaded === false ? 'missing' : 'local');
        })();
        return () => {
            cancelled = true;
        };
    }, [open, aiOpen, aiOnDeviceOnly]);

    const recordButton = onRecordingFinish && (
                <TouchableOpacity
                    onPress={recorder.state === 'recording' ? finishRecording : startRecording}
                    disabled={recorder.state === 'starting' || recorder.state === 'stopping'}
                    style={[styles.headerButton, recorder.state === 'recording' && styles.recordingButton]}
                    accessibilityRole="button"
                    accessibilityLabel={recorder.state === 'recording'
                        ? t('drawing.stopRecording', 'Stop recording')
                        : t('drawing.record', 'Record while writing')}
                >
                    {recorder.state === 'recording' ? (
                        <View style={styles.recordingInner}>
                            <View style={[styles.recordingDot, { backgroundColor: colors.error }]} />
                            <Text style={[styles.recordingClock, { color: colors.error }]}>{clock(recorder.elapsedMs)}</Text>
                        </View>
                    ) : (
                        <MaterialCommunityIcons name="microphone-outline" size={22} color={colors.textSecondary} />
                    )}
                </TouchableOpacity>
            );

    const inputAndPaperButtons = (
        <>
            {stylusSeen && (
                <TouchableOpacity
                    onPress={toggleStylusOnly}
                    style={[styles.headerButton, !stylusOnly && styles.toolButtonActive]}
                    accessibilityRole="switch"
                    accessibilityState={{ checked: !stylusOnly }}
                    accessibilityLabel={t('drawing.fingerDrawing', 'Draw with finger')}
                >
                    <MaterialCommunityIcons name={stylusOnly ? 'hand-back-right-off' : 'hand-back-right'} size={22} color={stylusOnly ? colors.textSecondary : colors.primary} />
                </TouchableOpacity>
            )}
            {recordButton}
            {canListen && recorder.state === 'idle' && (
                <TouchableOpacity
                    onPress={toggleListening}
                    style={[styles.headerButton, listening && styles.toolButtonActive]}
                    accessibilityRole="switch"
                    accessibilityState={{ checked: listening }}
                    accessibilityLabel={t('drawing.listen', 'Listen to the ink')}
                >
                    <MaterialCommunityIcons name="headphones" size={22} color={listening ? colors.primary : colors.textSecondary} />
                </TouchableOpacity>
            )}
            {/* Its place is kept, so the tools do not shift when the first pen touch adds it. */}
            {!stylusSeen && inlineTools && <View style={styles.headerButton} />}
            <TouchableOpacity
                onPress={openInsert}
                disabled={inserting}
                style={[styles.headerButton, inserting && { opacity: 0.4 }]}
                accessibilityRole="button"
                accessibilityState={{ busy: inserting }}
                accessibilityLabel={t('drawing.insert', 'Insert')}
            >
                <MaterialCommunityIcons name="image-plus" size={22} color={colors.textSecondary} />
            </TouchableOpacity>
            <TouchableOpacity
                onPress={openShare}
                disabled={sharing}
                style={[styles.headerButton, sharing && { opacity: 0.4 }]}
                accessibilityRole="button"
                accessibilityState={{ busy: sharing }}
                accessibilityLabel={t('drawing.share', 'Share drawing')}
            >
                <MaterialCommunityIcons name="export-variant" size={22} color={colors.textSecondary} />
            </TouchableOpacity>
            <TouchableOpacity
                onPress={() => (popover === 'paper' ? closePopover() : setPopover('paper'))}
                style={[styles.headerButton, popover === 'paper' && styles.toolButtonActive]}
                accessibilityRole="button"
                accessibilityState={{ expanded: popover === 'paper' }}
                accessibilityLabel={t('drawing.paper.title', 'Paper')}
            >
                <MaterialCommunityIcons name="notebook-outline" size={22} color={popover === 'paper' ? colors.primary : colors.textSecondary} />
            </TouchableOpacity>
        </>
    );

    // The active tool's options: what the lasso's swatches recolour, or thickness and colour.
    const toolOptions = activeTool === 'lasso'
        ? recolorButtons
        : (
            <>
                {sizeButtons}
                <View style={styles.paletteDivider} />
                {colorButtons}
            </>
        );
    const toolBarContent = (
        <>
            {toolButtons}
            <View style={styles.paletteDivider} />
            {toolOptions}
        </>
    );

    // The tool's colours only: thickness is in the panel the pen opens. The eraser and
    // the lasso keep their own options, which have no panel.
    const phoneToolBar = (
        <>
            {penButton(lastPenRef.current)}
            {eraserAndLassoButtons}
            {textButton}
            <View style={styles.paletteDivider} />
            {activeTool === 'eraser' || activeTool === 'lasso' ? toolOptions : colorButtons}
        </>
    );
    const moreRow = (icon: keyof typeof MaterialCommunityIcons.glyphMap, label: string, onPress: () => void, checked?: boolean, disabled = false) => (
        <TouchableOpacity
            key={label}
            onPress={() => {
                closePopover();
                onPress();
            }}
            disabled={disabled}
            style={[styles.moreRow, disabled && styles.disabled]}
            accessibilityRole={checked === undefined ? 'button' : 'switch'}
            accessibilityState={checked === undefined ? { disabled } : { checked, disabled }}
        >
            <MaterialCommunityIcons name={icon} size={22} color={checked ? colors.primary : colors.textSecondary} />
            <Text style={[styles.moreText, { color: colors.text }]}>{label}</Text>
            {checked && <MaterialIcons name="check" size={20} color={colors.primary} />}
        </TouchableOpacity>
    );
    const morePanel = (
        <View>
            {onRecordingFinish && moreRow('microphone-outline', t('drawing.record', 'Record while writing'), () => void startRecording(), undefined, recorder.state !== 'idle')}
            {canListen && recorder.state === 'idle' && moreRow('headphones', t('drawing.listen', 'Listen to the ink'), () => void toggleListening(), listening)}
            {moreRow('image-plus', t('drawing.insert', 'Insert'), openInsert, undefined, inserting)}
            {moreRow('export-variant', t('drawing.share', 'Share drawing'), openShare, undefined, sharing)}
            {moreRow('notebook-outline', t('drawing.paper.title', 'Paper'), () => setPopover('paper'))}
            {moreRow('shape-outline', t('drawing.shapes', 'Shapes'), toggleShapes, snapShapes)}
            {stylusSeen && moreRow('hand-back-right', t('drawing.fingerDrawing', 'Draw with finger'), toggleStylusOnly, !stylusOnly)}
            {moreRow('chevron-up', t('drawing.showTools', 'Show tools'), () => setToolsHidden((value) => !value), !toolsHidden)}
        </View>
    );

    const playerBar = listening && (
        <View style={styles.selectionBar}>
            <TouchableOpacity
                onPress={() => void player.toggle()}
                disabled={!player.playback || player.playback.loading}
                style={styles.selectionButton}
                accessibilityRole="button"
                accessibilityLabel={player.playback?.playing ? t('a11y.pause', 'Pause') : t('a11y.play', 'Play')}
            >
                <MaterialCommunityIcons
                    name={player.playback?.playing ? 'pause' : 'play'}
                    size={22}
                    color={player.playback && !player.playback.loading ? colors.text : colors.textSecondary}
                />
                <Text style={[styles.selectionText, { color: colors.textSecondary, fontVariant: ['tabular-nums'] }]}>
                    {player.playback
                        ? `${clock(player.playback.positionMs)} / ${clock(player.playback.durationMs)}`
                        : showsSpeech ? clock(moment?.at ?? 0) : t('drawing.listenTip', 'Tap ink to hear that moment')}
                </Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={toggleListening} style={styles.selectionButton} accessibilityRole="button" accessibilityLabel={t('drawing.listenDone', 'Stop listening')}>
                <MaterialCommunityIcons name="close" size={20} color={colors.textSecondary} />
            </TouchableOpacity>
        </View>
    );

    // Under the canvas, not over it, and there from the start of listening at a
    // fixed height: a tap never covers or moves the ink.
    const speechBar = showsSpeech && (
        <View style={[styles.speechBar, { borderTopColor: colors.border }]}>
            <View style={[styles.speechQuote, { minHeight: SPEECH_LINES * 20 * fontScale }]} accessibilityLiveRegion="polite">
                <Text style={[styles.speechText, { color: quote ? colors.text : colors.textSecondary }]} numberOfLines={SPEECH_LINES}>
                    {quote
                        ? t('drawing.speechQuote', '“{{quote}}”', { quote })
                        : moment
                            ? t('drawing.speechNone', 'No text for this moment')
                            : t('drawing.speechTip', 'Tap ink to see what was being said')}
                </Text>
            </View>
            <TouchableOpacity
                onPress={() => moment && playMoment(moment)}
                disabled={!moment}
                style={[styles.selectionButton, !moment && styles.disabled]}
                accessibilityRole="button"
                accessibilityState={{ disabled: !moment }}
                accessibilityLabel={t('drawing.listenFromHere', 'Listen from here')}
            >
                <MaterialCommunityIcons name="play-circle-outline" size={24} color={colors.primary} />
                {isTablet && <Text style={[styles.selectionText, { color: colors.primary }]}>{t('drawing.listenFromHere', 'Listen from here')}</Text>}
            </TouchableOpacity>
        </View>
    );

    const pasteBar = !hasSelection && !listening && activeTool === 'lasso' && clipboardFull && (
        <View style={styles.selectionBar}>
            <TouchableOpacity onPress={pasteClipboard} style={styles.selectionButton} accessibilityRole="button" accessibilityLabel={t('drawing.paste', 'Paste')}>
                <MaterialCommunityIcons name="content-paste" size={20} color={colors.text} />
                <Text style={[styles.selectionText, { color: colors.text }]}>{t('drawing.paste', 'Paste')}</Text>
            </TouchableOpacity>
        </View>
    );

    const selectionBar = hasSelection && (
        <View style={styles.selectionBar}>
            <TouchableOpacity onPress={copySelection} style={styles.selectionButton} accessibilityRole="button" accessibilityLabel={t('drawing.copy', 'Copy')}>
                <MaterialCommunityIcons name="clipboard-outline" size={20} color={colors.text} />
            </TouchableOpacity>
            <TouchableOpacity onPress={duplicateSelection} style={styles.selectionButton} accessibilityRole="button" accessibilityLabel={t('drawing.duplicate', 'Duplicate')}>
                <MaterialCommunityIcons name="content-copy" size={20} color={colors.text} />
                <Text style={[styles.selectionText, { color: colors.text }]}>{t('drawing.duplicate', 'Duplicate')}</Text>
            </TouchableOpacity>
            {recognitionAvailable() && selection.strokes.length > 0 && (
                <TouchableOpacity
                    onPress={convertSelectionToText}
                    disabled={converting}
                    style={[styles.selectionButton, converting && { opacity: 0.5 }]}
                    accessibilityRole="button"
                    accessibilityLabel={t('drawing.toText', 'To text')}
                    accessibilityState={{ busy: converting }}
                >
                    <MaterialCommunityIcons name="format-text-variant-outline" size={20} color={colors.text} />
                    <Text style={[styles.selectionText, { color: colors.text }]}>{t('drawing.toText', 'To text')}</Text>
                </TouchableOpacity>
            )}
            <TouchableOpacity onPress={deleteSelection} style={styles.selectionButton} accessibilityRole="button" accessibilityLabel={t('drawing.delete', 'Delete')}>
                <MaterialCommunityIcons name="delete-outline" size={20} color={colors.error} />
                <Text style={[styles.selectionText, { color: colors.error }]}>{t('drawing.delete', 'Delete')}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => setSelection(EMPTY_SELECTION)} style={styles.selectionButton} accessibilityRole="button" accessibilityLabel={t('drawing.deselect', 'Deselect')}>
                <MaterialCommunityIcons name="close" size={20} color={colors.textSecondary} />
            </TouchableOpacity>
        </View>
    );

    const popoverContent = popover === 'tool' && activeTool !== 'eraser'
        ? (
            <>
                {phoneToolbar && activeTool !== 'lasso' && (
                    <>
                        {activeTool !== 'text' && (
                            <View style={styles.panelRow}>
                                {INK_TOOL_ORDER.map((tool) => penButton(tool, (event) => {
                                    // Another pen, with the panel left open for its thickness.
                                    if (tool === activeTool) return;
                                    selectTool(tool, pressTime(event), true);
                                    setPopover('tool');
                                }))}
                            </View>
                        )}
                        <View style={styles.panelRow}>{sizeButtons}</View>
                    </>
                )}
                <ColorPanel color={current.color} recent={recent} onChange={setColor} display={shown} />
            </>
        )
        : popover === 'more'
            ? morePanel
        : popover === 'paper'
            ? (
                <>
                    <PaperPicker paper={paper} onChange={setPaper} />
                    {recognitionAvailable() && <HandwritingLanguageRow onPick={pickHandwritingLanguage} />}
                </>
            )
            : null;

    const popoverView = popoverContent && (
        <View
            style={[
                styles.popover,
                isTablet
                    ? [styles.popoverTablet, popover === 'paper' ? { right: 12 } : { left: Math.max(12, (width - 372) / 2) }]
                    : styles.popoverPhone,
                !isTablet && { maxHeight: height * 0.6 },
            ]}
        >
            <ScrollView contentContainerStyle={styles.popoverScroll} keyboardShouldPersistTaps="handled" bounces={false}>
                {popoverContent}
            </ScrollView>
        </View>
    );

    return (
        <Modal
            key={modalKey}
            visible={open}
            animationType="slide"
            presentationStyle="fullScreen"
            // Back closes an open palette or paper panel first, as it does any sheet.
            onRequestClose={popover ? closePopover : aiOpen ? () => setAiOpen(false) : handleClose}
            onShow={handleShow}
            supportedOrientations={['portrait', 'landscape']}
        >
            {/* Palm rejection and every pen sample: above the gesture root, so gestures see the filtered touches. */}
            <InkInputView style={styles.root} collapsable={false}>
                <GestureHandlerRootView style={styles.root}>
                    <ModalSafeAreaProvider>
                    <SafeAreaView style={[styles.root, { backgroundColor: colors.background }]} edges={['top', 'bottom', 'left', 'right']}>
                        <View style={[styles.header, { borderBottomColor: colors.border }]}>
                            <TouchableOpacity onPress={handleClose} style={styles.headerButton} accessibilityRole="button" accessibilityLabel={t('a11y.close', 'Close')}>
                                <MaterialIcons name="close" size={24} color={colors.text} />
                            </TouchableOpacity>
                            <TouchableOpacity onPress={handleUndo} disabled={!state.undo.length} style={styles.headerButton} accessibilityRole="button" accessibilityLabel={t('a11y.undo', 'Undo')}>
                                <MaterialIcons name="undo" size={24} color={state.undo.length ? colors.text : colors.textMuted} />
                            </TouchableOpacity>
                            <TouchableOpacity onPress={handleRedo} disabled={!state.redo.length} style={styles.headerButton} accessibilityRole="button" accessibilityLabel={t('a11y.redo', 'Redo')}>
                                <MaterialIcons name="redo" size={24} color={state.redo.length ? colors.text : colors.textMuted} />
                            </TouchableOpacity>
                            {inlineTools ? (
                                <ScrollView
                                    horizontal
                                    style={styles.headerTools}
                                    contentContainerStyle={styles.headerToolContent}
                                    keyboardShouldPersistTaps="handled"
                                >
                                    {toolBarContent}
                                </ScrollView>
                            ) : (
                                <View style={styles.headerSpacer} />
                            )}
                            {phoneToolbar && recorder.state === 'recording' && recordButton}
                            {phoneToolbar && (
                                <TouchableOpacity
                                    onPress={() => (popover === 'more' ? closePopover() : setPopover('more'))}
                                    style={[styles.headerButton, popover === 'more' && styles.toolButtonActive]}
                                    accessibilityRole="button"
                                    accessibilityState={{ expanded: popover === 'more' }}
                                    accessibilityLabel={t('a11y.moreOptions', 'More options')}
                                >
                                    <MaterialIcons name="more-horiz" size={24} color={popover === 'more' ? colors.primary : colors.textSecondary} />
                                </TouchableOpacity>
                            )}
                            {!inlineTools && !phoneToolbar && (
                                <TouchableOpacity
                                    onPress={() => setToolsHidden((value) => !value)}
                                    style={[styles.headerButton, toolsHidden && styles.toolButtonActive]}
                                    accessibilityRole="switch"
                                    accessibilityState={{ checked: !toolsHidden }}
                                    accessibilityLabel={t('drawing.showTools', 'Show tools')}
                                >
                                    <MaterialCommunityIcons
                                        name={toolsHidden ? 'chevron-down' : 'chevron-up'}
                                        size={24}
                                        color={toolsHidden ? colors.primary : colors.textSecondary}
                                    />
                                </TouchableOpacity>
                            )}
                            {!phoneToolbar && !settingsInToolRow && inputAndPaperButtons}
                            {/* In the header, not over the canvas: the native ink layer takes touches there. */}
                            <TouchableOpacity
                                onPress={() => (aiOpen ? setAiOpen(false) : openAssistant())}
                                disabled={!!textEdit || listening}
                                style={[styles.headerButton, aiOpen && styles.toolButtonActive, (!!textEdit || listening) && { opacity: 0.4 }]}
                                accessibilityRole="button"
                                accessibilityState={{ expanded: aiOpen, disabled: !!textEdit || listening }}
                                accessibilityLabel={t('drawing.ai.open', 'Ask AI about the page')}
                            >
                                <MaterialCommunityIcons name="creation" size={22} color={colors.primary} />
                            </TouchableOpacity>
                            <TouchableOpacity onPress={handleDone} style={[compactDone ? styles.headerButton : styles.doneButton, { backgroundColor: colors.primary }]} accessibilityRole="button" accessibilityLabel={t('a11y.done', 'Done')}>
                                {compactDone
                                    ? <MaterialIcons name="check" size={24} color={colors.onPrimary} />
                                    : <Text numberOfLines={1} style={[styles.doneText, { color: colors.onPrimary }]}>{t('drawing.done', 'Done')}</Text>}
                            </TouchableOpacity>
                        </View>

                        {!inlineTools && (!toolsHidden || settingsInToolRow) && (
                            // Docked above the canvas, never over it. With the tools hidden it
                            // still carries the actions the header has no room for.
                            <View style={[styles.toolRow, { borderBottomColor: colors.border }]}>
                                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.toolRowContent} keyboardShouldPersistTaps="handled">
                                    {settingsInToolRow && inputAndPaperButtons}
                                    {!toolsHidden && (phoneToolbar ? phoneToolBar : toolRowSplit ? toolButtons : toolBarContent)}
                                </ScrollView>
                            </View>
                        )}
                        {toolRowSplit && !toolsHidden && (
                            <View style={[styles.toolRow, { borderBottomColor: colors.border }]}>
                                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.toolRowContent} keyboardShouldPersistTaps="handled">
                                    {toolOptions}
                                </ScrollView>
                            </View>
                        )}
                        <View ref={canvasAreaRef} style={styles.root} collapsable={false}>
                            <DrawingCanvas
                                ref={attachCanvas}
                                initialView={restored?.view}
                                bottomInset={textEdit && keyboardTop !== null ? height - keyboardTop : 0}
                                strokes={strokes}
                                texts={texts}
                                images={state.content.images}
                                textBoxes={textBoxes}
                                paper={paper}
                                docWidth={docWidth}
                                onMeasure={handleMeasure}
                                mode={mode}
                                tool={inkTool}
                                color={current.color}
                                size={size}
                                stylusOnly={stylusOnly}
                                eraserRadius={ERASER_SIZES[eraser.sizeIndex] ?? ERASER_SIZES[1]}
                            snapShapes={snapShapes}
                                editingText={textEdit?.index ?? null}
                                // The native ink layer sits over the canvas and would take taps meant
                                // for the assistant's panel (a dot under its buttons): off while it is open.
                                inkBlocked={popover !== null || textEdit !== null || aiOpen}
                                touchesBlocked={popover !== null}
                                onBlockedTouch={closePopover}
                                dark={dark}
                                themePaperColor={colors.background}
                                themeLineColor={colors.border}
                                deskColor={colors.backgroundSecondary}
                                strokeRevision={strokeRevision}
                                onCommit={handleCommit}
                                onErase={handleErase}
                                onEraseEnd={handleEraseEnd}
                                onTextTap={handleTextTap}
                                onTextMove={handleTextMove}
                                onStylus={handleStylus}
                                onUndo={handleUndo}
                                onRedo={handleRedo}
                                selection={selection}
                                onLasso={handleLasso}
                                onSelectionTransform={handleSelectionTransform}
                                fadedStrokes={stableFaded}
                                onListenTap={handleListenTap}
                            />
                            {textEdit && (
                                <TextInput
                                    autoFocus
                                    multiline
                                    value={textEdit.value}
                                    onChangeText={(value) => setTextEdit((edit) => (edit ? { ...edit, value } : edit))}
                                    onBlur={commitTextEdit}
                                    placeholder={t('drawing.textPlaceholder', 'Type here')}
                                    placeholderTextColor={colors.textMuted}
                                    style={[
                                        styles.textField,
                                        {
                                            left: Math.max(4, textEdit.screenX - 6),
                                            top: Math.max(4, textEdit.screenY - 4),
                                            maxWidth: width - Math.max(4, textEdit.screenX - 6) - 12,
                                            fontSize: editingTextSize * textEdit.scale,
                                            lineHeight: editingTextSize * textEdit.scale * INK_TEXT_LINE_HEIGHT,
                                            color: paper.color || !dark ? settings.text.color : colors.text,
                                        },
                                    ]}
                                />
                            )}
                            {!aiOpen && selectionBar}
                            {playerBar}
                            {!aiOpen && pasteBar}
                            {aiOpen && aiRoute && (
                                <InkAssistantSheet
                                    side={width >= 760 ? aiSide : undefined}
                                    turns={assistant.turns}
                                    busy={assistant.busy}
                                    hasSelection={hasSelection}
                                    micBusy={recorder.state !== 'idle'}
                                    keyboardInset={aiInset}
                                    onAsk={(request) => void assistant.ask(request)}
                                    onCancel={assistant.cancel}
                                    onClose={() => setAiOpen(false)}
                                    canTakeBack={assistant.canTakeBack}
                                    onTakeBack={assistant.takeBack}
                                    onDevice={aiRoute !== 'remote'}
                                    unavailable={aiRoute === 'missing' ? modelRequiredText : undefined}
                                    autoListen={aiRoute !== 'missing'}
                                />
                            )}
                            {tip && (
                                <View pointerEvents="none" style={styles.tip}>
                                    <Text style={styles.tipText}>{tip}</Text>
                                </View>
                            )}
                            {!isTablet && popover && (
                                <Pressable style={StyleSheet.absoluteFill} onPress={closePopover} accessibilityLabel={t('a11y.close', 'Close')} />
                            )}
                            {popoverView}
                        </View>
                        {speechBar}
                        {/* Below the canvas, not over it: the native ink layer takes touches there. Below, not
                            above: the page is drawn from its top edge, so the canvas only grows or shrinks
                            at the bottom when the hint comes and goes, and the ink stays where it is. */}
                        {aiHint && !aiOpen && !textEdit && (
                            <View style={[styles.aiHint, { borderTopColor: colors.border }]}>
                                <MaterialCommunityIcons name="creation" size={20} color={colors.primary} />
                                <Text style={[styles.aiHintText, { color: colors.text }]}>
                                    {t('drawing.aiHint', 'Circle your writing with the lasso and tap ✨: AI solves, checks, tidies up or translates it.')}
                                </Text>
                                <TouchableOpacity
                                    onPress={dismissAiHint}
                                    style={styles.aiHintClose}
                                    accessibilityRole="button"
                                    accessibilityLabel={t('a11y.close', 'Close')}
                                    hitSlop={8}
                                >
                                    <MaterialCommunityIcons name="close" size={20} color={colors.textSecondary} />
                                </TouchableOpacity>
                            </View>
                        )}
                    </SafeAreaView>
                    </ModalSafeAreaProvider>
                </GestureHandlerRootView>
            </InkInputView>
        </Modal>
    );
};

const styles = createStyles(() => ({
    root: { flex: 1 },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 8,
        height: 52,
        borderBottomWidth: StyleSheet.hairlineWidth,
        gap: 4,
    },
    headerButton: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
    headerSpacer: { flex: 1 },
    doneButton: { paddingHorizontal: 18, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', marginLeft: 4 },
    doneText: { fontSize: 15, fontWeight: '600' },
    // Left-aligned: the tools keep their places when the options after them change.
    headerTools: { flex: 1, height: 50 },
    headerToolContent: { alignItems: 'center', gap: 2, paddingStart: 16, paddingEnd: 4 },
    toolRow: { height: 50, borderBottomWidth: StyleSheet.hairlineWidth, backgroundColor: colors.surface },
    toolRowContent: { flexGrow: 1, alignItems: 'center', justifyContent: 'flex-start', paddingHorizontal: 8, gap: 2 },
    paletteDivider: { width: StyleSheet.hairlineWidth, height: 26, backgroundColor: colors.border, marginHorizontal: 6 },
    toolButton: { width: 40, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
    toolButtonActive: { backgroundColor: colors.backgroundSecondary },
    toolInk: { position: 'absolute', bottom: 5, width: 14, height: 3, borderRadius: 2, borderWidth: StyleSheet.hairlineWidth },
    swatchButton: { width: 36, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
    swatch: { width: 24, height: 24, borderRadius: 12, borderWidth: 1.5, borderColor: colors.border },
    popover: {
        backgroundColor: colors.surface,
        borderRadius: 20,
        shadowColor: '#000',
        shadowOpacity: 0.18,
        shadowRadius: 16,
        shadowOffset: { width: 0, height: 6 },
        elevation: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.border,
        overflow: 'hidden',
    },
    popoverScroll: { padding: 14, gap: 14 },
    popoverTablet: { position: 'absolute', top: 8, width: 372, maxHeight: 600 },
    popoverPhone: { position: 'absolute', left: 12, right: 12, top: 8 },
    selectionBar: {
        position: 'absolute',
        bottom: 20,
        alignSelf: 'center',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 6,
        borderRadius: 22,
        backgroundColor: colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.border,
        shadowColor: '#000',
        shadowOpacity: 0.14,
        shadowRadius: 10,
        shadowOffset: { width: 0, height: 3 },
        elevation: 5,
    },
    recordingButton: { width: 'auto' as any, paddingHorizontal: 10 },
    recordingInner: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    recordingDot: { width: 10, height: 10, borderRadius: 5 },
    recordingClock: { fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'] },
    selectionButton: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 44, paddingHorizontal: 12, borderRadius: 22 },
    selectionText: { fontSize: 14, fontWeight: '600' },
    disabled: { opacity: 0.35 },
    tip: {
        position: 'absolute',
        top: 12,
        alignSelf: 'center',
        maxWidth: '90%',
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 16,
        backgroundColor: 'rgba(0,0,0,0.72)',
    },
    tipText: { color: '#FFFFFF', fontSize: 14, fontWeight: '500', textAlign: 'center' },
    aiHint: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingStart: 14,
        paddingEnd: 6,
        paddingVertical: 6,
        borderTopWidth: StyleSheet.hairlineWidth,
    },
    speechBar: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingStart: 16,
        paddingEnd: 6,
        paddingVertical: 8,
        borderTopWidth: StyleSheet.hairlineWidth,
    },
    speechQuote: { flex: 1, justifyContent: 'center' },
    speechText: { fontSize: 15, lineHeight: 20 },
    aiHintText: { flex: 1, fontSize: 14, lineHeight: 19 },
    aiHintClose: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
    modeButton: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 44, borderRadius: 12, paddingHorizontal: 10 },
    panelRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    moreRow: { flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 48, paddingHorizontal: 6 },
    moreText: { flex: 1, fontSize: 16 },
    modeText: { fontSize: 14, fontWeight: '600' },
    sizeButton: { width: 36, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
    textField: {
        position: 'absolute',
        minWidth: 180,
        paddingHorizontal: 6,
        paddingVertical: 4,
        borderWidth: 1.5,
        borderStyle: 'dashed',
        borderColor: colors.primary,
        borderRadius: 6,
        backgroundColor: 'transparent',
        textAlignVertical: 'top',
    },
}));
