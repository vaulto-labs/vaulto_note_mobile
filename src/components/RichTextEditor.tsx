import { consumeEditorEcho } from '../utils/editHistory';
import React, {
    forwardRef,
    memo,
    useCallback,
    useEffect,
    useImperativeHandle,
    useMemo,
    useRef,
    useState,
} from 'react';
import { AppState, Keyboard, KeyboardAvoidingView, NativeModules, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
    BridgeExtension,
    PlaceholderBridge,
    RichText,
    TaskListBridge,
    TenTapStartKit,
    editorHtml as tentapEditorHtml,
    useBridgeState,
    useEditorBridge,
    useEditorContent,
} from '@10play/tentap-editor';
import { colors, isDarkScheme } from '../theme/colors';
import { useTheme } from '../theme/ThemeContext';
import { EditorPageIos } from './EditorPageIos';
import { darkDrawingCssRule, drawingHtmlAnchor, DrawingHtmlAnchor, drawingSrcsIn, upsertDrawingInHtml } from '../drawing/drawingFormat';
import { getTagColorCss, getTagHighlightJs } from './editorTagHighlight';
import { withFirstPaint } from './editorFirstPaint';
import { EDITOR_SNAPSHOT_MESSAGE_TYPE, getEditorSnapshotJs } from './editorSnapshot';
import { MarkdownFormatType, MarkdownToolbar } from './MarkdownToolbar';
import {
    AudioEmbedControlPayload,
    AudioEmbedRuntimeState,
    InsertAudioEmbedPayload,
    getAudioEmbedPaletteJs,
    getAudioEmbedRuntimeJs,
    getAudioEmbedBridge,
} from './richTextAudioBridge';
import {
    DRAWING_STYLE_TAG,
    DrawingDocument,
    buildDrawingCommandJs,
    buildDrawingCss,
    getDrawingBridge,
    getDrawingRuntimeJs,
} from '../drawing/drawingEmbeds';
import {
    hasMeaningfulRichContent,
    isEditorRenderingOf,
    normalizeRichHighlightColors,
    richContentToEditorHtml,
    richContentToMarkdown,
    richContentToPlainText,
} from '../utils/richContent';
import { editDuringLoads, isEditOfTextBefore, isSameText, mergeNoteText } from '../utils/openNoteText';
import { buildAdoptJs, EDITOR_ADOPT_MESSAGE_TYPE, type EditorAdopt, type EditorAdoptAnswer } from './editorAdopt';
import { buildStepJs } from './editorStep';
import {
    buildAudioEmbedPreviewSrc,
    stripTransientAudioEmbedState,
} from '../utils/audioEmbeds';
import { tiptapDocumentToMarkdown } from '../utils/tiptapMarkdownAdapter';
import { EDITOR_LOAD_ANSWER_MS, editorLoadCheckDelay, editorLoadStep } from '../utils/editorLoad';
import {
    PRIMER_HANDOVER_ANSWER_MS,
    PRIMER_HANDOVER_MESSAGE_TYPE,
    buildPrimerEditJs,
    buildPrimerHandoverJs,
    buildPrimerListsJs,
    buildPrimerMarkJs,
    editorTextCoversPrimer,
    isPrimerEcho,
    isReportFromBeforeHandover,
    primerAsksAgain,
    primerEdit,
    primerFocusMoveWait,
    primerHandoffWait,
    primerHandoverLanded,
    primerLists,
    primerSettleWait,
    primerShortcutAt,
    primerTextToHtml,
    primerTextWithDrawing,
    type PrimerMarker,
} from '../utils/keyboardPrimer';
import {
    countChecklistItems,
    resolveChecklistScaleFactor,
} from '../utils/checklistScale';
import { createStyles } from '../theme/createStyles';
import {
    contentForNewPage,
    editorReadyExtension,
    editorReadyTimeout,
    editorRecoveryAction,
    type EditorRecoveryCause,
} from '../utils/editorRecovery';

interface RichTextEditorProps {
    initialContent: string;
    /**
     * Which text of the note `initialContent` is: the original or a version.
     * An edit is reported with the key of the text it was made in, which may no
     * longer be this one: a busy page is behind the screen.
     */
    textKey?: string;
    /** `base`: with a `textKey` that was left, the text of it the edit was made on. */
    onChange: (text: string, textKey?: string, base?: string) => void;
    onPlainTextChange?: (text: string) => void;
    onSelectionChange?: (selection: { start: number; end: number }) => void;
    onActiveStylesChange?: (styles: MarkdownFormatType[]) => void;
    onFocus?: () => void;
    onBlur?: () => void;
    reparseTrigger?: number;
    placeholder?: string;
    ListHeaderComponent?: React.ComponentType<any> | React.ReactElement | null;
    baseFontSize?: number;
    autoScalingEnabled?: boolean;
    lockedChecklistScaleFactor?: number | null;
    showToolbar?: boolean;
    /**
     * Extra space (px) reserved below the last line so it can scroll clear of the
     * docked formatting toolbar / keyboard and the Android navigation bar.
     */
    contentBottomPadding?: number;
    onAudioAction?: (payload: AudioEmbedControlPayload) => void;
    /** A drawing in the note was tapped. */
    onDrawingOpen?: (doc: DrawingDocument) => void;
    /** A checklist box was ticked while the note was only being read. */
    onChecklistToggledWhileIdle?: () => void;
    /** Horizontal swipe while reading: 1 = next (swipe left), -1 = previous. */
    onHorizontalSwipe?: (direction: 1 | -1) => void;
    /** Put the caret in the text (and raise the keyboard) once the editor loads. */
    autoFocus?: boolean;
}

/** The page of a new note starts by then, keyboard or not. */
const PAGE_AFTER_KEYBOARD_MS = 1500;
const KEYBOARD_PASSING_MS = 400;

export interface RichTextEditorHandle {
    handleFormat: (type: MarkdownFormatType) => void;
    focusBlockAt: (lineIndex: number, ratio?: number) => void;
    /**
     * Types text at the caret (a line break splits the line as Enter does):
     * characters typed elsewhere while the editor was taking focus.
     */
    insertTextAtCaret: (text: string) => void;
    /** `textKey`: as the prop, which follows with the next render. */
    setContent: (content: string, textKey?: string) => void;
    /**
     * As setContent, for a text that came to the note from elsewhere: keys
     * typed into the page before it gets there are kept beside it. `base`: the
     * text of the note `content` was made from.
     */
    adoptContent: (content: string, textKey?: string, base?: string) => void;
    /** As setContent, for Undo/Redo: only what differs changes in the page, and the caret and the view go there. */
    stepContent: (content: string, textKey?: string) => void;
    /** The keyboard is passing from the field of a new note to the page: iOS says it hides, then shows. */
    isKeyboardPassingOver: () => boolean;
    /** Another note is on screen: the next render's text is loaded, whatever it is. */
    loadNextContent: () => void;
    /** The text that flushPendingChanges and latestReportedContent answer with. */
    textKey: () => string | undefined;
    insertAudioEmbed: (payload: InsertAudioEmbedPayload) => void;
    setAudioEmbedState: (payload: AudioEmbedRuntimeState) => void;
    /** Inserts a new drawing, replaces the one with this id, or removes it (src null). */
    applyDrawing: (command: { id: string; src: string | null; pos?: number; atCaret?: boolean; anchor?: DrawingHtmlAnchor | null }) => void;
    /** `asInPage`: what the page itself holds, without a drawing it has not taken yet. */
    flushPendingChanges: (options?: { asInPage?: boolean }) => Promise<string>;
    /** Another id for the drawing at `pos` (a pasted copy has the id of the first one). */
    replaceDrawingAt: (command: { id: string; src: string; pos?: number }) => void;
    /**
     * Whether the new-note primer still holds the note's text (not handed to
     * the page yet): flushPendingChanges then waits for it to settle first.
     */
    holdsPrimerText?: () => boolean;
    /** Reports the primer's last keys now (it waits for a gap in the typing), before the screen builds on the text. */
    reportPrimerText?: () => void;
    /**
     * The last document the editor reported, at once, without asking the page.
     * In the background Android pauses the WebView and the timers, so anything
     * that waits for them (flushPendingChanges) only finishes once the app is back.
     */
    latestReportedContent: () => string;
    /** The page's last pushed copy: it has the keys typed since the last onChange. Undefined: none, or of a text about to be replaced. */
    pushedContent: () => string | undefined;
    /** Current document as Markdown, serialized from the editor's own JSON. */
    getMarkdown: () => Promise<string>;
    blur: () => void;
}

const mapEditorStateToFormats = (state: Record<string, any>): MarkdownFormatType[] => {
    const styles: MarkdownFormatType[] = [];

    if (state.isBoldActive) styles.push('bold');
    if (state.isItalicActive) styles.push('italic');
    if (state.isUnderlineActive) styles.push('underline');
    if (state.isStrikeActive) styles.push('strikethrough');
    if (state.isTaskListActive) styles.push('todo');
    if (state.isBulletListActive) styles.push('list');
    if (state.isOrderedListActive) styles.push('ordered');
    if (state.isBlockquoteActive) styles.push('quote');
    if (state.headingLevel === 1) styles.push('h1');
    if (state.headingLevel === 2) styles.push('h2');
    if (state.headingLevel === 3) styles.push('h3');
    // Not styles but availability, so the toolbar can dim indent/outdent
    // outside a list item.
    if (state.canSink || state.canSinkTaskListItem) styles.push('can-indent');
    if (state.canLift || state.canLiftTaskListItem) styles.push('can-outdent');

    if (typeof state.activeHighlight === 'string' && state.activeHighlight.length > 0) {
        styles.push('highlight');
        styles.push(`highlight:${state.activeHighlight}`);
    }

    return styles;
};

const injectEditorCssIntoSource = (sourceHtml: string, css: string): string => {
    const inlineStyleTag = `<style data-tag="vaulto-editor-inline-css">${css}</style>`;

    if (sourceHtml.includes('</head>')) {
        return sourceHtml.replace('</head>', `${inlineStyleTag}</head>`);
    }

    return `${inlineStyleTag}${sourceHtml}`;
};

const resolveEditorPlaceholder = (sourceHtml: string, placeholder?: string): string => {
    // A text this long is not an empty note: asked after every edit.
    if (!placeholder || (sourceHtml || '').length > 4000) {
        return '';
    }

    const normalizedHtml = (sourceHtml || '')
        .replace(/<p>(?:\s|&nbsp;|<br\s*\/?>)*<\/p>/gi, '')
        .replace(/<div>(?:\s|&nbsp;|<br\s*\/?>)*<\/div>/gi, '')
        .trim();

    return normalizedHtml.length === 0 ? placeholder : '';
};

const getChecklistCss = (baseFontSize: number, checklistScaleFactor: number) => {
    const checklistFontSize = Math.round(baseFontSize * checklistScaleFactor);
    const checklistLineHeight = Math.round(checklistFontSize * 1.55);
    const checkboxSize = Math.max(18, Math.round(baseFontSize * 1.28 * checklistScaleFactor));
    const checkboxRadius = Math.max(5, Math.round(checkboxSize * 0.24));
    const checkboxBorderWidth = Math.max(1.5, Number((checkboxSize * 0.08).toFixed(2)));
    const checkmarkWidth = Math.max(2, Math.round(checkboxSize * 0.14));
    const checkmarkHeight = Math.max(6, Math.round(checkboxSize * 0.32));
    const checkboxTopOffset = Math.max(1, Math.round((checklistLineHeight - checkboxSize) / 2) + 1);
    const checkboxSpacing = Math.max(8, Math.round(baseFontSize * 0.55 * checklistScaleFactor));
    // A little further apart than lines of text, so that the list reads as one
    // with them; the box's target is as tall as its row, and wide (below).
    const checklistRowPitch = Math.max(36, checklistLineHeight + Math.round(baseFontSize * 0.5 * checklistScaleFactor));
    const checklistItemSpacing = checklistRowPitch - checklistLineHeight;
    const checkboxHitVertical = Math.max(0, Math.floor((checklistRowPitch - checkboxSize) / 2));
    // Room on the left for the finger (the list is indented by it), the gap on
    // the right: the target never covers the item text, so tapping a word edits it.
    const checklistIndent = 14;
    const checkboxHitStart = checklistIndent;
    const checkboxHitEnd = Math.max(0, checkboxSpacing - 1);

    return `
  .ProseMirror ul[data-type="taskList"] {
    list-style: none;
    margin: 0;
    padding-left: ${checklistIndent}px;
    max-width: 100%;
  }

  .ProseMirror ul[data-type="taskList"] li {
    display: flex;
    align-items: flex-start;
    font-size: ${checklistFontSize}px;
    line-height: ${checklistLineHeight}px;
    gap: ${checkboxSpacing}px;
  }

  .ProseMirror ul[data-type="taskList"] li:not(:last-child) {
    margin-bottom: ${checklistItemSpacing}px;
  }

  .ProseMirror ul[data-type="taskList"] li > label {
    position: relative;
    display: inline-flex;
    flex: 0 0 auto;
    align-items: flex-start;
    justify-content: center;
    margin-top: ${checkboxTopOffset}px;
    user-select: none;
  }

  .ProseMirror ul[data-type="taskList"] li > label > input {
    appearance: none;
    -webkit-appearance: none;
    position: absolute;
    /* The tap area is the whole row height beside the box, not the 22 px box:
       it stops short of the item text, so tapping the text still edits it. */
    top: -${checkboxHitVertical}px;
    bottom: -${checkboxHitVertical}px;
    left: -${checkboxHitStart}px;
    right: -${checkboxHitEnd}px;
    width: auto;
    height: auto;
    z-index: 1;
    margin: 0;
    accent-color: ${colors.primary};
    background: transparent;
    border: none;
    opacity: 0;
    cursor: pointer;
  }

  /* Not over the line above the list or below it. */
  .ProseMirror ul[data-type="taskList"] > li:first-child > label > input {
    top: -${Math.min(checkboxHitVertical, checkboxTopOffset)}px;
  }
  .ProseMirror ul[data-type="taskList"] > li:last-child > label > input {
    bottom: -${Math.min(checkboxHitVertical, Math.max(0, checklistLineHeight - checkboxSize - checkboxTopOffset))}px;
  }

  .ProseMirror ul[data-type="taskList"] li > label > span {
    display: inline-flex;
    width: ${checkboxSize}px;
    min-width: ${checkboxSize}px;
    height: ${checkboxSize}px;
    min-height: ${checkboxSize}px;
    box-sizing: border-box;
    align-items: center;
    justify-content: center;
    background: ${colors.activeWordHighlight};
    border: ${checkboxBorderWidth}px solid ${colors.primary};
    border-radius: ${checkboxRadius}px;
    transition: background-color 120ms ease, border-color 120ms ease;
  }

  .ProseMirror ul[data-type="taskList"] li > label > input:checked + span {
    background: ${colors.primary};
    border-color: ${colors.primary};
  }

  .ProseMirror ul[data-type="taskList"] li > label > input:checked + span::after {
    content: "";
    width: ${checkmarkWidth}px;
    height: ${checkmarkHeight}px;
    margin-top: -${Math.max(1, Math.round(checkboxSize * 0.06))}px;
    border: solid ${colors.surface};
    border-width: 0 ${checkmarkWidth}px ${checkmarkWidth}px 0;
    transform: rotate(45deg);
  }

  .ProseMirror ul[data-type="taskList"] li > div {
    flex: 1 1 auto;
    min-width: 0;
    font-size: inherit;
    line-height: inherit;
  }

  .ProseMirror ul[data-type="taskList"] li > div > p {
    line-height: inherit;
    min-height: ${checklistLineHeight}px;
  }
`;
};

const getEditorCss = (
    baseFontSize: number,
    checklistScaleFactor: number,
    bottomPadding: number = 72,
) => {
    const baseLineHeight = Math.round(baseFontSize * 1.55);
    const safeBottomPadding = Math.max(0, Math.round(bottomPadding));

    return `
  html, body {
    margin: 0;
    padding: 0;
    background: ${colors.background};
    width: 100%;
    max-width: 100%;
    overflow-x: hidden;
  }

  body {
    font-size: ${baseFontSize}px;
    line-height: ${baseLineHeight}px;
    color: ${colors.text};
    caret-color: ${colors.primary};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }

  .ProseMirror {
    box-sizing: border-box;
    min-height: 100%;
    width: 100%;
    max-width: 100%;
    padding: 0;
    /* !important beats the inline paddingBottom (44px/0px) that tentap's
       RichText keeps writing on Android, which otherwise erases this gap. */
    padding-bottom: ${safeBottomPadding}px !important;
    outline: none;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-x: hidden;
  }

  .ProseMirror p {
    margin: 0;
    min-height: ${baseLineHeight}px;
  }

  .ProseMirror ul,
  .ProseMirror ol {
    margin: 0;
    padding-left: 1.35rem;
    max-width: 100%;
  }

  .ProseMirror li {
    margin: 0;
  }

  .ProseMirror li > p {
    margin: 0;
    min-width: 0;
  }

  /* Tentap ships no typography of its own, so headings, quotes, code and links
     would otherwise fall back to the WebView's UA stylesheet (a 2em h1 with
     0.67em margins, a 40px-indented blockquote, unstyled code). These rules keep
     the editor in step with MarkdownPreview and with the chosen font size. */
  .ProseMirror h1,
  .ProseMirror h2,
  .ProseMirror h3,
  .ProseMirror h4,
  .ProseMirror h5,
  .ProseMirror h6 {
    color: ${colors.text};
    font-weight: 700;
    margin: ${Math.round(baseFontSize * 0.5)}px 0 ${Math.round(baseFontSize * 0.25)}px;
  }

  .ProseMirror h1:first-child,
  .ProseMirror h2:first-child,
  .ProseMirror h3:first-child {
    margin-top: 0;
  }

  .ProseMirror h1 {
    font-size: ${baseFontSize + 8}px;
    line-height: ${Math.round((baseFontSize + 8) * 1.35)}px;
  }

  .ProseMirror h2 {
    font-size: ${baseFontSize + 6}px;
    line-height: ${Math.round((baseFontSize + 6) * 1.35)}px;
  }

  .ProseMirror h3 {
    font-size: ${baseFontSize + 4}px;
    line-height: ${Math.round((baseFontSize + 4) * 1.35)}px;
  }

  .ProseMirror h4,
  .ProseMirror h5,
  .ProseMirror h6 {
    font-size: ${baseFontSize + 2}px;
    line-height: ${Math.round((baseFontSize + 2) * 1.35)}px;
  }

  .ProseMirror blockquote {
    margin: ${Math.round(baseFontSize * 0.25)}px 0;
    padding-left: ${Math.max(8, Math.round(baseFontSize * 0.6))}px;
    border-left: 3px solid ${colors.border};
    color: ${colors.textSecondary};
    font-style: italic;
  }

  .ProseMirror code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.92em;
    background: ${colors.backgroundSecondary};
    border-radius: 4px;
    padding: 0.1em 0.3em;
  }

  .ProseMirror pre {
    background: ${colors.backgroundSecondary};
    border-radius: 8px;
    padding: ${Math.round(baseFontSize * 0.6)}px;
    margin: ${Math.round(baseFontSize * 0.35)}px 0;
    overflow-x: auto;
  }

  .ProseMirror pre code {
    background: transparent;
    padding: 0;
  }

  .ProseMirror mark {
    padding: 0.04em 0.12em;
    border-radius: 0.22em;
  }

  .ProseMirror a {
    color: ${colors.primary};
    text-decoration: underline;
  }

  /* A ticked item reads as done: struck through and quieter, as in Keep. */
  .ProseMirror li[data-checked="true"] > div {
    text-decoration: line-through;
    color: ${colors.textTertiary};
  }

  .ProseMirror hr {
    border: none;
    height: 1px;
    background: ${colors.border};
    margin: ${Math.round(baseFontSize * 0.75)}px 0;
  }

  .ProseMirror .is-editor-empty:first-child::before,
  .ProseMirror p.is-empty::before {
    color: ${colors.textTertiary} !important;
  }

  /* Each paragraph takes its direction from its own text, so Arabic lines
     read right-to-left next to Latin ones in the same note. */
  .ProseMirror p,
  .ProseMirror h1,
  .ProseMirror h2,
  .ProseMirror h3,
  .ProseMirror blockquote {
    unicode-bidi: plaintext;
    text-align: start;
  }

  /* Highlight fills stay pastel in both themes, so their text stays dark.
     Tiptap writes an inline "color: inherit" on every highlight, which beat
     this rule and left the dark theme's white text on a pastel fill. */
  .ProseMirror mark {
    color: #1A1A1A !important;
    border-radius: 3px;
  }

  .ProseMirror img {
    max-width: 100%;
    height: auto;
    border-radius: 12px;
  }

  /* Hide placeholder on empty checklist items */
  .ProseMirror ul[data-type="taskList"] *::before,
  .ProseMirror ul[data-type="taskList"]::before,
  .ProseMirror ul[data-type="taskList"].is-editor-empty::before,
  .ProseMirror ul[data-type="taskList"].is-empty::before,
  .ProseMirror ul[data-type="taskList"] .is-editor-empty::before,
  .ProseMirror ul[data-type="taskList"] .is-empty::before,
  .ProseMirror ul[data-type="taskList"] [data-placeholder]::before {
    content: none !important;
    display: none !important;
    opacity: 0 !important;
    visibility: hidden !important;
  }
  ${getChecklistCss(baseFontSize, checklistScaleFactor)}
`;
};

// Keeps the caret visible above the keyboard + docked toolbar. The WebView is
// not resized when the keyboard opens (edge-to-edge Android overlays it), so
// the browser thinks the whole viewport is visible and never scrolls the caret
// clear of the occluded bottom strip. This runtime scrolls the editor's scroll
// container so the caret always stays above the inset reported from native.
const getCaretVisibilityJs = () => `
(() => {
  const INSTALL_FLAG = '__vaultoCaretGuardInstalled';

  if (window[INSTALL_FLAG]) {
    return true;
  }

  window[INSTALL_FLAG] = true;
  window.__vaultoCaretInsetBottom = 0;

  const TOP_MARGIN = 12;

  const findScrollContainer = () => {
    const doc = document.querySelector('.ProseMirror');
    let node = doc ? doc.parentElement : null;

    while (node && node !== document.body) {
      const style = window.getComputedStyle(node);
      if (
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        node.scrollHeight > node.clientHeight
      ) {
        return node;
      }
      node = node.parentElement;
    }

    return null;
  };

  const getCaretRect = () => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      return null;
    }

    const range = selection.getRangeAt(0).cloneRange();
    range.collapse(false);

    const rects = range.getClientRects();
    if (rects.length > 0) {
      return rects[rects.length - 1];
    }

    const node = range.startContainer;
    const element = node instanceof Element ? node : node.parentElement;
    return element ? element.getBoundingClientRect() : null;
  };

  let pending = false;

  const ensureCaretVisible = () => {
    if (pending) {
      return;
    }

    pending = true;
    window.requestAnimationFrame(() => {
      pending = false;

      const doc = document.querySelector('.ProseMirror');
      if (!doc || !document.activeElement || !doc.contains(document.activeElement)) {
        return;
      }

      const container = findScrollContainer();
      const caretRect = getCaretRect();
      if (!container || !caretRect) {
        return;
      }

      const containerRect = container.getBoundingClientRect();
      const visibleBottom = containerRect.bottom - (window.__vaultoCaretInsetBottom || 0);
      const visibleTop = containerRect.top + TOP_MARGIN;

      let delta = 0;
      if (caretRect.bottom > visibleBottom) {
        delta = caretRect.bottom - visibleBottom;
      } else if (caretRect.top < visibleTop) {
        delta = caretRect.top - visibleTop;
      }

      if (delta !== 0) {
        container.scrollTop += delta;
      }
    });
  };

  window.__vaultoEnsureCaretVisible = ensureCaretVisible;
  window.__vaultoSetCaretInsetBottom = (inset) => {
    const next = Math.max(0, Number(inset) || 0);
    if (window.__vaultoCaretInsetBottom !== next) {
      window.__vaultoCaretInsetBottom = next;
    }
    ensureCaretVisible();
  };

  document.addEventListener('selectionchange', ensureCaretVisible);
})();
true;
`;

const TASK_ITEM_REFOCUS_MESSAGE_TYPE = 'vaulto-task-item-refocus';
const TASK_ITEM_TOGGLED_WHILE_IDLE_MESSAGE_TYPE = 'vaulto-task-item-toggled-idle';
const HORIZONTAL_SWIPE_MESSAGE_TYPE = 'vaulto-horizontal-swipe';

const getTaskItemRefocusJs = () => `
(() => {
  const MESSAGE_TYPE = ${JSON.stringify(TASK_ITEM_REFOCUS_MESSAGE_TYPE)};
  const INSTALL_FLAG = '__vaultoTaskItemRefocusInstalled';
  const TASK_ITEM_SELECTOR = 'li[data-type="taskItem"]';

  if (window[INSTALL_FLAG]) {
    return true;
  }

  window[INSTALL_FLAG] = true;

  const postRefocusMessage = () => {
    window.ReactNativeWebView?.postMessage(JSON.stringify({ type: MESSAGE_TYPE }));
  };

  const resolveSelectionContext = () => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) {
      return null;
    }

    const range = selection.getRangeAt(0);
    const anchorNode = range.startContainer;
    const anchorElement = anchorNode instanceof Element ? anchorNode : anchorNode.parentElement;

    if (!(anchorElement instanceof Element)) {
      return null;
    }

    const taskItem = anchorElement.closest(TASK_ITEM_SELECTOR);
    if (!(taskItem instanceof HTMLElement)) {
      return null;
    }

    const contentRoot = Array.from(taskItem.children).find(
      (child) => child instanceof HTMLDivElement
    ) || taskItem.querySelector('div');
    if (!(contentRoot instanceof HTMLElement)) {
      return null;
    }

    if (!contentRoot.contains(anchorNode) && !contentRoot.contains(anchorElement)) {
      return null;
    }

    return { range, contentRoot };
  };

  const isAtStartOfTaskItem = () => {
    const context = resolveSelectionContext();
    if (!context) {
      return false;
    }

    const prefixRange = context.range.cloneRange();
    prefixRange.selectNodeContents(context.contentRoot);
    prefixRange.setEnd(context.range.startContainer, context.range.startOffset);

    const prefixText = prefixRange.toString()
      .replace(/\\u200B/g, '')
      .replace(/\\n/g, '')
      .replace(/\\r/g, '');

    return prefixText.length === 0;
  };

  let refocusTimer = null;

  const scheduleRefocus = () => {
    if (refocusTimer) {
      window.clearTimeout(refocusTimer);
    }

    refocusTimer = window.setTimeout(() => {
      refocusTimer = null;
      postRefocusMessage();
    }, 24);
  };

  const maybeScheduleRefocus = () => {
    if (!isAtStartOfTaskItem()) {
      return;
    }

    scheduleRefocus();
  };

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.key !== 'Backspace') {
      return;
    }

    if (event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }

    maybeScheduleRefocus();
  }, true);

  document.addEventListener('beforeinput', (event) => {
    if (typeof InputEvent === 'undefined' || !(event instanceof InputEvent)) {
      return;
    }

    if (event.defaultPrevented || event.inputType !== 'deleteContentBackward') {
      return;
    }

    maybeScheduleRefocus();
  }, true);

  // Tiptap's checkbox handler focuses the editor to run its command, which
  // popped the keyboard and switched a note being read into edit mode. A tap
  // that starts while the editor is not focused is reported back so the host
  // can drop focus again once the toggle has been applied.
  let checkboxTapStartedIdle = false;
  // The live DOM renders task items as plain <li> under the taskList <ul>;
  // data-type="taskItem" only exists in the serialized HTML.
  const RENDERED_TASK_ITEM_SELECTOR = 'ul[data-type="taskList"] > li';
  const isEditorFocused = () => {
    const active = document.activeElement;
    return !!(active && active.closest && active.closest('.ProseMirror'));
  };
  const isTaskCheckbox = (target) => (
    target instanceof HTMLInputElement
    && target.type === 'checkbox'
    && !!target.closest(RENDERED_TASK_ITEM_SELECTOR)
  );
  // The visible box is a styled span inside the item's <label>; the real
  // input is hidden, so the tap itself lands on the label's children.
  const isTaskCheckboxArea = (target) => (
    target instanceof Element && !!target.closest(RENDERED_TASK_ITEM_SELECTOR + ' > label')
  );
  const rememberTapStart = (event) => {
    if (isTaskCheckboxArea(event.target)) {
      checkboxTapStartedIdle = !isEditorFocused();
    }
  };
  document.addEventListener('touchstart', rememberTapStart, { capture: true, passive: true });
  document.addEventListener('mousedown', rememberTapStart, true);
  // A clear horizontal swipe while reading (editor not focused) is reported so
  // the host can page between note versions; the WebView swallows native gestures.
  let swipeStart = null;
  // A drag inside something that scrolls sideways (wide code, tables) is that
  // element's scroll, not a request to change version.
  const isInsideHorizontalScroller = (target) => {
    let node = target instanceof Element ? target : null;
    while (node && !(node.classList && node.classList.contains('ProseMirror'))) {
      if (node.tagName === 'PRE' || node.tagName === 'TABLE') return true;
      if (node.scrollWidth > node.clientWidth + 2) return true;
      node = node.parentElement;
    }
    return false;
  };
  document.addEventListener('touchstart', (event) => {
    const touch = event.touches && event.touches[0];
    swipeStart = touch && event.touches.length === 1 && !isEditorFocused() && !isInsideHorizontalScroller(event.target)
      ? { x: touch.clientX, y: touch.clientY, t: Date.now() }
      : null;
  }, { capture: true, passive: true });
  document.addEventListener('touchend', (event) => {
    const start = swipeStart;
    swipeStart = null;
    const touch = event.changedTouches && event.changedTouches[0];
    if (!start || !touch || isEditorFocused()) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) < 70 || Math.abs(dy) > 45 || Math.abs(dx) < Math.abs(dy) * 2 || Date.now() - start.t > 700) return;
    const selection = window.getSelection && window.getSelection();
    if (selection && !selection.isCollapsed) return;
    window.ReactNativeWebView?.postMessage(JSON.stringify({
      type: ${JSON.stringify(HORIZONTAL_SWIPE_MESSAGE_TYPE)},
      payload: dx < 0 ? 1 : -1,
    }));
  }, { capture: true, passive: true });

  document.addEventListener('change', (event) => {
    if (!isTaskCheckbox(event.target) || !checkboxTapStartedIdle) {
      return;
    }
    checkboxTapStartedIdle = false;
    window.setTimeout(() => {
      window.ReactNativeWebView?.postMessage(JSON.stringify({
        type: ${JSON.stringify(TASK_ITEM_TOGGLED_WHILE_IDLE_MESSAGE_TYPE)},
      }));
    }, 0);
  }, true);
})();
true;
`;


/**
 * The bridge reports its state (and with it isReady) only after a transaction.
 * A blank note has none until it is touched, so a fresh note never got its
 * autofocus or keyboard, kept what was typed meanwhile in the hidden primer,
 * and the WebView was not repainted: no "Start typing..." hint until a tap.
 * An empty transaction right after the editor is created reports it at once.
 */
const getReportReadyJs = () => `
(() => {
  let tries = 0;
  const timer = setInterval(() => {
    const editor = document.querySelector('.ProseMirror')?.editor;
    if (!editor && ++tries < 200) return;
    clearInterval(timer);
    if (editor && !editor.isDestroyed) {
      editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false));
    }
  }, 50);
})();
`;

/**
 * JS for the editor WebView that puts a text caret at the start or end of the
 * note (and/or types text there). A note that starts with an audio player or a
 * drawing has no text position before it: tiptap's focus('start') selected that
 * block as a node, and the first key typed replaced the recording. The caret
 * goes to the first text position after leading audio/drawing blocks instead,
 * with an empty line added after them when there is none.
 *
 * `text` with 'keep' was typed into the title after Enter and sent on by the
 * screen. The keys pressed after it may already be in the page: the keyboard
 * reached the page while the title's last keys were on their way. So it goes
 * where the caret was put at Enter, before those keys, not at the caret
 * ("body" arrived as "obdy").
 */
export const buildTextCaretJs = (command: { place: 'start' | 'end' | 'keep'; text?: string }): string => `
(() => {
  try {
    const editor = document.querySelector('.ProseMirror')?.editor;
    if (!editor) return;
    const view = editor.view;
    const command = ${JSON.stringify(command)};
    const Sel = view.state.selection.constructor;
    const hasText = (node) => {
      let found = false;
      node.descendants((child) => {
        if (found) return false;
        if (child.isText) found = true;
        return !found;
      });
      return found;
    };
    // Audio players and drawings (images), or a line holding only them.
    const isNonTextBlock = (node) => (
      (!node.isTextblock && node.isAtom)
      || (node.isTextblock && node.childCount > 0 && !hasText(node))
    );
    const placeCaret = (tr, place) => {
      const doc = tr.doc;
      if (place === 'end') {
        const last = doc.lastChild;
        if (!last || isNonTextBlock(last)) {
          tr.insert(doc.content.size, view.state.schema.nodes.paragraph.create());
        }
        const sel = Sel.findFrom(tr.doc.resolve(tr.doc.content.size), -1, true);
        if (sel) tr.setSelection(sel);
        return;
      }
      let offset = 0;
      let index = 0;
      while (index < doc.childCount && isNonTextBlock(doc.child(index))) {
        offset += doc.child(index).nodeSize;
        index += 1;
      }
      let sel = index < doc.childCount ? Sel.findFrom(doc.resolve(offset), 1, true) : null;
      if (!sel) {
        tr.insert(offset, view.state.schema.nodes.paragraph.create());
        sel = Sel.findFrom(tr.doc.resolve(offset + 1), 1, true);
      }
      if (sel) tr.setSelection(sel);
    };
    const tr = view.state.tr;
    if (command.place !== 'keep') {
      placeCaret(tr, command.place);
    } else if (tr.selection.node) {
      // Never type over a selected audio player or drawing.
      const after = Sel.findFrom(tr.doc.resolve(tr.selection.to), 1, true);
      if (after) {
        tr.setSelection(after);
      } else {
        tr.insert(tr.doc.content.size, view.state.schema.nodes.paragraph.create());
        const sel = Sel.findFrom(tr.doc.resolve(tr.doc.content.size), -1, true);
        if (sel) tr.setSelection(sel);
      }
    }
    view.dispatch(tr.scrollIntoView());
    if (command.place !== 'keep') window.__vaultoTitleKeysAt = view.state.selection.from;
    const lines = typeof command.text === 'string' ? command.text.split(/\\r\\n|\\r|\\n/) : [];
    const keysAt = window.__vaultoTitleKeysAt;
    const caret = view.state.selection.from;
    if (lines.length && keysAt < caret && view.state.doc.resolve(keysAt).parent.isTextblock) {
      const before = view.state.tr;
      let at = keysAt;
      lines.forEach((line, index) => {
        if (index > 0) {
          before.split(at);
          at += 2;
        }
        if (line) {
          before.insertText(line, at);
          at += line.length;
        }
      });
      view.dispatch(before.scrollIntoView());
      window.__vaultoTitleKeysAt = at;
      if (!view.hasFocus()) view.focus();
      return;
    }
    lines.forEach((line, index) => {
      if (index > 0) {
        if (typeof editor.commands.enter === 'function') editor.commands.enter();
        else editor.commands.splitBlock();
      }
      if (line) view.dispatch(view.state.tr.insertText(line).scrollIntoView());
    });
    if (lines.length && keysAt === caret) window.__vaultoTitleKeysAt = view.state.selection.from;
    if (!view.hasFocus()) view.focus();
  } catch (error) {
    console.warn('Placing the caret failed', error);
  }
})();
true;
`;

const RichTextEditorComponent = forwardRef<RichTextEditorHandle, RichTextEditorProps>((props, ref) => {

    const {
        initialContent,
        textKey,
        onChange,
        onPlainTextChange,
        onSelectionChange,
        onActiveStylesChange,
        onFocus,
        onBlur,
        reparseTrigger,
        placeholder,
        baseFontSize = 16,
        autoScalingEnabled = true,
        lockedChecklistScaleFactor = null,
        showToolbar = false,
        contentBottomPadding = 72,
        onAudioAction,
        onDrawingOpen,
        onChecklistToggledWhileIdle,
        onHorizontalSwipe,
        autoFocus = false,
    } = props;
    // The page lives on when the theme changes (at sunset, in the middle of a
    // word): it gets the new colours, below, and keeps its text, caret,
    // keyboard and undo.
    const { scheme } = useTheme();
    /** The theme the page mounted now was given its colours in. */
    const pageSchemeRef = useRef(scheme);

    const onChecklistToggledWhileIdleRef = useRef(onChecklistToggledWhileIdle);
    onChecklistToggledWhileIdleRef.current = onChecklistToggledWhileIdle;
    const onHorizontalSwipeRef = useRef(onHorizontalSwipe);
    onHorizontalSwipeRef.current = onHorizontalSwipe;
    // The page's own copy of its HTML, pushed after every change (editorSnapshot.ts).
    const onEditorSnapshotRef = useRef<((html: string) => void) | null>(null);
    /** Newest pushed copy; null until the next edit after a programmatic load. */
    const snapshotHtmlRef = useRef<string | null>(null);
    // New note: the primer's text is the note until the editor
    // reports a text that holds it (keyboardPrimer.ts). Meanwhile the editor's
    // reports (an empty or still loading page) must not replace it. Null when
    // the primer owns nothing.
    const primerOwnsContentRef = useRef<string | null>(null);
    // The primer's text as the page has it since the handover; null until then.
    // What is still typed into the primer after it is repeated in the page.
    const primerForwardedRef = useRef<string | null>(null);
    // Reports the primer's latest text to the screen now (it is debounced).
    const primerMirrorFlushRef = useRef<(() => void) | null>(null);
    // A save is waiting for the primer's text to settle (flushPendingContent);
    // meanwhile a blur (the screen dismissing the keyboard to leave) does not
    // hand the text over and move focus to the editor.
    const primerSettlingRef = useRef(0);
    /** Whether an editor report (HTML) is stale next to the primer's text. */
    const editorReportIsStale = (html: string): boolean => {
        const owned = primerOwnsContentRef.current;
        if (owned === null) {
            return false;
        }
        if (primerForwardedRef.current === null) {
            // Before the handover the editor holds nothing the user typed.
            return true;
        }
        // Both sides as the same plain text (Markdown-like characters, entities).
        if (editorTextCoversPrimer(richContentToPlainText(html), richContentToPlainText(primerTextToHtml(owned)))) {
            primerOwnsContentRef.current = null;
            return false;
        }
        return true;
    };
    // The bridge's isReady comes with the first state report, which a blank
    // note only sends after the first edit or tap: the keyboard primer waited
    // for it until the editor was tapped. The page's own "editor created"
    // message comes as soon as the editor exists.
    const [editorPageReady, setEditorPageReady] = useState(false);
    const onEditorPageReadyRef = useRef<(() => void) | null>(null);
    // The WebView mounted now: a new one replaces a page whose renderer died
    // or that never got ready (editorRecovery.ts).
    const [pageGeneration, setPageGeneration] = useState(0);
    const pageGenerationRef = useRef(0);
    pageGenerationRef.current = pageGeneration;
    // From a renderer's death (or a watchdog's remount) until the new page is
    // ready and has the note's text: nothing can be asked of the page.
    const pageDownRef = useRef(false);
    // The page answered the handover: once it holds the primer's text, every
    // later report of it is the note (keyboardPrimer.ts primerHandoverLanded).
    const onPrimerHandoverLandedRef = useRef<((payload: unknown) => void) | null>(null);
    // Dark-mode drawing pictures (see darkDrawingCssRule), cached per drawing src.
    const darkDrawingRulesRef = useRef(new Map<string, string | null>());
    const lastDarkDrawingCssRef = useRef('');
    /** The page has taken a text that came from elsewhere (editorAdopt.ts). */
    const onAdoptAnswerRef = useRef<(answer: EditorAdoptAnswer) => void>(() => undefined);
    const taskItemRefocusBridge = useMemo(() => (
        new BridgeExtension({
            forceName: 'vaultoTaskItemRefocusBridge',
            onEditorMessage: (message: { type?: string; payload?: unknown }, editorBridge) => {
                if (message.type === 'editor-ready') {
                    // tentap's own "editor created" message; tentap handles it too.
                    onEditorPageReadyRef.current?.();
                    return false;
                }
                if (message.type === PRIMER_HANDOVER_MESSAGE_TYPE) {
                    console.log('[RichTextEditor] Primer text in the editor', message.payload);
                    onPrimerHandoverLandedRef.current?.(message.payload);
                    return true;
                }
                if (message.type === EDITOR_SNAPSHOT_MESSAGE_TYPE) {
                    if (typeof message.payload === 'string') onEditorSnapshotRef.current?.(message.payload);
                    return true;
                }
                if (message.type === EDITOR_ADOPT_MESSAGE_TYPE) {
                    onAdoptAnswerRef.current(message.payload as EditorAdoptAnswer);
                    return true;
                }
                if (message.type === HORIZONTAL_SWIPE_MESSAGE_TYPE) {
                    const direction = message.payload === 1 ? 1 : -1;
                    onHorizontalSwipeRef.current?.(direction);
                    return true;
                }
                if (message.type === TASK_ITEM_TOGGLED_WHILE_IDLE_MESSAGE_TYPE) {
                    editorBridge.blur();
                    onChecklistToggledWhileIdleRef.current?.();
                    return true;
                }

                if (message.type !== TASK_ITEM_REFOCUS_MESSAGE_TYPE) {
                    return false;
                }

                setTimeout(() => {
                    editorBridge.focus(undefined);
                }, 30);

                return true;
            },
        })
    ), []);

    const renderedExternalHtml = useMemo(
        () => richContentToEditorHtml(initialContent),
        [initialContent]
    );
    const initialEditorHtmlRef = useRef(renderedExternalHtml);
    const bridgeInitialContent = renderedExternalHtml;
    // An editor mounted again over a note with text (back from Markdown) has no
    // primer: the primer's text would replace the note.
    const [autoFocusPending, setAutoFocusPending] = useState(() => autoFocus && !hasMeaningfulRichContent(initialContent));
    const startsWithPrimerRef = useRef(autoFocusPending);
    // On iOS starting a page holds up the main thread: the field gets the
    // keyboard first, then the page starts.
    const [pageMayStart, setPageMayStart] = useState(() => Platform.OS !== 'ios' || !autoFocusPending);
    useEffect(() => {
        if (pageMayStart) return undefined;
        const timer = setTimeout(() => setPageMayStart(true), PAGE_AFTER_KEYBOARD_MS);
        return () => clearTimeout(timer);
    }, [pageMayStart]);
    const contentChecklistScaleFactor = useMemo(() => (
        lockedChecklistScaleFactor
            ?? (autoScalingEnabled
                ? resolveChecklistScaleFactor(countChecklistItems(bridgeInitialContent), true)
                : 1)
    ), [autoScalingEnabled, bridgeInitialContent, lockedChecklistScaleFactor]);
    const initialEditorCssRef = useRef<string | null>(null);
    if (initialEditorCssRef.current === null) {
        initialEditorCssRef.current = getEditorCss(baseFontSize, contentChecklistScaleFactor, contentBottomPadding);
    }
    const initialTaskListCssRef = useRef<string | null>(null);
    if (initialTaskListCssRef.current === null) {
        initialTaskListCssRef.current = getChecklistCss(baseFontSize, contentChecklistScaleFactor);
    }
    // The placeholder must be part of the initial extension config: tentap's
    // runtime setPlaceholder only swaps the option without redrawing, so a
    // fresh note kept showing tentap's built-in English "Write something ...".
    const initialPlaceholderRef = useRef(placeholder || '');
    const editorBridgeExtensions = useMemo(() => (
        [
            ...TenTapStartKit.filter((extension) => (
                extension.name !== TaskListBridge.name && extension.name !== PlaceholderBridge.name
            )),
            PlaceholderBridge.configureExtension({ placeholder: initialPlaceholderRef.current }),
            TaskListBridge.configureCSS(initialTaskListCssRef.current || ''),
            taskItemRefocusBridge,
            getAudioEmbedBridge(onAudioAction),
            getDrawingBridge(onDrawingOpen),
        ]
    ), [onAudioAction, onDrawingOpen, taskItemRefocusBridge]);
    // The task-item and audio-card scripts ship inside the page as well: injectJS only runs
    // once the bridge reports ready, seconds after open, and a checkbox tapped
    // before that still switched the note into edit mode. Its install flag
    // keeps the later injectJS call from adding the listeners twice.
    const editorSourceHtml = useMemo(() => {
        // Dark pictures for the drawings already in the note, in the page itself:
        // the bridge reports ready only after the first edit (same tag as injectCSS).
        const darkDrawingCss = isDarkScheme()
            ? darkDrawingRulesFor(drawingSrcsIn(bridgeInitialContent), darkDrawingRulesRef.current)
            : '';
        lastDarkDrawingCssRef.current = darkDrawingCss;
        // The extensions' styles too, under the names tentap gives them once the
        // page has loaded: the first paint already has the final look.
        const extensionCss = new Map(editorBridgeExtensions.map((extension) => [extension.name, extension.extendCSS || '']));
        const extensionStyles = Array.from(extensionCss)
            .filter(([, css]) => css.trim())
            .map(([name, css]) => `<style data-tag="${name}">${css}</style>`)
            .join('');
        // A new note has no text to show, and its typing waits for the editor.
        const source = startsWithPrimerRef.current ? tentapEditorHtml : withFirstPaint(tentapEditorHtml);
        return injectEditorCssIntoSource(source, initialEditorCssRef.current || '')
            .replace('</head>', () => `${extensionStyles}</head>`)
            .replace('</head>', `${darkDrawingCss ? `<style data-tag="vaulto-dark-drawings">${darkDrawingCss}</style>` : ''}<script>${getTaskItemRefocusJs()}</script><script>${getAudioEmbedRuntimeJs()}</script><script>${getDrawingRuntimeJs()}</script><script>${getTagHighlightJs(colors.primary)}</script><script>${getEditorSnapshotJs()}</script>${autoFocus ? `<script>${getReportReadyJs()}</script>` : ''}</head>`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const editorTheme = useMemo(() => ({
        webview: {
            backgroundColor: colors.background,
        },
        webviewContainer: {
            backgroundColor: colors.background,
        },
    }), []);

    // What a page shows by itself. Under the primer it starts blank: the screen's
    // content is then an older copy of the primer's text, and a page that began
    // with it got the text a second time at the handover, or passed it off as an
    // edit made after a transcript was loaded.
    // Once the page has started, it stays what this page began with: it goes
    // to the WebView as a script with the whole note, and every edit of a long
    // note sent all of it to the native side again for nothing.
    const pageStartRef = useRef<{ generation: number; html: string; started: boolean }>({ generation: -1, html: '', started: false });
    if (pageStartRef.current.generation !== pageGeneration || !pageStartRef.current.started) {
        pageStartRef.current = {
            generation: pageGeneration,
            html: startsWithPrimerRef.current && (pageGeneration === 0 || autoFocusPending)
                ? initialEditorHtmlRef.current
                : bridgeInitialContent,
            started: false,
        };
    }
    const pageStartHtml = pageStartRef.current.html;
    const latestEditor = useEditorBridge({
        autofocus: false,
        avoidIosKeyboard: true,
        bridgeExtensions: editorBridgeExtensions,
        customSource: editorSourceHtml,
        initialContent: pageStartHtml,
        theme: editorTheme,
    });
    // tentap returns a new object on every render, all of them working on the
    // same refs. Kept as one: with a new one per keystroke the page got its
    // styles and scripts again each time (all of a long note laid out anew),
    // and was asked for its whole text once per letter instead of once per pause.
    const editor = useMemo(
        () => latestEditor,
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [editorBridgeExtensions, editorSourceHtml, editorTheme, pageStartHtml]
    );

    const editorState = useBridgeState(editor) as Record<string, any>;
    // The bridge is ready, and so is the page now mounted (a replaced page
    // needs its styles and scripts again).
    const bridgeReady = !!editorState.isReady && (pageGeneration === 0 || editorPageReady);
    // ---- Which text of the note the page shows (the original or a version).
    // The page shows a text only once it has gone through everything sent to it
    // before. Until it answers a question asked after that text was sent, its
    // reports may still be about the text before: taken for edits of the new
    // one, they put one version's text into the other.
    const textKeyRef = useRef(textKey);
    /** Counts the loads that changed the version. */
    const versionLoadRef = useRef(0);
    /** `versionLoadRef` when the page now shown was mounted. */
    const mountedAtLoadRef = useRef(0);
    /**
     * The texts of versions left that the page may still show, oldest first;
     * `load`: the one that replaced it. No edit is taken from an `isStart`
     * one: what a new page shows before it gets the note.
     */
    const leftTextsRef = useRef<{
        key?: string;
        html: string;
        load: number;
        isStart?: boolean;
        /** Texts the page had not taken yet when it was left, and what it showed then. */
        adopts?: EditorAdopt[];
        page?: string;
    }[]>([]);
    const onLeftTextEditRef = useRef<(html: string, isShown: boolean) => void>(() => undefined);
    /** The page's HTML; `isLeft`: of a version that was left after the question. */
    const askPage = useCallback(async (): Promise<{ html: string; isLeft: boolean }> => {
        const asked = versionLoadRef.current;
        const hasNote = !pageDownRef.current;
        const html = await editor.getHTML();
        leftTextsRef.current = leftTextsRef.current.filter(({ load }) => load > asked);
        const isLeft = asked !== versionLoadRef.current;
        if (isLeft && hasNote) onLeftTextEditRef.current(html, true);
        return { html, isLeft };
    }, [editor]);
    /** Counts the texts the editor went over to: loaded, or answered by the page. */
    const textStampRef = useRef(0);
    /** The last answer `editorHtml` got, and its count. */
    const pulledRef = useRef<{ html?: string; stamp: number }>({ stamp: 0 });
    const pulledEditor = useMemo(() => Object.assign(Object.create(editor) as typeof editor, {
        getHTML: async () => {
            const { html, isLeft } = await askPage();
            // Never answered: it is not this text's.
            if (isLeft) return new Promise<string>(() => undefined);
            textStampRef.current += 1;
            pulledRef.current = { html, stamp: textStampRef.current };
            return html;
        },
    }), [askPage, editor]);
    const editorHtml = useEditorContent(pulledEditor, {
        type: 'html',
        debounceInterval: 150,
    });
    const editorText = useEditorContent(editor, {
        type: 'text',
        debounceInterval: 80,
    });

    // React can echo a debounced edit after the WebView has moved on.
    // Never feed that snapshot back through setContent and reset the caret.
    // That goes for every text the screen gets from here, also one it asks for:
    // a save on a busy phone takes the page's last copy and keeps it as its
    // state. Taken for a text to load, that copy replaced what had been typed
    // since ("[ ] milk", "eggs", "after" was left without "eggs").
    const pendingEchoes = useRef<string[]>([]);
    const pendingDrawingCommands = useRef(new Map<string, { src: string | null; anchor: DrawingHtmlAnchor | null }>());
    const drawingCommandsOn = (html: string, acknowledge: boolean): string => {
        pendingDrawingCommands.current.forEach(({ src, anchor }, id) => {
            // Held already: another copy of the drawing (pasted) is not to become this one.
            const patched = src !== null && html.includes(src) ? html : upsertDrawingInHtml(html, id, src, anchor);
            if (acknowledge && patched === html) pendingDrawingCommands.current.delete(id);
            html = patched;
        });
        return html;
    };
    /** What the page shows is done, also when nothing else changed in it: kept, a drawing deleted later came back. */
    const drawingCommandsSeen = (page: string) => {
        pendingDrawingCommands.current.forEach(({ src }, id) => {
            if (src !== null && page.includes(src)) pendingDrawingCommands.current.delete(id);
        });
    };
    const givenToScreen = (html: string): string => {
        if (pendingEchoes.current[pendingEchoes.current.length - 1] !== html) {
            pendingEchoes.current.push(html);
        }
        return html;
    };
    const reportEdit = (html: string) => {
        typedSinceLoadRef.current = true;
        onChange(givenToScreen(drawingCommandsOn(html, true)), textKeyRef.current);
    };
    /** The screen's text the editor last took in; null: whatever comes next is to be loaded. */
    const lastExternalContentRef = useRef<string | null>(initialContent);
    /** The page was typed in since its last load, as far as it reported (for the log). */
    const typedSinceLoadRef = useRef(false);
    const lastHtmlRef = useRef(initialEditorHtmlRef.current);
    const latestHtmlRef = useRef(initialEditorHtmlRef.current);
    const lastReparseTriggerRef = useRef(reparseTrigger);
    /** Texts the screen has loaded itself (setContent, adoptContent), ahead of its render. */
    const screenLoadsRef = useRef(0);
    const pendingProgrammaticHtmlRef = useRef<string | null>(null);
    // What the editor showed before the pending programmatic load: a late
    // report of it is stale, not an edit.
    const htmlBeforeProgrammaticRef = useRef<string | null>(null);
    /** Also as the page writes it: a stored Markdown list comes back as other HTML. */
    const isTextBeforeLoad = (html: string): boolean => (
        htmlBeforeProgrammaticRef.current !== null && isSameText(htmlBeforeProgrammaticRef.current, html)
    );
    /**
     * The load under way is a text that came from elsewhere and could not go
     * into the page beside its text (the page is new, or shows another version):
     * the note it was made from, what the page has shown since before it, and it.
     */
    const adoptedLoadRef = useRef<{ base: string; shown: string[]; loaded: string; typed?: EditorAdopt } | null>(null);
    /**
     * Texts from elsewhere the page has not taken yet, oldest first
     * (editorAdopt.ts). Until it says so, its reports are of the note without
     * them; the note the screen gets has them (withAdopts).
     */
    const adoptsRef = useRef<EditorAdopt[]>([]);
    const adoptIdRef = useRef(0);
    const adoptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const adoptReportTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    /** The page's own text, as it last reported it. */
    const pageHtmlRef = useRef(initialEditorHtmlRef.current);
    const pendingFlushTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    /** Since when the screen has not been told of the typing. */
    const unreportedSinceRef = useRef<number | null>(null);
    const loadCheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const unmountedRef = useRef(false);
    useEffect(() => {
        unmountedRef.current = false;
        return () => {
            unmountedRef.current = true;
            [loadCheckTimerRef, adoptTimerRef, adoptReportTimerRef].forEach((timerRef) => {
                if (timerRef.current) clearTimeout(timerRef.current);
            });
        };
    }, []);
    const lastFocusedRef = useRef(false);
    const editorApi = editor as typeof editor & {
        setPlaceholder?: (value: string) => void;
        injectCSS?: (css: string, tag?: string) => void;
        injectJS?: (js: string) => void;
        setImage?: (src: string) => void;
    };
    const normalizeEditorHtml = useCallback((html: unknown): string => {
        if (typeof html !== 'string') {
            return '<p></p>';
        }

        const trimmed = html.trim();
        if (!trimmed) {
            return '<p></p>';
        }

        return normalizeRichHighlightColors(stripTransientAudioEmbedState(trimmed));
    }, []);
    // Only the latest copy is kept (what a background save reads); the normal
    // pull below still drives onChange. A late copy of the text shown before
    // a programmatic load is not an edit.
    // Kept apart from latestHtmlRef: a slower pull can land after it and is older.
    onEditorSnapshotRef.current = (html: string) => {
        let nextHtml = normalizeEditorHtml(html);
        if (leftTextsRef.current.length > 0) {
            // What it is of the new text is in the answer the page still owes.
            onLeftTextEditRef.current(nextHtml, false);
            return;
        }
        if (pendingProgrammaticHtmlRef.current !== null && isTextBeforeLoad(nextHtml)) return;
        if (editorReportIsStale(nextHtml)) return;
        pageHtmlRef.current = nextHtml;
        nextHtml = keepWithAdoptedText(nextHtml) ?? withAdopts(nextHtml);
        snapshotHtmlRef.current = nextHtml;
        if (nextHtml === primerReportGateRef.current.before) {
            // All text was deleted right after the handover. The report of it
            // looks like the one from before (isReportFromBeforeHandover), so
            // this copy is the edit, unless typing goes on.
            if (primerEmptiedTimerRef.current) clearTimeout(primerEmptiedTimerRef.current);
            primerEmptiedTimerRef.current = setTimeout(() => {
                primerEmptiedTimerRef.current = null;
                if (snapshotHtmlRef.current !== nextHtml || nextHtml === lastHtmlRef.current) return;
                primerReportGateRef.current.before = null;
                latestHtmlRef.current = nextHtml;
                lastHtmlRef.current = nextHtml;
                reportEdit(nextHtml);
            }, 500);
        }
    };
    const currentEditorHtml = useMemo(() => (
        editorHtml ? normalizeEditorHtml(editorHtml) : bridgeInitialContent
    ), [bridgeInitialContent, editorHtml, normalizeEditorHtml]);
    // Dark mode: drawings get their dark picture (highlighters keep their
    // colour) from a stylesheet; rules are cached per drawing src, so typing
    // does not rebuild SVGs (see darkDrawingCssRule).
    useEffect(() => {
        if (!bridgeReady || typeof currentEditorHtml !== 'string') return;
        if (!isDarkScheme()) {
            if (!lastDarkDrawingCssRef.current) return;
            lastDarkDrawingCssRef.current = '';
            editorApi.injectCSS?.('', 'vaulto-dark-drawings');
            return;
        }
        const cache = darkDrawingRulesRef.current;
        const srcs = drawingSrcsIn(currentEditorHtml);
        const rules = darkDrawingRulesFor(srcs, cache);
        if (cache.size > srcs.length + 20) {
            const keep = new Set(srcs);
            Array.from(cache.keys()).forEach((key) => { if (!keep.has(key)) cache.delete(key); });
        }
        if (rules === lastDarkDrawingCssRef.current) return;
        lastDarkDrawingCssRef.current = rules;
        editorApi.injectCSS?.(rules, 'vaulto-dark-drawings');
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentEditorHtml, bridgeReady, scheme]);
    const checklistSourceHtml = typeof currentEditorHtml === 'string'
        ? currentEditorHtml
        : bridgeInitialContent;
    const checklistScaleFactor = useMemo(() => (
        lockedChecklistScaleFactor
            ?? (autoScalingEnabled
                ? resolveChecklistScaleFactor(countChecklistItems(checklistSourceHtml), true)
                : 1)
    ), [autoScalingEnabled, checklistSourceHtml, lockedChecklistScaleFactor]);
    const resolvedPlaceholder = useMemo(
        () => resolveEditorPlaceholder(checklistSourceHtml, placeholder),
        [checklistSourceHtml, placeholder]
    );

    /** The note, of what the page reports before it has taken `adopts`. */
    const withAdopts = (html: string, adopts = adoptsRef.current): string => (
        adopts.reduce((mine, { base, next }) => mergeNoteText({ base, mine, theirs: next }), html)
    );

    /** The screen gets the note as it now is: the caller may be the screen in the middle of its own save. */
    const reportNoteSoon = () => {
        if (adoptReportTimerRef.current) return;
        adoptReportTimerRef.current = setTimeout(() => {
            adoptReportTimerRef.current = null;
            const html = snapshotHtmlRef.current ?? latestHtmlRef.current;
            if (leftTextsRef.current.length > 0 || isSameText(lastHtmlRef.current, html)) return;
            // An answer of the page from before is older.
            textStampRef.current += 1;
            latestHtmlRef.current = html;
            lastHtmlRef.current = html;
            reportEdit(html);
        }, 300);
    };

    const queueAdopt = (base: string, next: string): EditorAdopt => {
        adoptIdRef.current += 1;
        const adopt = { id: adoptIdRef.current, base, next, sent: false };
        adoptsRef.current = [...adoptsRef.current, adopt];
        sendAdopts();
        return adopt;
    };

    /** Again until the page answers: one still starting hears nothing. It takes each text once. */
    const sendAdopts = (attempt = 0) => {
        if (adoptTimerRef.current) clearTimeout(adoptTimerRef.current);
        adoptTimerRef.current = null;
        if (adoptsRef.current.length === 0) return;
        // A whole text on its way to the page comes first.
        const waits = pendingProgrammaticHtmlRef.current !== null || pageDownRef.current || readyGenerationRef.current !== pageGenerationRef.current;
        if (!waits) {
            adoptsRef.current.forEach((adopt) => {
                // One already sent is on its way unless this is a new try.
                if (adopt.sent && attempt === 0) return;
                adopt.sent = true;
                editorApi.injectJS?.(buildAdoptJs(adopt));
            });
        }
        adoptTimerRef.current = setTimeout(() => sendAdopts(waits ? 0 : attempt + 1), waits ? 200 : Math.min(3000 * 2 ** attempt, 24000));
    };

    onAdoptAnswerRef.current = ({ id, html, error }) => {
        const left = leftTextsRef.current[0];
        if (left) {
            // Of the version that was left: the page went over to the next one after this.
            if (!left.adopts?.some((adopt) => adopt.id === id) || typeof html !== 'string') return;
            left.adopts = left.adopts.filter((adopt) => adopt.id > id);
            onLeftTextEditRef.current(html, true);
            return;
        }
        if (!adoptsRef.current.some((adopt) => adopt.id === id)) return;
        if (typeof html !== 'string') {
            console.warn('[RichTextEditor] The page could not take a text beside its own; loading the note', { error });
            const note = snapshotHtmlRef.current ?? latestHtmlRef.current;
            adoptsRef.current = [];
            lastHtmlRef.current = pageHtmlRef.current;
            applyProgrammaticContent(note, note);
            reportEdit(note);
            return;
        }
        adoptsRef.current = adoptsRef.current.filter((adopt) => adopt.id > id);
        const page = normalizeEditorHtml(html);
        const note = withAdopts(page);
        console.log('[RichTextEditor] The page took a text beside its own', { chars: page.length, waiting: adoptsRef.current.length });
        textStampRef.current += 1;
        pageHtmlRef.current = page;
        snapshotHtmlRef.current = note;
        latestHtmlRef.current = note;
        if (isSameText(lastHtmlRef.current, note)) lastHtmlRef.current = note;
        else reportNoteSoon();
        sendAdopts();
    };

    /**
     * Keys typed while an adopted text was loading into the page: the load
     * replaces them there, so they go in after it. Returns what the note holds,
     * or null for a report that is not about such keys.
     */
    const keepWithAdoptedText = (html: string): string | null => {
        const load = adoptedLoadRef.current;
        if (!load || pendingProgrammaticHtmlRef.current === null) return null;
        if (editDuringLoads([...load.shown, load.loaded], html) === null) return null;
        if (load.shown.some((shown) => isEditorRenderingOf(shown, html))) return latestHtmlRef.current;
        load.shown = [...load.shown.slice(-30), html];
        const next = mergeNoteText({ base: load.base, mine: html, theirs: load.loaded });
        if (load.typed) load.typed.next = next;
        else {
            // Ahead of the texts that came after the load.
            const later = adoptsRef.current;
            adoptsRef.current = [];
            load.typed = queueAdopt(load.loaded, next);
            adoptsRef.current = [load.typed, ...later];
            // The page takes them by their number.
            adoptsRef.current.forEach((adopt) => { adoptIdRef.current += 1; adopt.id = adoptIdRef.current; });
        }
        const note = withAdopts(load.loaded);
        latestHtmlRef.current = note;
        reportNoteSoon();
        return note;
    };

    /** The page heard nothing of the adopted load and was typed in: the text goes in beside that. */
    const adoptInsteadOfLoad = (page: string): boolean => {
        const load = adoptedLoadRef.current;
        if (!load || editDuringLoads([...load.shown, load.loaded], page) === null) return false;
        const later = adoptsRef.current.filter((adopt) => adopt !== load.typed);
        adoptedLoadRef.current = null;
        pendingProgrammaticHtmlRef.current = null;
        adoptsRef.current = [];
        const first = queueAdopt(load.base, load.loaded);
        adoptsRef.current = [first, ...later];
        later.forEach((adopt) => { adoptIdRef.current += 1; adopt.id = adoptIdRef.current; });
        const note = withAdopts(page);
        snapshotHtmlRef.current = note;
        latestHtmlRef.current = note;
        reportNoteSoon();
        sendAdopts();
        return true;
    };

    /** `content`, made from `base`, came to the note from elsewhere: it goes into the page beside what is typed there. */
    const adoptProgrammaticContent = (content: string, key = textKeyRef.current, base?: string) => {
        const note = snapshotHtmlRef.current ?? latestHtmlRef.current;
        const from = base === undefined ? note : richContentToEditorHtml(base);
        if (key !== textKeyRef.current || primerActive() || primerOwnsContentRef.current !== null || pageDownRef.current || newNotePageLoading()) {
            const typed = snapshotHtmlRef.current;
            applyProgrammaticContent(content, undefined, key);
            const loaded = pendingProgrammaticHtmlRef.current;
            const before = htmlBeforeProgrammaticRef.current;
            if (loaded !== null && before !== null) {
                adoptedLoadRef.current = { base: typed ?? before, shown: [before, ...(typed === null ? [] : [typed])], loaded };
            }
            return;
        }
        const next = richContentToEditorHtml(content);
        lastExternalContentRef.current = content;
        if (isSameText(from, next)) return;
        const merged = mergeNoteText({ base: from, mine: note, theirs: next });
        textStampRef.current += 1;
        if (pendingFlushTimeoutRef.current) {
            clearTimeout(pendingFlushTimeoutRef.current);
            pendingFlushTimeoutRef.current = null;
        }
        // The screen has `content`; keys it was not told of follow.
        lastHtmlRef.current = next;
        latestHtmlRef.current = merged;
        snapshotHtmlRef.current = merged;
        queueAdopt(from, next);
        if (!isSameText(next, merged)) reportNoteSoon();
    };

    // The page reported this while it may still show a version that was left
    // (`isShown`: it surely does). Keys typed into that version, late on a busy
    // phone, go where they were typed.
    onLeftTextEditRef.current = (reported: string, isShown: boolean) => {
        const [left, following] = leftTextsRef.current;
        const page = normalizeEditorHtml(reported);
        const now = latestHtmlRef.current;
        if (!left || left.isStart) return;
        if (!isShown && !isEditOfTextBefore(left.page ?? left.html, following?.html ?? pendingProgrammaticHtmlRef.current ?? now, page)) return;
        // Texts it had not taken yet are of that version all the same; the ones waiting now are of another.
        const html = withAdopts(page, left.adopts ?? []);
        if (left.adopts) left.page = page;
        if (isSameText(left.html, html)) return;
        const base = left.html;
        left.html = html;
        if (left.key !== textKeyRef.current) {
            onChange(html, left.key, base);
            return;
        }
        // Left and opened again meanwhile: the page is still to get it, without these keys.
        const kept = mergeNoteText({ base, mine: html, theirs: now });
        if (isSameText(now, kept)) return;
        adoptProgrammaticContent(kept);
        reportEdit(lastHtmlRef.current);
    };

    /** The text of an Undo/Redo step on its way into the page: it goes in as a change (editorStep.ts). */
    const stepHtmlRef = useRef<string | null>(null);
    const sendWholeText = (html: string) => {
        if (stepHtmlRef.current === html && editorApi.injectJS) editorApi.injectJS(buildStepJs(html));
        else editor.setContent(html);
    };

    const applyProgrammaticContent = (content: string, nextHtmlOverride?: string, key = textKeyRef.current, isStep = false) => {
        const nextHtml = nextHtmlOverride ?? richContentToEditorHtml(content);
        const isOtherText = key !== textKeyRef.current;

        if (isOtherText) {
            const unreported = snapshotHtmlRef.current;
            versionLoadRef.current += 1;
            const left = { key: textKeyRef.current, html: lastHtmlRef.current, load: versionLoadRef.current, ...(adoptsRef.current.length ? { adopts: adoptsRef.current, page: pageHtmlRef.current } : {}) };
            if (!pageDownRef.current) leftTextsRef.current.push(left);
            pendingDrawingCommands.current.clear();
            textKeyRef.current = key;
            if (unreported !== null && !isSameText(left.html, unreported)) {
                // The last keys, still on their way to the screen.
                const base = left.html;
                left.html = unreported;
                onChange(unreported, left.key, base);
            }
        } else if (
            // An Undo straight after typing: the last text reported is the one to go back to.
            (nextHtml === lastHtmlRef.current && !(isStep && snapshotHtmlRef.current !== null && snapshotHtmlRef.current !== nextHtml))
            || (primerActive() && isPrimerEcho(nextHtml, richContentToEditorHtml(primerTextToHtml(primerTextRef.current))))
        ) {
            lastExternalContentRef.current = content;
            return;
        }
        // Lengths only. `by`: a call of the screen, or a render with a text the editor did not know.
        console.log('[RichTextEditor] Loading a text into the page', {
            by: nextHtmlOverride === undefined ? 'call' : 'render',
            otherVersion: isOtherText,
            chars: nextHtml.length,
            shown: (snapshotHtmlRef.current ?? latestHtmlRef.current).length,
            typed: typedSinceLoadRef.current || (snapshotHtmlRef.current !== null && snapshotHtmlRef.current !== lastHtmlRef.current),
        });
        typedSinceLoadRef.current = false;
        // The whole note is on its way: what was to go into the page before is in it, or given up.
        adoptedLoadRef.current = null;
        adoptsRef.current = [];
        const keyboardOnPrimer = supersedePrimer();
        stepHtmlRef.current = isStep && !isOtherText && !keyboardOnPrimer ? nextHtml : null;
        primerIsPartRef.current = true;
        textStampRef.current += 1;

        if (pendingFlushTimeoutRef.current) {
            clearTimeout(pendingFlushTimeoutRef.current);
            pendingFlushTimeoutRef.current = null;
        }

        if (pendingProgrammaticHtmlRef.current === null) {
            htmlBeforeProgrammaticRef.current = lastHtmlRef.current;
        }
        pendingProgrammaticHtmlRef.current = nextHtml;
        latestHtmlRef.current = nextHtml;
        snapshotHtmlRef.current = null;
        lastHtmlRef.current = nextHtml;
        lastExternalContentRef.current = content;
        sendWholeText(nextHtml);
        if (isOtherText) void askPage().catch(() => undefined);
        if (keyboardOnPrimer) {
            // The caret goes to the end of the loaded text, then the keyboard.
            requestHandover({ text: '', focus: true, selection: null });
        }

        // When Tiptap's rendering equals what the editor already reported, no
        // new content report arrives to clear the pending load; every later
        // edit was then dropped as "still loading" (not saved, not undoable).
        // Confirm the rendering directly instead, and send the text again if
        // the page never got it (see editorLoad.ts).
        followProgrammaticLoad(nextHtml);
    };

    /** The page shows the text it was sent, as it writes it. */
    const loadLanded = (page: string) => {
        pendingProgrammaticHtmlRef.current = null;
        adoptedLoadRef.current = null;
        pageHtmlRef.current = page;
        drawingCommandsSeen(page);
        const note = withAdopts(page);
        latestHtmlRef.current = note;
        if (adoptsRef.current.length === 0 || isSameText(lastHtmlRef.current, note)) lastHtmlRef.current = note;
        else reportNoteSoon();
        sendAdopts();
    };

    const followProgrammaticLoad = (nextHtml: string, attempt = 0) => {
        if (loadCheckTimerRef.current) {
            clearTimeout(loadCheckTimerRef.current);
            loadCheckTimerRef.current = null;
        }
        const delay = editorLoadCheckDelay(attempt);
        if (delay === null) {
            console.warn('[RichTextEditor] The editor page never confirmed a loaded text');
            return;
        }
        loadCheckTimerRef.current = setTimeout(async () => {
            loadCheckTimerRef.current = null;
            if (pendingProgrammaticHtmlRef.current !== nextHtml) {
                return;
            }
            const html = await Promise.race([
                askPage().then((answer) => (answer.isLeft ? undefined : answer.html)).catch(() => undefined),
                new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), EDITOR_LOAD_ANSWER_MS); }),
            ]);
            // Another load took over (it has its own check), or the screen closed.
            if (pendingProgrammaticHtmlRef.current !== nextHtml || loadCheckTimerRef.current || unmountedRef.current) {
                return;
            }
            const shown = typeof html === 'string' ? normalizeEditorHtml(html) : undefined;
            const step = editorLoadStep({ loaded: nextHtml, before: htmlBeforeProgrammaticRef.current, shown });
            if (step === 'landed' && shown !== undefined) {
                textStampRef.current += 1;
                loadLanded(shown);
                return;
            }
            if (step === 'edited') {
                if (shown !== undefined) adoptInsteadOfLoad(shown);
                return;
            }
            if (step === 'resend') {
                console.warn(`[RichTextEditor] The editor page missed a loaded text; sent again (check ${attempt + 1})`);
                sendWholeText(nextHtml);
            }
            followProgrammaticLoad(nextHtml, attempt + 1);
        }, delay);
    };

    const flushPendingContent = async (): Promise<string> => {
        if (primerOwnsContentRef.current !== null || primerActive()) {
            if (primerActive()) {
                // Keys typed just before a back press can reach the primer
                // after it: let its text settle first.
                primerSettlingRef.current += 1;
                try {
                    const startedAt = Date.now();
                    for (;;) {
                        const wait = primerSettleWait({
                            now: Date.now(),
                            startedAt,
                            lastTypedAt: primerLastTypedAtRef.current,
                        });
                        if (wait <= 0) {
                            break;
                        }
                        await new Promise<void>((resolve) => setTimeout(resolve, wait));
                    }
                } finally {
                    primerSettlingRef.current -= 1;
                }
            }
            // The primer's text is the note: report it now, not the editor's
            // (still empty) page.
            primerMirrorFlushRef.current?.();
            if (primerActive()) {
                return lastHtmlRef.current;
            }
        }
        if (pageDownRef.current || newNotePageLoading()) {
            // The page is gone, or not up yet (it would never answer): the
            // note is what it last held, or a load it did not get to show.
            // A pushed copy is newer than a load it came after (a copy of the
            // text from before the load is never kept), as in contentForNewPage.
            const snapshot = snapshotHtmlRef.current;
            const held = snapshot ?? pendingProgrammaticHtmlRef.current ?? latestHtmlRef.current;
            if (held !== lastHtmlRef.current && (snapshot !== null || pendingProgrammaticHtmlRef.current === null)) {
                lastHtmlRef.current = held;
                reportEdit(held);
            }
            return held;
        }
        const answer = await askPage();
        const page = normalizeEditorHtml(answer.html);
        if (answer.isLeft || editorReportIsStale(page)) {
            return lastHtmlRef.current;
        }
        if (
            pendingProgrammaticHtmlRef.current !== null
            && isTextBeforeLoad(page)
            && !isEditorRenderingOf(pendingProgrammaticHtmlRef.current, page)
        ) {
            // The page does not show the loaded text yet. The note is that text:
            // answering with the old page saved a transcript as an empty note.
            return latestHtmlRef.current;
        }
        textStampRef.current += 1;
        pageHtmlRef.current = page;
        drawingCommandsSeen(page);

        if (pendingFlushTimeoutRef.current) {
            clearTimeout(pendingFlushTimeoutRef.current);
            pendingFlushTimeoutRef.current = null;
        }

        if (pendingProgrammaticHtmlRef.current !== null) {
            if (isEditorRenderingOf(pendingProgrammaticHtmlRef.current, page)) {
                loadLanded(page);
                return latestHtmlRef.current;
            }
            const withTyped = keepWithAdoptedText(page);
            if (withTyped !== null) return withTyped;
            // Neither the old text nor the loaded one: an edit made after the load.
            pendingProgrammaticHtmlRef.current = null;
        }
        const nextHtml = withAdopts(page);
        latestHtmlRef.current = nextHtml;

        if (nextHtml !== lastHtmlRef.current) {
            lastHtmlRef.current = nextHtml;
            reportEdit(nextHtml);
        }

        return nextHtml;
    };

    useEffect(() => {
        if (!bridgeReady) {
            return;
        }

        editorApi.setPlaceholder?.(resolvedPlaceholder);
        editorApi.injectCSS?.(
            getEditorCss(baseFontSize, checklistScaleFactor, contentBottomPadding),
            'vaulto-editor-minimal-css'
        );
        editorApi.injectJS?.(getTaskItemRefocusJs());
        editorApi.injectJS?.(getAudioEmbedRuntimeJs());
        editorApi.injectJS?.(getDrawingRuntimeJs());

        const caretInset = Math.max(0, Math.round(contentBottomPadding));
        editorApi.injectJS?.(getCaretVisibilityJs());
        editorApi.injectJS?.(`window.__vaultoSetCaretInsetBottom?.(${caretInset}); true;`);

        // ProseMirror's own scrollIntoView (typing/Enter) honours this margin.
        // Tentap re-sends 44px/0px for Android 200ms after every render, so
        // assert our value both immediately and after its timer has fired.
        editor.updateScrollThresholdAndMargin(caretInset);
        const thresholdTimer = setTimeout(() => {
            editor.updateScrollThresholdAndMargin(caretInset);
        }, 400);

        return () => {
            clearTimeout(thresholdTimer);
        };
    }, [baseFontSize, bridgeReady, checklistScaleFactor, contentBottomPadding, editor, editorApi, resolvedPlaceholder, scheme]);
    // Tentap writes its own margin again whenever the keyboard comes or goes
    // (200 ms after it on Android): ours goes after it.
    useEffect(() => {
        if (!bridgeReady) return undefined;
        const caretInset = Math.max(0, Math.round(contentBottomPadding));
        let timer: ReturnType<typeof setTimeout> | null = null;
        const assertMargin = () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => editor.updateScrollThresholdAndMargin(caretInset), 400);
        };
        const subscriptions = [
            Keyboard.addListener('keyboardDidShow', assertMargin),
            Keyboard.addListener('keyboardDidHide', assertMargin),
        ];
        return () => {
            if (timer) clearTimeout(timer);
            subscriptions.forEach((subscription) => subscription.remove());
        };
    }, [bridgeReady, contentBottomPadding, editor]);

    // The bridge reports ready only after the first edit, but the text size can be
    // changed on a note that is only being read: the page gets the styles itself.
    const pageStyleRef = useRef({ baseFontSize, checklistScaleFactor });
    const latestEditorCssRef = useRef('');
    latestEditorCssRef.current = getEditorCss(baseFontSize, checklistScaleFactor, contentBottomPadding);
    const pageStyleStaleRef = useRef(false);
    useEffect(() => {
        const shown = pageStyleRef.current;
        if (shown.baseFontSize === baseFontSize && shown.checklistScaleFactor === checklistScaleFactor) return;
        pageStyleRef.current = { baseFontSize, checklistScaleFactor };
        // Sent again when the page finishes loading, in case it was not there yet.
        pageStyleStaleRef.current = true;
        if (!bridgeReady) editorApi.injectCSS?.(latestEditorCssRef.current, 'vaulto-editor-minimal-css');
    }, [baseFontSize, bridgeReady, checklistScaleFactor, editorApi]);

    /** The colours of the theme now on, for a page that began with the other one's. */
    const paintPage = useCallback(() => {
        editorApi.injectCSS?.(latestEditorCssRef.current, 'vaulto-editor-minimal-css');
        editorApi.injectCSS?.(buildDrawingCss(), DRAWING_STYLE_TAG);
        editorApi.injectCSS?.(getTagColorCss(colors.primary), 'vaulto-tag-color');
        editorApi.injectJS?.(getAudioEmbedPaletteJs());
        // The bridge reports ready only after the first edit (see above).
        const drawings = isDarkScheme() ? darkDrawingRulesFor(drawingSrcsIn(latestHtmlRef.current), darkDrawingRulesRef.current) : '';
        lastDarkDrawingCssRef.current = drawings;
        editorApi.injectCSS?.(drawings, 'vaulto-dark-drawings');
    }, [editorApi]);
    /** The theme the page's source was written in. */
    const sourceSchemeRef = useRef(scheme);
    useEffect(() => {
        if (pageSchemeRef.current === scheme) return;
        pageSchemeRef.current = scheme;
        paintPage();
        // The words in the field keep the colour they were typed in; the page's do not.
        if (primerTextRef.current) onHandedOverPageRef.current(() => undefined);
    }, [paintPage, scheme]);

    // Once per editor: a fresh note opens ready to type. Android does not raise
    // the keyboard for a WebView focused from code, and on both systems the page
    // can take seconds to load, so a visible field over the editor in the same font (the "primer")
    // takes the typing. It keeps it until the typing is over or the page is
    // needed (keyboardPrimer.ts): moving focus between two words lost and
    // reordered keys.
    const autoFocusPendingRef = useRef(autoFocusPending);
    autoFocusPendingRef.current = autoFocusPending;
    const [primerHasText, setPrimerHasText] = useState(false);
    // The page shows the note: the primer only holds the keyboard until focus moves.
    const [primerCleared, setPrimerCleared] = useState(false);
    const keyboardPrimerRef = useRef<TextInput | null>(null);
    const primerTextRef = useRef('');
    const primerSelectionRef = useRef<{ start: number; end: number } | null>(null);
    const primerLastTypedAtRef = useRef<number | null>(null);
    const primerReadyAtRef = useRef<number | null>(null);
    const primerMirrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const primerReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const primerFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const primerUnmountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // The handover the page was asked for last, and how many times.
    const primerRequestRef = useRef({ token: 0, requests: 0 });
    // Moved here from the title before the page was up (insertTextAtCaret): it
    // comes before what is in the field, and shows once the page has the note.
    const primerPrefixRef = useRef('');
    // The page has the text and the caret; Android focus may move to it.
    const primerLandedRef = useRef(false);
    // The mark asked of the page before focus moves (buildPrimerMarkJs); a key
    // typed meanwhile makes it out of date.
    const primerMarkRef = useRef({ token: 0, asked: false, answered: false });
    // The keyboard was put away on purpose: focus does not come back by itself.
    const primerDismissedRef = useRef(false);
    // The screen was told that the text is being typed (onFocus).
    const primerToldFocusRef = useRef(false);
    // HTML the primer reported, to tell its echo from a text loaded by the app.
    const primerReportedRef = useRef<string[]>([]);
    // What the page showed before the handover (isReportFromBeforeHandover).
    const primerReportGateRef = useRef<{ before: string | null }>({ before: null });
    const primerEmptiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // Commands given while the page was still loading: they run on the text
    // once it is there.
    const primerCommandsRef = useRef<(() => void)[]>([]);
    // Markers ("- ", "# ") typed and not yet made into lists by the page.
    const primerMarkersRef = useRef<PrimerMarker[]>([]);
    // The note got words that were not typed into the primer: the page is not
    // checked against the primer's text any more (buildPrimerMarkJs).
    const primerIsPartRef = useRef(false);
    // Timers run after renders: they use the latest editor and callbacks.
    const primerLatestRef = useRef({ editor, editorApi, onChange, onPlainTextChange, onFocus, onBlur });
    primerLatestRef.current = { editor, editorApi, onChange, onPlainTextChange, onFocus, onBlur };
    /** The primer owns the note: its text has not gone to the page. */
    const primerActive = () => autoFocusPendingRef.current && primerForwardedRef.current === null;
    /**
     * The title of a note without text is being written: the field stays for
     * the Enter after it. From the title to the page the keyboard changes its
     * connection slowly, and a key pressed meanwhile was lost ("bdy" for
     * "body"); from field to field it is not.
     */
    const primerWaitsForTitle = () => primerTextRef.current === '' && !!TextInput.State.currentlyFocusedInput();
    /** A new note's first page has not started: it hears no command and answers nothing. */
    const newNotePageLoading = () => startsWithPrimerRef.current && readyGenerationRef.current < 0;

    const clearPrimerTimer = (timerRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>) => {
        if (timerRef.current) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
    };

    const endPrimer = useCallback(() => {
        clearPrimerTimer(primerUnmountTimerRef);
        clearPrimerTimer(primerFocusTimerRef);
        if (autoFocusPendingRef.current) {
            autoFocusPendingRef.current = false;
            setAutoFocusPending(false);
        }
    }, []);

    /** The screen treats the primer's focus as the editor's (no sync into a text being typed). */
    const tellPrimerFocus = useCallback((focused: boolean) => {
        if (primerToldFocusRef.current === focused) {
            return;
        }
        primerToldFocusRef.current = focused;
        if (focused) {
            primerLatestRef.current.onFocus?.();
        } else {
            primerLatestRef.current.onBlur?.();
        }
    }, []);

    const primerMirrorDirtyRef = useRef(false);
    const flushPrimerMirror = useCallback(() => {
        clearPrimerTimer(primerMirrorTimerRef);
        if (!primerMirrorDirtyRef.current) {
            return;
        }
        primerMirrorDirtyRef.current = false;
        const { onChange: report, onPlainTextChange: reportText } = primerLatestRef.current;
        primerReportedRef.current = [...primerReportedRef.current.slice(-39), lastHtmlRef.current];
        // Its echo may come back after the page took over and moved on.
        report(givenToScreen(lastHtmlRef.current));
        reportText?.(primerTextRef.current);
    }, []);
    primerMirrorFlushRef.current = flushPrimerMirror;

    /** The primer's text is the note: what a save or a new page gets, reported shortly. */
    const mirrorPrimerText = useCallback((text: string) => {
        primerOwnsContentRef.current = text;
        const html = richContentToEditorHtml(primerTextToHtml(text));
        lastHtmlRef.current = html;
        latestHtmlRef.current = html;
        snapshotHtmlRef.current = null;
        if (pendingFlushTimeoutRef.current) {
            clearTimeout(pendingFlushTimeoutRef.current);
            pendingFlushTimeoutRef.current = null;
        }
        primerMirrorDirtyRef.current = true;
        clearPrimerTimer(primerMirrorTimerRef);
        primerMirrorTimerRef.current = setTimeout(flushPrimerMirror, 250);
    }, [flushPrimerMirror]);

    const keyboardPassedAtRef = useRef(-Infinity);
    const moveFocusToEditor = useCallback(() => {
        const { editor: bridge } = primerLatestRef.current;
        console.log('[RichTextEditor] Focus moves from the primer to the editor');
        keyboardPassedAtRef.current = Date.now();
        bridge.webviewRef.current?.requestFocus();
        // Moves no caret; keeps tentap's focus state and its delayed request.
        bridge.focus(false);
    }, []);

    /** Android focus follows once the page has the text and no key is under way. */
    const scheduleFocusMove = useCallback(() => {
        clearPrimerTimer(primerFocusTimerRef);
        if (!autoFocusPendingRef.current || primerForwardedRef.current === null || primerUnmountTimerRef.current) {
            return;
        }
        const wait = primerFocusMoveWait({
            landed: primerLandedRef.current,
            lastTypedAt: primerLastTypedAtRef.current,
            now: Date.now(),
        });
        if (wait === null) {
            return;
        }
        if (wait > 0) {
            primerFocusTimerRef.current = setTimeout(scheduleFocusMove, wait);
            return;
        }
        if (keyboardPrimerRef.current?.isFocused()) {
            const mark = primerMarkRef.current;
            if (!mark.asked) {
                primerMarkRef.current = { token: mark.token + 1, asked: true, answered: false };
                primerLatestRef.current.editorApi.injectJS?.(
                    buildPrimerMarkJs(mark.token + 1, primerIsPartRef.current ? null : primerForwardedRef.current)
                );
                return;
            }
            if (!mark.answered) {
                return;
            }
            moveFocusToEditor();
        }
        // Until the primer's blur is reported a last key of it may still come.
        primerUnmountTimerRef.current = setTimeout(endPrimer, 1500);
    }, [endPrimer, moveFocusToEditor]);

    const primerLanded = useCallback(() => {
        clearPrimerTimer(primerReleaseTimerRef);
        // From now on the page's own reports are the note.
        flushPrimerMirror();
        primerOwnsContentRef.current = null;
        primerLandedRef.current = true;
        setPrimerCleared(true);
        scheduleFocusMove();
    }, [flushPrimerMirror, scheduleFocusMove]);

    /**
     * Asks the page to take the text, again until it answers: a page still busy
     * after 4 s was taken for done, and the focus it then got lost keys.
     */
    const requestHandover = useCallback((request: { text: string; focus: boolean; selection: { start: number; end: number } | null }) => {
        const token = primerRequestRef.current.token + 1;
        primerRequestRef.current = { token, requests: 1 };
        primerLandedRef.current = false;
        const inject = primerLatestRef.current.editorApi.injectJS;
        inject?.(buildPrimerHandoverJs({ token, ...request }));
        const checkAnswer = () => {
            primerReleaseTimerRef.current = null;
            // With the primer still there the note is safe in it, and shown: no
            // giving up, a page that lets go of the text would be what is saved.
            if (!autoFocusPendingRef.current && !primerAsksAgain(primerRequestRef.current.requests)) {
                console.warn('[RichTextEditor] The editor page never answered the handover');
                primerLanded();
                return;
            }
            primerRequestRef.current.requests += 1;
            // Keys typed since are in the text. Without the note to give (a
            // loaded text replaced it) only the caret is set.
            const text = primerOwnsContentRef.current !== null ? primerForwardedRef.current ?? '' : '';
            const selection = text === request.text ? request.selection : null;
            primerLatestRef.current.editorApi.injectJS?.(buildPrimerHandoverJs({ token, text, focus: request.focus, selection }));
            primerReleaseTimerRef.current = setTimeout(checkAnswer, PRIMER_HANDOVER_ANSWER_MS);
        };
        clearPrimerTimer(primerReleaseTimerRef);
        primerReleaseTimerRef.current = setTimeout(checkAnswer, PRIMER_HANDOVER_ANSWER_MS);
    }, [primerLanded]);

    /**
     * The page takes the note over. With the keyboard up on the primer it gets
     * the text and the caret first; focus follows when it says so. Keys typed
     * until then reach the primer and are repeated in the page.
     */
    const handOverPrimer = useCallback((reason: 'ready' | 'blur' | 'lost' | 'command') => {
        if (!primerActive()) {
            return;
        }
        const typed = primerTextRef.current;
        const primerFocused = !!keyboardPrimerRef.current?.isFocused();
        // The title (or another field) was tapped meanwhile: leave it there.
        const focusedInput = TextInput.State.currentlyFocusedInput();
        const focusEditor = primerFocused || (!primerDismissedRef.current && !focusedInput);
        const prefix = primerPrefixRef.current.length;
        const selection = primerSelectionRef.current && {
            start: primerSelectionRef.current.start + prefix,
            end: primerSelectionRef.current.end + prefix,
        };

        primerForwardedRef.current = typed;
        primerReportGateRef.current.before = typed ? normalizeEditorHtml(initialEditorHtmlRef.current) : null;
        flushPrimerMirror();
        primerOwnsContentRef.current = typed || null;
        console.log('[RichTextEditor] Primer hands over', {
            reason,
            chars: typed.length,
            focusEditor,
            afterReadyMs: primerReadyAtRef.current === null ? null : Date.now() - primerReadyAtRef.current,
        });
        requestHandover({ text: typed, focus: focusEditor, selection });
        if (primerFocused) {
            // Focus moves when the page answers (primerLanded).
            return;
        }
        if (focusEditor) {
            moveFocusToEditor();
        }
        endPrimer();
    }, [endPrimer, flushPrimerMirror, moveFocusToEditor, requestHandover]);

    onPrimerHandoverLandedRef.current = (payload: unknown) => {
        const answer = payload as { action?: unknown; token?: unknown } | null;
        if (answer?.action === 'mark') {
            if (answer.token === primerMarkRef.current.token && primerMarkRef.current.asked && !primerMarkRef.current.answered) {
                primerMarkRef.current.answered = true;
                scheduleFocusMove();
            }
            return;
        }
        if (primerForwardedRef.current === null || primerLandedRef.current || !primerHandoverLanded(payload)) {
            return;
        }
        primerLanded();
    };

    /**
     * A toolbar button or an insert from the screen acts on the page: the primer
     * hands over first (its text goes in, the caret where it was), so `command`
     * applies to the note. While the page is still loading the command waits
     * for it; the typing goes on in the primer.
     */
    const onHandedOverPage = (command: () => void) => {
        if (primerActive()) {
            if (primerReadyAtRef.current === null) {
                primerCommandsRef.current.push(command);
                return;
            }
            handOverPrimer('command');
        }
        command();
    };
    const onHandedOverPageRef = useRef(onHandedOverPage);
    onHandedOverPageRef.current = onHandedOverPage;

    /**
     * A text loaded by the app (undo, a transcript, another version) replaces
     * the primer's: the primer is over. Returns whether the keyboard was on it,
     * so that the caret follows into the loaded text.
     */
    const supersedePrimer = (): boolean => {
        const wasActive = primerActive();
        const focused = !!keyboardPrimerRef.current?.isFocused();
        clearPrimerTimer(primerMirrorTimerRef);
        primerMirrorDirtyRef.current = false;
        primerCommandsRef.current = [];
        primerOwnsContentRef.current = null;
        if (!wasActive) {
            return false;
        }
        console.log('[RichTextEditor] A loaded text replaces the primer', { chars: primerTextRef.current.length, focused });
        primerForwardedRef.current = primerTextRef.current;
        // Until now the page showed the text it was mounted with.
        lastHtmlRef.current = normalizeEditorHtml(initialEditorHtmlRef.current);
        if (!focused || primerReadyAtRef.current === null) {
            // A page still loading cannot take the keyboard: it closes.
            tellPrimerFocus(false);
            endPrimer();
            return false;
        }
        setPrimerCleared(true);
        return true;
    };

    const handlePrimerText = useCallback((typed: string) => {
        const text = primerPrefixRef.current + typed;
        const forwarded = primerForwardedRef.current;
        const shortcut = forwarded === null ? primerShortcutAt(primerTextRef.current, text) : null;
        primerTextRef.current = text;
        primerLastTypedAtRef.current = Date.now();
        setPrimerHasText(text.length > 0);
        if (forwarded !== null) {
            // Typed after the text went to the page, before focus did.
            const edit = primerEdit(forwarded, text);
            primerForwardedRef.current = text;
            primerMarkRef.current.asked = false;
            if (edit) {
                primerLatestRef.current.editorApi.injectJS?.(buildPrimerEditJs(edit, primerUnmountTimerRef.current !== null));
            }
            if (primerOwnsContentRef.current !== null) {
                mirrorPrimerText(text);
            }
            scheduleFocusMove();
            return;
        }
        tellPrimerFocus(true);
        mirrorPrimerText(text);
        if (shortcut) {
            // The field reports its caret only after the text.
            const caret = shortcut.caret - primerPrefixRef.current.length;
            primerSelectionRef.current = { start: caret, end: caret };
            primerMarkersRef.current.push({ line: shortcut.line, below: text.slice(shortcut.caret).split('\n').length - 1 });
            onHandedOverPageRef.current(() => {
                // All at once: a page that was loading has the lines typed since.
                const lists = primerLists(primerTextRef.current, primerMarkersRef.current.splice(0));
                if (lists.length > 0) primerLatestRef.current.editorApi.injectJS?.(buildPrimerListsJs(lists));
            });
        }
    }, [mirrorPrimerText, scheduleFocusMove, tellPrimerFocus]);

    /**
     * The typing goes to the field: the page is not there yet, or the note has
     * no text and the title was written first (primerWaitsForTitle).
     */
    const typingGoesToPrimer = () => primerActive() && !!keyboardPrimerRef.current
        && (primerReadyAtRef.current === null || primerTextRef.current === '');

    const handlePrimerSelection = useCallback((event: { nativeEvent: { selection: { start: number; end: number } } }) => {
        primerSelectionRef.current = event.nativeEvent.selection;
    }, []);

    const primerMountedAtRef = useRef(Date.now());
    const primerTimingRef = useRef(() => {
        const now = Date.now();
        return {
            sinceMountMs: now - primerMountedAtRef.current,
            sinceReadyMs: primerReadyAtRef.current === null ? null : now - primerReadyAtRef.current,
            sinceTypedMs: primerLastTypedAtRef.current === null ? null : now - primerLastTypedAtRef.current,
            chars: primerTextRef.current.length,
        };
    });
    const handlePrimerFocus = useCallback(() => {
        console.log('[RichTextEditor] Primer focused', primerTimingRef.current());
        // Android spaces only text set from JS: typed lines would jump at the handover.
        if (Platform.OS === 'android') NativeModules.ThemePreference?.spaceFocusedField?.(1.55);
        setPageMayStart(true);
        primerDismissedRef.current = false;
        if (primerActive() && primerTextRef.current) {
            tellPrimerFocus(true);
        }
    }, [tellPrimerFocus]);
    const handlePrimerBlur = useCallback(() => {
        if (primerForwardedRef.current !== null) {
            // Focus reached the editor (or another field): the handover is done.
            if (!primerUnmountTimerRef.current) {
                // Another field, before focus moved: the page never gets a focus
                // whose end would tell the screen that the typing is over.
                tellPrimerFocus(false);
            }
            endPrimer();
            return;
        }
        console.log('[RichTextEditor] Primer blurred before the handover', primerTimingRef.current());
        tellPrimerFocus(false);
        // Where focus went is known only once the other field reports it.
        setTimeout(() => {
            if (unmountedRef.current || primerForwardedRef.current !== null || !autoFocusPendingRef.current) {
                return;
            }
            if (primerSettlingRef.current > 0) {
                // A save is reading the primer (the screen is leaving): the
                // text stays the primer's, focus does not move.
                return;
            }
            if (keyboardPrimerRef.current?.isFocused()) {
                return;
            }
            const otherInput = TextInput.State.currentlyFocusedInput();
            console.log('[RichTextEditor] Primer lost focus', { toOtherInput: !!otherInput, ready: primerReadyAtRef.current !== null });
            if (otherInput) {
                // The title (or another field) took it: the text goes into the
                // note once the page is ready, and focus stays there.
                if (primerReadyAtRef.current !== null && !primerWaitsForTitle()) {
                    handOverPrimer('blur');
                }
                return;
            }
            if (primerReadyAtRef.current !== null) {
                // The keyboard was put away: the text goes into the page (its
                // focus too, unless the app is done with the editor).
                handOverPrimer('lost');
                return;
            }
            if (primerDismissedRef.current) {
                // The page gets the text once it is ready.
                return;
            }
            // Nothing took it and the page is not ready: keep typing here.
            keyboardPrimerRef.current?.focus();
        }, 80);
    }, [endPrimer, handOverPrimer, tellPrimerFocus]);

    // A replaced page counts only once it says so itself (the bridge's isReady
    // stays from the page that died).
    const primerPageReady = editorPageReady || (pageGeneration === 0 && !!editorState.isReady);
    useEffect(() => {
        if (!autoFocusPending || !primerPageReady) {
            return;
        }
        if (primerReadyAtRef.current === null) {
            primerReadyAtRef.current = Date.now();
        }
        const commands = primerCommandsRef.current;
        primerCommandsRef.current = [];
        if (commands.length > 0) {
            handOverPrimer('command');
            commands.forEach((command) => command());
            return;
        }
        // Focused, the primer keeps the typing; without the focus nobody types.
        if (!primerWaitsForTitle() && primerHandoffWait({
            text: primerTextRef.current,
            primerFocused: !!keyboardPrimerRef.current?.isFocused(),
        }) === 0) {
            handOverPrimer('ready');
        }
    }, [autoFocusPending, primerPageReady, handOverPrimer]);

    useEffect(() => {
        if (!autoFocus) {
            return undefined;
        }
        console.log('[RichTextEditor] New-note editor mounted');
        return () => console.log('[RichTextEditor] New-note editor unmounted', primerTimingRef.current());
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        if (primerPageReady && autoFocusPending) {
            console.log('[RichTextEditor] Editor page ready for the primer', { bridgeReady: !!editorState.isReady, ...primerTimingRef.current() });
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [primerPageReady]);

    // ---- A page whose renderer died, or that never got ready (editorRecovery.ts).
    const { t } = useTranslation();
    const [offerReload, setOfferReload] = useState(false);
    const recoveryRef = useRef<{ automaticRemounts: number; readyAt: number | null }>({ automaticRemounts: 0, readyAt: null });
    // The generation whose page said it is ready (-1: none yet).
    const readyGenerationRef = useRef(-1);
    const readyWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // The generation whose document finished loading (-1: none yet).
    const loadedGenerationRef = useRef(-1);
    const keepPageStart = useCallback(() => {
        const generation = pageGenerationRef.current;
        if (readyGenerationRef.current !== generation || loadedGenerationRef.current !== generation) return;
        if (pageStartRef.current.generation === generation) pageStartRef.current.started = true;
    }, []);
    const handlePageLoadEnd = useCallback(() => {
        loadedGenerationRef.current = pageGenerationRef.current;
        keepPageStart();
        if (pageStyleStaleRef.current) editorApi.injectCSS?.(latestEditorCssRef.current, 'vaulto-editor-minimal-css');
        if (sourceSchemeRef.current !== pageSchemeRef.current) paintPage();
    }, [editorApi, keepPageStart, paintPage]);

    const remountPage = (reason: EditorRecoveryCause | 'manual') => {
        const generation = pageGenerationRef.current + 1;
        console.warn('[RichTextEditor] Mounting a new editor page', { reason, generation, automaticRemounts: recoveryRef.current.automaticRemounts });
        pageDownRef.current = true;
        // The note as last held has them; the new page gets it whole.
        if (adoptsRef.current.length > 0) pendingProgrammaticHtmlRef.current = null;
        adoptsRef.current = [];
        adoptedLoadRef.current = null;
        leftTextsRef.current = [];
        mountedAtLoadRef.current = versionLoadRef.current;
        recoveryRef.current.readyAt = null;
        if (autoFocusPendingRef.current && primerForwardedRef.current !== null && primerOwnsContentRef.current !== null && !primerLandedRef.current) {
            // The page died before it took the text: the note is the primer's again.
            clearPrimerTimer(primerReleaseTimerRef);
            primerForwardedRef.current = null;
        }
        if (primerActive()) {
            // The primer keeps what is typed and hands it to the new page once
            // that is ready, not to the one that died.
            primerReadyAtRef.current = null;
        }
        // The new page starts from the HTML baked into its source.
        lastDarkDrawingCssRef.current = '';
        setEditorPageReady(false);
        setOfferReload(false);
        pageGenerationRef.current = generation;
        setPageGeneration(generation);
    };

    const recoverPage = (cause: EditorRecoveryCause) => {
        if (unmountedRef.current) return;
        const decision = editorRecoveryAction(recoveryRef.current, cause, Date.now());
        recoveryRef.current.automaticRemounts = decision.automaticRemounts;
        pageDownRef.current = true;
        if (decision.action === 'offerReload') {
            console.warn('[RichTextEditor] The editor page did not come back; offering Reload editor', { cause, generation: pageGenerationRef.current });
            recoveryRef.current.readyAt = null;
            setOfferReload(true);
            return;
        }
        remountPage(cause);
    };

    // The new page has the note's text put back through the usual load path
    // (followProgrammaticLoad: sent again until it shows).
    const restoreIntoNewPage = async (generation: number) => {
        const primerHolds = autoFocusPendingRef.current && primerForwardedRef.current === null;
        const unconfirmedHandover = !primerHolds && primerOwnsContentRef.current !== null
            ? richContentToEditorHtml(primerTextToHtml(primerTextRef.current))
            : null;
        let html = contentForNewPage({
            primerHolds,
            unconfirmedHandover,
            snapshot: snapshotHtmlRef.current,
            latest: pendingProgrammaticHtmlRef.current ?? latestHtmlRef.current,
        });
        if (unconfirmedHandover !== null) {
            // The text goes in as the note's content now: the primer's backstop
            // would type it a second time.
            primerLanded();
        }
        if (html === null) {
            pageDownRef.current = false;
            console.log('[RichTextEditor] New editor page ready; the primer keeps the text', { generation });
            return;
        }
        // What the new page shows by itself (its source's initial content).
        const shown = await Promise.race([
            editor.getHTML().catch(() => undefined),
            new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), EDITOR_LOAD_ANSWER_MS); }),
        ]);
        if (unmountedRef.current || pageGenerationRef.current !== generation) return;
        // Another version was opened since the page was mounted: the page gets that one.
        const isOtherText = versionLoadRef.current !== mountedAtLoadRef.current;
        if (isOtherText) html = lastHtmlRef.current;
        // No answer: what its source was given.
        const before = normalizeEditorHtml(typeof shown === 'string' ? shown : pageStartHtml);
        // Typed into the page that died, pushed as its snapshot, not reported
        // yet (the report is debounced): the screen saves it now.
        if (html !== lastHtmlRef.current && pendingProgrammaticHtmlRef.current !== html) {
            lastHtmlRef.current = html;
            reportEdit(html);
        }
        textStampRef.current += 1;
        latestHtmlRef.current = html;
        pageDownRef.current = false;
        if (isEditorRenderingOf(html, before) && !(isOtherText && shown === undefined)) {
            pendingProgrammaticHtmlRef.current = null;
            lastHtmlRef.current = before;
            latestHtmlRef.current = before;
            console.log('[RichTextEditor] New editor page ready with the note', { generation });
            return;
        }
        if (pendingFlushTimeoutRef.current) {
            clearTimeout(pendingFlushTimeoutRef.current);
            pendingFlushTimeoutRef.current = null;
        }
        htmlBeforeProgrammaticRef.current = before;
        pendingProgrammaticHtmlRef.current = html;
        snapshotHtmlRef.current = null;
        lastHtmlRef.current = html;
        versionLoadRef.current += 1;
        leftTextsRef.current = [{ html: before, load: versionLoadRef.current, isStart: true }];
        editor.setContent(html);
        void askPage().catch(() => undefined);
        followProgrammaticLoad(html);
        console.log('[RichTextEditor] New editor page ready; the note sent to it', { generation, chars: html.length });
    };

    const markPageReady = () => {
        const generation = pageGenerationRef.current;
        if (readyGenerationRef.current === generation) return;
        readyGenerationRef.current = generation;
        recoveryRef.current.readyAt = Date.now();
        keepPageStart();
        if (readyWatchdogRef.current) {
            clearTimeout(readyWatchdogRef.current);
            readyWatchdogRef.current = null;
        }
        setOfferReload(false);
        if (generation > 0) {
            // The page that died took the question with it.
            primerMarkRef.current.asked = false;
            void restoreIntoNewPage(generation).then(scheduleFocusMove);
        } else {
            pageDownRef.current = false;
        }
    };
    onEditorPageReadyRef.current = () => {
        setEditorPageReady(true);
        markPageReady();
    };
    useEffect(() => {
        // The first page: the bridge's state report counts as ready too.
        if (editorState.isReady && pageGeneration === 0) markPageReady();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editorState.isReady]);

    const recoverPageRef = useRef(recoverPage);
    recoverPageRef.current = recoverPage;
    // Each page has a while to say it is ready, counted with the app in front
    // (a page does not load in the background).
    useEffect(() => {
        if (readyGenerationRef.current === pageGeneration) return undefined;
        const mountedAt = Date.now();
        const arm = (delay: number) => {
            readyWatchdogRef.current = setTimeout(() => {
                readyWatchdogRef.current = null;
                if (readyGenerationRef.current === pageGeneration || unmountedRef.current) return;
                if (AppState.currentState !== 'active') {
                    arm(editorReadyTimeout(pageGeneration));
                    return;
                }
                // Its document loaded (the renderer is alive), the editor is
                // just slow on a busy phone: a new page would start over.
                const more = editorReadyExtension(loadedGenerationRef.current === pageGeneration, Date.now() - mountedAt);
                if (more > 0) {
                    console.warn('[RichTextEditor] The editor page loaded but is slow to start; waiting', { generation: pageGeneration, more });
                    arm(more);
                    return;
                }
                console.warn('[RichTextEditor] The editor page did not get ready in time', { generation: pageGeneration });
                recoverPageRef.current('readyTimeout');
            }, delay);
        };
        arm(editorReadyTimeout(pageGeneration));
        return () => {
            if (readyWatchdogRef.current) {
                clearTimeout(readyWatchdogRef.current);
                readyWatchdogRef.current = null;
            }
        };
    }, [pageGeneration]);

    const handleRenderProcessGone = useCallback((event: { nativeEvent?: unknown }) => {
        console.warn('[RichTextEditor] The editor page renderer is gone', {
            didCrash: (event?.nativeEvent as { didCrash?: boolean } | undefined)?.didCrash,
            generation: pageGenerationRef.current,
            wasReady: readyGenerationRef.current === pageGenerationRef.current,
        });
        recoverPageRef.current('processGone');
    }, []);
    const remountPageRef = useRef(remountPage);
    remountPageRef.current = remountPage;
    const handleReloadPress = useCallback(() => {
        console.log('[RichTextEditor] Reload editor tapped');
        remountPageRef.current('manual');
    }, []);

    useEffect(() => () => {
        [primerMirrorTimerRef, primerReleaseTimerRef, primerFocusTimerRef, primerUnmountTimerRef, primerEmptiedTimerRef].forEach((timerRef) => {
            if (timerRef.current) clearTimeout(timerRef.current);
        });
    }, []);


    useEffect(() => {
        if (!editorState.isReady) {
            return;
        }

        const flushPendingHtml = async () => {
            let nextHtml = latestHtmlRef.current;

            // Exactly the text from before the last load: a late report rather
            // than an edit (a transcript "vanished" and came back). Ask the page.
            if (nextHtml === htmlBeforeProgrammaticRef.current && nextHtml !== lastHtmlRef.current) {
                const answer = await askPage();
                nextHtml = withAdopts(normalizeEditorHtml(answer.html));
                if (answer.isLeft || pendingProgrammaticHtmlRef.current !== null || unmountedRef.current) {
                    return;
                }
                latestHtmlRef.current = nextHtml;
            }

            if (nextHtml === lastHtmlRef.current) {
                return;
            }

            if (pendingFlushTimeoutRef.current) {
                clearTimeout(pendingFlushTimeoutRef.current);
                pendingFlushTimeoutRef.current = null;
            }

            lastHtmlRef.current = nextHtml;
            unreportedSinceRef.current = null;
            reportEdit(nextHtml);
        };

        // Until the page reports for the first time currentEditorHtml is the text
        // it is expected to show: taking that for a report confirmed a loaded
        // text the page never got.
        if (!editorHtml || typeof currentEditorHtml !== 'string') {
            return;
        }
        // A new page reports the text its source started with until it has been
        // given the note (restoreIntoNewPage): not an edit. Taken for one, it
        // was saved over newer text, and a save in that window answered with it.
        if (pageDownRef.current) {
            return;
        }
        // This effect runs again, and late on a busy phone: the answer is older
        // than a text loaded or reported since, perhaps of another version.
        if (pulledRef.current.html !== editorHtml || pulledRef.current.stamp !== textStampRef.current) {
            return;
        }

        const pageHtml = currentEditorHtml;
        if (editorReportIsStale(pageHtml) || isReportFromBeforeHandover(primerReportGateRef.current, pageHtml)) {
            return;
        }
        drawingCommandsSeen(pageHtml);
        if (pendingProgrammaticHtmlRef.current !== null) {
            // Tiptap's rendering of what it was given, not an edit.
            if (isEditorRenderingOf(pendingProgrammaticHtmlRef.current, pageHtml)) {
                loadLanded(pageHtml);
                return;
            }
            // A late report of the text shown before the load.
            if (isTextBeforeLoad(pageHtml)) {
                return;
            }
            if (keepWithAdoptedText(pageHtml) !== null) return;
            // Anything else is an edit made after the load: report it, or it is
            // neither saved nor undoable.
            pendingProgrammaticHtmlRef.current = null;
        }
        const normalizedEditorHtml = withAdopts(pageHtml);
        latestHtmlRef.current = normalizedEditorHtml;

        if (normalizedEditorHtml === lastHtmlRef.current) {
            unreportedSinceRef.current = null;
            return;
        }

        if (pendingFlushTimeoutRef.current) {
            clearTimeout(pendingFlushTimeoutRef.current);
        }

        // In a pause, or after 2 s without one: a killed app loses what was not told.
        unreportedSinceRef.current ??= Date.now();
        const wait = Math.min(500, Math.max(0, unreportedSinceRef.current + 2000 - Date.now()));
        pendingFlushTimeoutRef.current = setTimeout(() => {
            pendingFlushTimeoutRef.current = null;
            void flushPendingHtml();
        }, wait);

        return () => {
            if (pendingFlushTimeoutRef.current) {
                clearTimeout(pendingFlushTimeoutRef.current);
                pendingFlushTimeoutRef.current = null;
            }
        };
        // `editorState` is a new object after every key: the report waits for a pause.
    }, [currentEditorHtml, editor, editorState, normalizeEditorHtml, onChange]);

    const screenLoadsAtRender = screenLoadsRef.current;
    useEffect(() => {
        // The screen has loaded another text since this render, and renders with
        // it next: the text of this render came to the page after that one.
        if (screenLoadsRef.current !== screenLoadsAtRender) return;
        if (primerActive()) {
            // The screen echoes the primer's own text; anything else is a text
            // loaded by the app (a transcript, a version), page ready or not.
            if (initialContent === lastExternalContentRef.current && reparseTrigger === lastReparseTriggerRef.current) {
                return;
            }
            lastReparseTriggerRef.current = reparseTrigger;
            if (isPrimerEcho(renderedExternalHtml, richContentToEditorHtml(primerTextToHtml(primerTextRef.current)), primerReportedRef.current)) {
                lastExternalContentRef.current = initialContent;
                return;
            }
            applyProgrammaticContent(initialContent, renderedExternalHtml, textKey);
            return;
        }
        if (!editorState.isReady) {
            return;
        }
        if (primerOwnsContentRef.current !== null) {
            // The screen echoing the primer's own text back, not a new load.
            return;
        }

        // A render with a text the editor already has is no reason to load it: on
        // a busy phone it comes seconds late, and the page has been typed in since.
        // A new `reparseTrigger` does not change that: the text went to the editor
        // itself (setContent), or the page is told to expect it (loadNextContent).
        lastReparseTriggerRef.current = reparseTrigger;
        const isOtherText = textKey !== textKeyRef.current;
        if (!isOtherText && initialContent === lastExternalContentRef.current) {
            return;
        }
        if (consumeEditorEcho(pendingEchoes.current, initialContent, isOtherText)) {
            lastExternalContentRef.current = initialContent;
            return;
        }
        applyProgrammaticContent(initialContent, renderedExternalHtml, textKey);
    }, [editorState.isReady, initialContent, renderedExternalHtml, reparseTrigger, textKey]);

    const activeFormats = useMemo(
        () => mapEditorStateToFormats(editorState),
        [editorState]
    );
    const lastActiveFormatsKeyRef = useRef<string | null>(null);

    useEffect(() => {
        if (!onActiveStylesChange) {
            return;
        }

        // useBridgeState publishes a fresh state object on every keystroke, so
        // without this guard the parent screen re-rendered for every character
        // typed even when the active formatting had not changed at all.
        const key = activeFormats.join('|');
        if (key === lastActiveFormatsKeyRef.current) {
            return;
        }

        lastActiveFormatsKeyRef.current = key;
        onActiveStylesChange(activeFormats);
    }, [activeFormats, onActiveStylesChange]);

    useEffect(() => {
        if (!onSelectionChange || !editorState.selection) {
            return;
        }

        onSelectionChange({
            start: Number(editorState.selection.from || 0),
            end: Number(editorState.selection.to || 0),
        });
    }, [editorState.selection, onSelectionChange]);

    useEffect(() => {
        if (typeof editorText !== 'string') {
            return;
        }
        const owned = primerOwnsContentRef.current;
        if (owned !== null && (primerForwardedRef.current === null || !editorTextCoversPrimer(editorText, owned))) {
            // The editor's empty page: the primer reports its own text.
            return;
        }

        onPlainTextChange?.(editorText);
    }, [editorText, onPlainTextChange]);

    useEffect(() => {
        if (editorState.isFocused && !lastFocusedRef.current) {
            onFocus?.();
        }

        if (!editorState.isFocused && lastFocusedRef.current) {
            onBlur?.();
            void flushPendingContent();
        }

        lastFocusedRef.current = !!editorState.isFocused;
    }, [editorState.isFocused, onBlur, onFocus]);

    const applyFormat = (type: MarkdownFormatType) => {
        if (type === 'dismiss' && primerActive()) {
            // The primer loses the keyboard and hands its text over then.
            primerDismissedRef.current = true;
            keyboardPrimerRef.current?.blur();
            return;
        }
        onHandedOverPage(() => formatPage(type));
    };

    const formatPage = (type: MarkdownFormatType) => {
        if (type === 'bold') {
            editor.toggleBold();
            return;
        }

        if (type === 'italic') {
            editor.toggleItalic();
            return;
        }

        if (type === 'strikethrough') {
            editor.toggleStrike();
            return;
        }

        if (type === 'underline') {
            editor.toggleUnderline();
            return;
        }

        if (type === 'list') {
            editor.toggleBulletList();
            return;
        }

        if (type === 'todo') {
            editor.toggleTaskList();
            return;
        }

        if (type === 'ordered') {
            editor.toggleOrderedList();
            return;
        }

        if (type === 'quote') {
            editor.toggleBlockquote();
            return;
        }

        // Checklist items are their own node type, so they nest through the
        // task-list commands; bullets and numbers through the list-item ones.
        if (type === 'indent') {
            if (editorState.canSinkTaskListItem) {
                editor.sinkTaskListItem();
            } else {
                editor.sink();
            }
            return;
        }

        if (type === 'outdent') {
            if (editorState.canLiftTaskListItem) {
                editor.liftTaskListItem();
            } else {
                editor.lift();
            }
            return;
        }

        // Body text: undo whichever heading the line has.
        if (type === 'paragraph') {
            const level = Number(editorState.headingLevel);
            if (level >= 1 && level <= 6) {
                editor.toggleHeading(level as 1 | 2 | 3 | 4 | 5 | 6);
            }
            return;
        }

        if (type === 'dismiss') {
            editor.blur();
            return;
        }

        if (type === 'h1') {
            editor.toggleHeading(1);
            return;
        }

        if (type === 'h2') {
            editor.toggleHeading(2);
            return;
        }

        if (type === 'h3') {
            editor.toggleHeading(3);
            return;
        }

        if (type.startsWith('highlight')) {
            const [, color = 'yellow'] = type.split(':');
            if (color === 'white') {
                editor.unsetHighlight();
            } else {
                editor.setHighlight(color);
            }
        }
    };

    useImperativeHandle(ref, () => ({
        handleFormat: applyFormat,
        focusBlockAt: (_lineIndex: number, ratio: number = 1) => {
            if (typingGoesToPrimer()) {
                primerDismissedRef.current = false;
                keyboardPrimerRef.current?.focus();
                if (ratio <= 0) keyboardPrimerRef.current?.setSelection(0, 0);
                return;
            }
            if (primerActive()) handOverPrimer('command');
            // The caret is placed by the script, never on an audio/drawing block.
            editorApi.injectJS?.(buildTextCaretJs({ place: ratio <= 0 ? 'start' : 'end' }));
            // Native focus right away: tentap's focus() asks for it only 100 ms
            // later, and keys typed meanwhile (after Enter in the title) went
            // to the field that still had it. focus(false) moves no caret; it
            // keeps tentap's focus state and its delayed request as a backstop.
            editor.webviewRef.current?.requestFocus();
            editor.focus(false);
        },
        insertTextAtCaret: (text: string) => {
            if (!text) {
                return;
            }
            if (primerActive() && keyboardPrimerRef.current) {
                const typed = primerTextRef.current.slice(primerPrefixRef.current.length);
                primerPrefixRef.current += text;
                handlePrimerText(typed);
                // The field cannot show it: the page takes the note once it is up.
                onHandedOverPage(() => undefined);
                return;
            }
            if (primerActive()) handOverPrimer('command');
            primerIsPartRef.current = true;
            editorApi.injectJS?.(buildTextCaretJs({ place: 'keep', text }));
        },
        setContent: (content: string, key?: string) => {
            screenLoadsRef.current += 1;
            pendingEchoes.current.push(content);
            applyProgrammaticContent(content, undefined, key);
        },
        isKeyboardPassingOver: () => Date.now() - keyboardPassedAtRef.current < KEYBOARD_PASSING_MS,
        stepContent: (content: string, key?: string) => {
            screenLoadsRef.current += 1;
            pendingEchoes.current.push(content);
            applyProgrammaticContent(content, undefined, key, true);
        },
        adoptContent: (content: string, key?: string, base?: string) => {
            screenLoadsRef.current += 1;
            pendingEchoes.current.push(content);
            adoptProgrammaticContent(content, key, base);
        },
        loadNextContent: () => {
            pendingEchoes.current = [];
            pendingDrawingCommands.current.clear();
            lastExternalContentRef.current = null;
        },
        textKey: () => textKeyRef.current,
        insertAudioEmbed: (payload: InsertAudioEmbedPayload) => {
            const previewSrc = buildAudioEmbedPreviewSrc({
                path: payload.path,
                duration: payload.duration,
            });

            if (!previewSrc) {
                return;
            }

            // The page's last known selection means nothing while the primer
            // holds the note: the handover puts the caret where it was typed.
            const selection = primerActive() ? null : payload.selection;
            onHandedOverPage(() => {
                if (
                    selection &&
                    Number.isFinite(selection.start) &&
                    Number.isFinite(selection.end)
                ) {
                    editor.setSelection(
                        Math.max(0, Math.floor(Number(selection.start))),
                        Math.max(0, Math.floor(Number(selection.end)))
                    );
                }

                editorApi.setImage?.(previewSrc);
                editorApi.injectJS?.(`
                    setTimeout(() => {
                        try {
                            const editorRoot = document.querySelector('.ProseMirror');
                            if (!editorRoot) {
                                return;
                            }

                            editorRoot.focus();
                            document.execCommand('insertParagraph');
                        } catch (error) {
                            console.warn('Failed to create paragraph after audio embed', error);
                        }
                    }, 24);
                    true;
                `);
            });
        },
        setAudioEmbedState: (payload: AudioEmbedRuntimeState) => {
            editorApi.injectJS?.(`
                window.__vaultoAudioPreviewApi?.setState(${JSON.stringify(payload)});
                true;
            `);
        },
        applyDrawing: (command: { id: string; src: string | null; pos?: number; atCaret?: boolean; anchor?: DrawingHtmlAnchor | null }) => {
            const previous = pendingDrawingCommands.current.get(command.id);
            const anchor = command.anchor ?? previous?.anchor ?? drawingHtmlAnchor(latestHtmlRef.current, command.id);
            pendingDrawingCommands.current.set(command.id, { src: command.src, anchor });
            if (!newNotePageLoading()) {
                onHandedOverPage(() => editorApi.injectJS?.(buildDrawingCommandJs(command)));
                return;
            }
            const updated = upsertDrawingInHtml(latestHtmlRef.current, command.id, null);
            if (updated !== latestHtmlRef.current) {
                applyProgrammaticContent(command.src
                    ? upsertDrawingInHtml(latestHtmlRef.current, command.id, command.src)
                    : updated);
                reportEdit(lastHtmlRef.current);
                return;
            }
            if (!command.src) {
                return;
            }
            // Back before the page is up must not lose the drawing: it is in the
            // note now, and the page gets the note.
            const caret = command.atCaret ? primerPrefixRef.current.length + (primerSelectionRef.current?.end ?? 0) : null;
            const html = primerActive()
                ? primerTextWithDrawing(primerTextRef.current, command.src, caret)
                : `${latestHtmlRef.current}${primerTextWithDrawing('', command.src, null)}`;
            applyProgrammaticContent(html);
            reportEdit(lastHtmlRef.current);
        },
        flushPendingChanges: async (options) => {
            const page = await flushPendingContent();
            const html = givenToScreen(drawingCommandsOn(page, false));
            return options?.asInPage ? page : html;
        },
        replaceDrawingAt: (command) => editorApi.injectJS?.(buildDrawingCommandJs(command)),
        reportPrimerText: () => {
            if (primerActive()) flushPrimerMirror();
        },
        holdsPrimerText: () => primerOwnsContentRef.current !== null && primerForwardedRef.current === null,
        latestReportedContent: () => givenToScreen(drawingCommandsOn(snapshotHtmlRef.current ?? latestHtmlRef.current, false)),
        pushedContent: () => (
            snapshotHtmlRef.current === null || lastExternalContentRef.current === null
                ? undefined
                : givenToScreen(snapshotHtmlRef.current)
        ),
        getMarkdown: async () => (primerActive()
            // The page is still empty.
            ? richContentToMarkdown(richContentToEditorHtml(primerTextToHtml(primerTextRef.current)))
            : tiptapDocumentToMarkdown(await editor.getJSON())),
        blur: () => {
            // The caller puts the keyboard away: the primer does not take it back.
            if (primerActive()) primerDismissedRef.current = true;
            editor.blur();
        },
    }), [applyFormat, editor, editorApi]);

    // Rendered again only for a new page: each render writes the page's start
    // script anew, with the whole note in it.
    // `scheme`: the colours around the page follow the theme; the page stays.
    const page = useMemo(() => {
        const Page = Platform.OS === 'ios' ? EditorPageIos : RichText;
        return (
            <Page
                key={`editor-page-${pageGeneration}`}
                editor={editor}
                androidLayerType={Platform.OS === 'android' ? 'software' : undefined}
                nestedScrollEnabled
                overScrollMode="never"
                style={styles.webview}
                containerStyle={styles.webviewContainer}
                onLoadEnd={handlePageLoadEnd}
                onRenderProcessGone={handleRenderProcessGone}
                onContentProcessDidTerminate={handleRenderProcessGone}
            />
        );
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editor, handlePageLoadEnd, handleRenderProcessGone, pageGeneration, scheme]);

    return (
        <View style={styles.editorShell}>
            {pageMayStart && page}
            {offerReload && (
                <View pointerEvents="box-none" style={styles.reloadLayer}>
                    <Pressable
                        accessibilityRole="button"
                        onPress={handleReloadPress}
                        style={({ pressed }) => [styles.reloadButton, pressed && styles.reloadButtonPressed]}
                    >
                        <Text style={styles.reloadText}>{t('edit.reloadEditor', 'Reload editor')}</Text>
                    </Pressable>
                </View>
            )}
            {autoFocusPending && (
                // Over the editor, in its font: empty, it lets the page's
                // placeholder show; with text, it covers the page. Taps place
                // its own caret. Cleared, it only holds the keyboard.
                <View
                    collapsable={false}
                    // iOS takes the keyboard from a field inside a view that takes no
                    // touches; clear, the view lets them through there by itself.
                    pointerEvents={primerCleared && Platform.OS !== 'ios' ? 'none' : 'auto'}
                    style={[
                        styles.keyboardPrimerLayer,
                        // iOS scrolls the caret into the field, not above its padding.
                        Platform.OS === 'ios' && { bottom: Math.max(0, Math.round(contentBottomPadding)) },
                        // Not on the field: Android resets a field's padding with its
                        // background (the text jumped, and hid behind the toolbar).
                        primerHasText && styles.keyboardPrimerFilled,
                        primerCleared && styles.keyboardPrimerCleared,
                    ]}
                >
                <TextInput
                    ref={keyboardPrimerRef}
                    autoFocus
                    multiline
                    style={[
                        styles.keyboardPrimer,
                        {
                            fontSize: baseFontSize,
                            lineHeight: Math.round(baseFontSize * 1.55),
                            // iOS puts the letters at the foot of the line, the page in its middle.
                            marginTop: Platform.OS === 'ios' ? -0.17 * baseFontSize : 0,
                            paddingBottom: Platform.OS === 'ios' ? 0 : Math.max(0, Math.round(contentBottomPadding)),
                        },
                    ]}
                    // On iOS the size is the page's, scaled already.
                    allowFontScaling={Platform.OS !== 'ios'}
                    textAlignVertical="top"
                    underlineColorAndroid="transparent"
                    selectionColor={colors.primary}
                    cursorColor={colors.primary}
                    accessibilityLabel={resolvedPlaceholder}
                    onChangeText={handlePrimerText}
                    onSelectionChange={handlePrimerSelection}
                    onFocus={handlePrimerFocus}
                    onBlur={handlePrimerBlur}
                />
                </View>
            )}
            {showToolbar && (
                Platform.OS === 'ios' ? (
                    <KeyboardAvoidingView
                        behavior="padding"
                        pointerEvents="box-none"
                        style={styles.toolbarAvoiding}
                    >
                        <View pointerEvents="auto" style={styles.toolbarContainer}>
                            <MarkdownToolbar
                                onFormat={applyFormat}
                                activeFormats={activeFormats}
                            />
                        </View>
                    </KeyboardAvoidingView>
                ) : (
                    <View pointerEvents="box-none" style={styles.toolbarAvoiding}>
                        <View pointerEvents="auto" style={styles.toolbarContainer}>
                            <MarkdownToolbar
                                onFormat={applyFormat}
                                activeFormats={activeFormats}
                            />
                        </View>
                    </View>
                )
            )}
        </View>
    );
});

// Every prop has to take part in the comparison. Leaving the callbacks out kept
// the component bound to the first onChange/onFocus it ever received, so edits
// were reported to a stale closure (and `showToolbar` never toggled) whenever the
// parent re-created its handlers. The screen passes stable useCallback handlers,
// so comparing them costs nothing.
/** Dark-mode CSS for the drawings in `srcs`, reusing cached rules (darkDrawingCssRule). */
const darkDrawingRulesFor = (srcs: string[], cache: Map<string, string | null>): string => srcs.map((src) => {
    if (!cache.has(src)) cache.set(src, darkDrawingCssRule(src));
    return cache.get(src);
}).filter(Boolean).join('\n');

export const RichTextEditor = memo(RichTextEditorComponent, (prev, next) => (
    prev.reparseTrigger === next.reparseTrigger &&
    prev.baseFontSize === next.baseFontSize &&
    prev.autoScalingEnabled === next.autoScalingEnabled &&
    prev.lockedChecklistScaleFactor === next.lockedChecklistScaleFactor &&
    prev.placeholder === next.placeholder &&
    prev.initialContent === next.initialContent &&
    prev.contentBottomPadding === next.contentBottomPadding &&
    prev.showToolbar === next.showToolbar &&
    prev.onAudioAction === next.onAudioAction &&
    prev.onDrawingOpen === next.onDrawingOpen &&
    prev.onChange === next.onChange &&
    prev.onPlainTextChange === next.onPlainTextChange &&
    prev.onSelectionChange === next.onSelectionChange &&
    prev.onActiveStylesChange === next.onActiveStylesChange &&
    prev.onFocus === next.onFocus &&
    prev.onBlur === next.onBlur &&
    prev.onChecklistToggledWhileIdle === next.onChecklistToggledWhileIdle &&
    prev.onHorizontalSwipe === next.onHorizontalSwipe &&
    prev.autoFocus === next.autoFocus
));

const styles = createStyles(() => ({
    editorShell: {
        flex: 1,
        minHeight: 200,
        backgroundColor: colors.background,
    },
    webview: {
        flex: 1,
        backgroundColor: colors.background,
    },
    webviewContainer: {
        backgroundColor: colors.background,
    },
    keyboardPrimerLayer: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
    },
    keyboardPrimerCleared: {
        opacity: 0,
    },
    keyboardPrimer: {
        flex: 1,
        margin: 0,
        paddingTop: 0,
        paddingHorizontal: 0,
        color: colors.text,
        backgroundColor: 'transparent',
        includeFontPadding: false,
    },
    keyboardPrimerFilled: {
        backgroundColor: colors.background,
    },
    reloadLayer: {
        position: 'absolute',
        top: 24,
        left: 0,
        right: 0,
        alignItems: 'center',
        zIndex: 40,
        elevation: 40,
    },
    reloadButton: {
        paddingHorizontal: 18,
        paddingVertical: 10,
        borderRadius: 20,
        backgroundColor: colors.surface,
        borderWidth: 1,
        borderColor: colors.border,
    },
    reloadButtonPressed: {
        opacity: 0.7,
    },
    reloadText: {
        color: colors.primary,
        fontSize: 15,
        fontWeight: '600',
    },
    toolbarAvoiding: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 50,
        elevation: 50,
    },
    toolbarContainer: {
        width: '100%',
        backgroundColor: colors.surface,
    },
}));
