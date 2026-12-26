/**
 * A new note opens with the keyboard up on a "primer" input, because Android
 * does not raise the keyboard for a WebView focused from code. The primer is a
 * visible field laid over the editor in the same font: what is typed shows at
 * once and is reported to the screen as the note's content (saved, one note).
 *
 * The primer owns the typing until the typing is really over. It gives the note
 * to the editor page only when
 * - it lost the focus (the title was tapped, the keyboard was put away), or
 * - the page is needed: a toolbar button, a drawing, a text loaded by the app
 *   (undo, a transcript, another version), or a line begun with "- ", "1. ",
 *   "# ", "[ ] ", "> ", which only the page turns into a list or a heading.
 * Leaving the note needs no page at all: the primer's text is what is saved.
 *
 * Why not at a pause in the typing. Two things carry keys to the page: the
 * keyboard (once Android focus moved) and this app (keys that still reached the
 * primer), and nothing orders one against the other or against the script that
 * puts the text in. Until 1.0.128 the handover came after 1.2 s of quiet at the
 * end of a word, which is how people type on a busy phone. The page needed
 * 0.9-3.4 s for it; keys typed meanwhile were dropped (no caret yet) or went in
 * at the start of the page, where the browser puts the caret of a field focused
 * before its selection is set: "ne otwo three ... ZZtyp" of "ZZtyp one two
 * three ..." (redroid check of 5b2e018, 5 of 5 notes; earlier variants of the
 * same: a fixed 350 ms, any pause, an empty primer).
 *
 * Where a handover is needed with the keyboard up (a toolbar button), the page
 * goes first: it gets the text, the caret and its focus, and says so. Keys go
 * on reaching the primer and are repeated in the page as edits
 * (primerEdit). Android focus moves only then, at a quiet moment.
 */

export interface PrimerHandoffState {
    /** The primer's text. */
    text: string;
    /** Whether the primer holds the keyboard focus (default true). */
    primerFocused?: boolean;
}

/**
 * Whether the primer hands the note over by itself once the editor page is
 * ready: 0 means now, null means not while it has the focus, however long the
 * pause and whatever the text.
 */
export const primerHandoffWait = ({ primerFocused = true }: PrimerHandoffState): number | null => (
    primerFocused ? null : 0
);

/** Quiet time after the last key before Android focus moves to the page. */
export const PRIMER_FOCUS_QUIET_MS = 300;

/** How long the page has to answer the handover before it is asked again. */
export const PRIMER_HANDOVER_ANSWER_MS = 4000;
const MAX_HANDOVER_REQUESTS = 8;

/**
 * Whether the page is asked again after `requests` unanswered handovers. A busy
 * page answers late, and the script does its work once (`token`); only a page
 * that stays silent for half a minute is given up on.
 */
export const primerAsksAgain = (requests: number): boolean => requests < MAX_HANDOVER_REQUESTS;

/**
 * Milliseconds until Android focus may move from the primer to the page; null
 * means not before the page says it holds the text and the caret.
 */
export const primerFocusMoveWait = ({ landed, lastTypedAt, now }: {
    landed: boolean;
    lastTypedAt: number | null;
    now: number;
}): number | null => {
    if (!landed) {
        return null;
    }
    return lastTypedAt === null ? 0 : Math.max(0, lastTypedAt + PRIMER_FOCUS_QUIET_MS - now);
};

export const PRIMER_SETTLE_MIN_MS = 250;
export const PRIMER_SETTLE_QUIET_MS = 150;
export const PRIMER_SETTLE_MAX_MS = 1000;

/**
 * Milliseconds to wait before the primer's text is read for a save; 0 means
 * read it now. Keys typed just before a back press reach the primer after the
 * back press when the app is busy (redroid check of 4665fcd: "Nca bravo" saved
 * of "Nca bravo charlie delta"), so a save waits a little for the text to stop
 * changing, and never longer than PRIMER_SETTLE_MAX_MS.
 */
export const primerSettleWait = ({
    now,
    startedAt,
    lastTypedAt,
}: { now: number; startedAt: number; lastTypedAt: number | null }): number => {
    const elapsed = now - startedAt;
    if (elapsed >= PRIMER_SETTLE_MAX_MS) {
        return 0;
    }
    const minLeft = PRIMER_SETTLE_MIN_MS - elapsed;
    const quietLeft = lastTypedAt === null ? 0 : PRIMER_SETTLE_QUIET_MS - (now - lastTypedAt);
    return Math.min(Math.max(0, minLeft, quietLeft), PRIMER_SETTLE_MAX_MS - elapsed);
};

/**
 * How long a save waits for the editor's text before it uses the last text the
 * editor reported. Normally a WebView round trip (900 ms). While the primer
 * still holds the text, the save first lets it settle (up to
 * PRIMER_SETTLE_MAX_MS, no WebView involved): with the plain 900 ms the save
 * gave up first and wrote an older text ("Plu", redroid check of 6a974b4).
 */
export const EDITOR_FLUSH_TIMEOUT_MS = 900;
export const editorFlushTimeoutMs = (primerHoldsText: boolean): number => (
    EDITOR_FLUSH_TIMEOUT_MS + (primerHoldsText ? PRIMER_SETTLE_MAX_MS : 0)
);

/**
 * Whether the page's answer to the handover (buildPrimerHandoverJs) says it now
 * holds the primer's text. From then on every report of the editor is newer
 * than the primer's text, so it is the note: words typed into the editor after
 * the handover were dropped as "older than the primer" when a report did not
 * look like the primer's text, and the note was saved without them (redroid
 * check of 6a974b4: "Ibis igloo5 jelly" of "Ibis igloo5 jelly koala lemur moose").
 */
export const primerHandoverLanded = (payload: unknown): boolean => {
    const action = (payload as { action?: unknown } | null)?.action;
    return action === 'replace' || action === 'prepend' || action === 'none';
};

/**
 * Whether a report of the editor's HTML is only the page as it was before the
 * handover (`gate.before`). The report is React state: it stays there, and is
 * looked at on every render, until the page is asked again, which waits for a
 * gap in the typing. Taken for an edit once the primer's text had landed, it
 * emptied the note, and an empty note is deleted (redroid check of 755662c).
 * The first different report opens the gate.
 */
export const isReportFromBeforeHandover = (gate: { before: string | null }, html: string): boolean => {
    if (gate.before === null) {
        return false;
    }
    if (html === gate.before) {
        return true;
    }
    gate.before = null;
    return false;
};

export interface PrimerEdit {
    /** Where the change starts in the previous text. */
    start: number;
    removed: string;
    inserted: string;
    /** Length of the previous text. */
    length: number;
    /** The characters right before `start`, to find the place again. */
    before: string;
}

const isLowSurrogate = (text: string, index: number): boolean => {
    const code = text.charCodeAt(index);
    return code >= 0xdc00 && code <= 0xdfff;
};

/**
 * The change between two texts of the primer as one edit: typing, a deletion, a
 * word the keyboard rewrote (autocorrect, composing), a paste. Null when they
 * are equal.
 */
export const primerEdit = (previous: string, current: string): PrimerEdit | null => {
    if (previous === current) {
        return null;
    }
    const shorter = Math.min(previous.length, current.length);
    let start = 0;
    while (start < shorter && previous[start] === current[start]) start += 1;
    // Never half an emoji.
    if (start > 0 && (isLowSurrogate(previous, start) || isLowSurrogate(current, start))) start -= 1;
    let tail = 0;
    while (tail < shorter - start && previous[previous.length - 1 - tail] === current[current.length - 1 - tail]) tail += 1;
    if (tail > 0 && isLowSurrogate(previous, previous.length - tail)) tail -= 1;
    return {
        start,
        removed: previous.slice(start, previous.length - tail),
        inserted: current.slice(start, current.length - tail),
        length: previous.length,
        before: previous.slice(Math.max(0, start - 12), start),
    };
};

const LINE_SHORTCUT = '^(\\s*(?:[-+*>]|\\[[ xX]?\\])|\\d+\\.|#{1,6}) ';

/**
 * The line (from 0) that the change to `current` made a list, a heading or a
 * quote by typing the space after its marker, and the caret; null when none.
 */
export const primerShortcutAt = (previous: string, current: string): { line: number; caret: number } | null => {
    const edit = primerEdit(previous, current);
    if (!edit || !edit.inserted.endsWith(' ')) {
        return null;
    }
    const caret = edit.start + edit.inserted.length;
    const start = current.lastIndexOf('\n', caret - 1) + 1;
    return new RegExp(`${LINE_SHORTCUT}$`).test(current.slice(start, caret))
        ? { line: current.slice(0, start).split('\n').length - 1, caret }
        : null;
};

/** A marker typed in the primer: its line, and how many lines stood below it then. */
export interface PrimerMarker { line: number; below: number }

/** What the page makes of a marker: the lines after it that go on with it, and whether an empty line ends it. */
export interface PrimerList { line: number; items: number; ends: boolean }

const hasMarker = (line: string | undefined): boolean => line !== undefined && new RegExp(LINE_SHORTCUT).test(line);

/** Every marked line of a text, as if typed from the top. */
export const primerMarkers = (text: string): PrimerMarker[] => text.split('\n')
    .flatMap((line, index) => (hasMarker(line) ? [{ line: index, below: 0 }] : []));

/**
 * The lists to make of a text typed before the page took it. A line typed after
 * a marker is what Enter makes of it in the editor: the next item, and an empty
 * one ends the list and is not kept. Lines marked by hand ("- milk", "- eggs")
 * are the whole list. In the order to be made; `line` allows for the empty
 * lines gone by then.
 */
export const primerLists = (text: string, markers: readonly PrimerMarker[]): PrimerList[] => {
    const lines = text.split('\n');
    const goesOn = (line: string | undefined): boolean => hasMarker(line) && !line!.startsWith('#');
    let gone = 0;
    return [...markers].sort((a, b) => a.line - b.line).map(({ line, below }) => {
        const end = lines.length - below;
        let items = 0;
        let ends = false;
        if (goesOn(lines[line]) && !goesOn(lines[line - 1])) {
            for (let next = line + 1; next < end && !ends && !hasMarker(lines[next]); next += 1) {
                if (lines[next] === '' && next < end - 1) ends = true;
                else items += 1;
            }
        }
        const list = { line: line - gone, items, ends };
        if (ends) gone += 1;
        return list;
    });
};

const escapeHtml = (value: string): string => value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** The primer's plain text as editor HTML: one paragraph per line. */
export const primerTextToHtml = (text: string): string => {
    if (!text) {
        return '<p></p>';
    }
    return text
        .split(/\r\n|\r|\n/)
        .map((line) => (line ? `<p>${escapeHtml(line)}</p>` : '<p></p>'))
        .join('');
};

/** The primer's text with a drawing under the line of the caret (null: at the end). */
export const primerTextWithDrawing = (text: string, src: string, caret: number | null): string => {
    const lineEnd = caret === null ? -1 : text.indexOf('\n', caret);
    const above = lineEnd < 0 ? text : text.slice(0, lineEnd);
    const below = lineEnd < 0 ? '' : text.slice(lineEnd + 1);
    return `${above ? primerTextToHtml(above) : ''}<img src="${escapeHtml(src)}">${primerTextToHtml(below)}`;
};

const comparable = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Whether a report of the editor's text already holds what the primer handed
 * over. Until it does, a report is older than the primer's text (the empty
 * page, a page still loading) and must not replace it.
 */
export const editorTextCoversPrimer = (editorText: string, primerText: string): boolean => (
    comparable(editorText).startsWith(comparable(primerText))
);

const plainParagraphs = (html: string): string | null => {
    const text = html.replace(/<\/?p>|<br\s*\/?>/gi, ' ');
    return text.includes('<') ? null : comparable(text);
};

/**
 * Whether `html`, given to the editor while the primer holds the note, is only
 * the primer's own text coming back. For the screen's own state (`reported`
 * given) that is also a text the primer reported before, or the start of what
 * has been typed since; a load asked for in so many words (undo) goes back to
 * such a text on purpose.
 */
export const isPrimerEcho = (html: string, primerHtml: string, reported?: readonly string[]): boolean => {
    const loaded = plainParagraphs(html);
    if (loaded === null) {
        return false;
    }
    const current = plainParagraphs(primerHtml) ?? '';
    return loaded === current
        || (reported !== undefined
            && (current.startsWith(loaded) || reported.some((item) => plainParagraphs(item) === loaded)));
};

export const PRIMER_HANDOVER_MESSAGE_TYPE = 'vaulto-primer-handover';

// Page side. `flat(doc)`: the document as the primer sees it, a line per text
// block, with the document position of every offset (its length included).
const PRIMER_PAGE_HELPERS = `
    const flat = (doc) => {
      let text = '';
      const at = [];
      let first = true;
      let end = 0;
      doc.descendants((node, pos) => {
        if (!node.isTextblock) return true;
        if (!first) { text += '\\n'; at.push(end); }
        first = false;
        node.forEach((child, offset) => {
          const value = child.isText ? child.text : (child.type.name === 'hardBreak' ? '\\n' : '\\ufffc');
          for (let i = 0; i < value.length; i += 1) at.push(pos + 1 + offset + i);
          text += value;
        });
        end = pos + 1 + node.content.size;
        return false;
      });
      at.push(end);
      return { text, at };
    };
    const select = (tr, from, to) => {
      const Any = view.state.selection.constructor;
      const caret = Any.findFrom(tr.doc.resolve(from), 1, true) || Any.findFrom(tr.doc.resolve(from), -1, true);
      if (!caret) return tr;
      return tr.setSelection(to > from ? caret.constructor.create(tr.doc, from, to) : caret.constructor.create(tr.doc, from));
    };
    const typeLines = (text) => {
      text.split(/\\r\\n|\\r|\\n/).forEach((line, index) => {
        if (index > 0) {
          if (typeof editor.commands.enter === 'function') editor.commands.enter();
          else editor.commands.splitBlock();
        }
        // The space after a marker is a key like any other: the page's rules see it.
        const word = line.replace(/ $/, '');
        if (word) view.dispatch(view.state.tr.insertText(word).scrollIntoView());
        if (word === line) return;
        const { from, to } = view.state.selection;
        if (view.someProp?.('handleTextInput', (type) => type(view, from, to, ' '))) return;
        view.dispatch(view.state.tr.insertText(' ').scrollIntoView());
      });
    };`;

// Page side, for a text that is in the page as one paragraph per line.
const PRIMER_LIST_HELPERS = `
    const marked = new RegExp(${JSON.stringify(LINE_SHORTCUT)});
    const paragraphs = (text) => text.split(/\\r\\n|\\r|\\n/).map((line) => (
      view.state.schema.nodes.paragraph.create(null, line ? view.state.schema.text(line) : null)
    ));
    const lineAt = (doc, line) => {
      let index = 0;
      let found = null;
      doc.descendants((node, pos, parent) => {
        if (!node.isTextblock) return true;
        if (index === line) found = { node, pos, parent };
        index += 1;
        return false;
      });
      return found;
    };
    // The space of the marker is typed again, for the page's own input rules to
    // make the list; then the lines after it go in. The caret stays before the
    // same text. Nothing happens if the line no longer has the marker.
    const makeList = ({ line, items, ends }) => {
      const found = lineAt(view.state.doc, line);
      const marker = found && found.node.type.name === 'paragraph' && found.parent === view.state.doc
        && marked.exec(found.node.textContent);
      if (!marker) return;
      const before = flat(view.state.doc);
      const caret = before.at.indexOf(view.state.selection.head);
      let left = before.at.length - caret;
      const at = found.pos + 1 + marker[1].length;
      view.dispatch(select(view.state.tr.delete(at, at + 1), at, at));
      if (!view.someProp('handleTextInput', (type) => type(view, at, at, ' '))) {
        view.dispatch(view.state.tr.insertText(' ', at));
      }
      const made = lineAt(view.state.doc, line);
      if (made.parent !== view.state.doc && (items || ends)) {
        const tr = view.state.tr;
        const list = tr.doc.resolve(made.pos).node(1);
        let end = tr.doc.resolve(made.pos).after(1);
        for (let i = 0; i < items; i += 1) {
          const next = tr.doc.nodeAt(end);
          if (!next || next.type.name !== 'paragraph') break;
          const item = list.type.name === 'blockquote' ? next : list.lastChild.type.create(null, next);
          tr.delete(end, end + next.nodeSize).insert(end - 1, item);
          end += item.nodeSize;
        }
        const empty = tr.doc.nodeAt(end);
        if (ends && empty && empty.isTextblock && !empty.content.size) {
          tr.delete(end, end + empty.nodeSize);
          const emptyAt = before.text.split('\\n').slice(0, line + items + 1).join('\\n').length + 1;
          if (caret < emptyAt) left -= 1;
        }
        view.dispatch(tr);
      }
      const after = flat(view.state.doc);
      const place = after.at[after.at.length - left];
      if (caret >= 0 && place !== undefined) view.dispatch(select(view.state.tr, place, place).setMeta('addToHistory', false).scrollIntoView());
    };`;

/**
 * The primer's text into a new note, idempotent: a page that already holds it
 * (it may have loaded with the text as its initial content) is left as is, a
 * page holding the start of it (or nothing) gets the whole text, and anything
 * else keeps the primer text in front of it. With `focus`, the page also puts
 * its caret where the primer's was (`selection`, else the end). The page's own
 * focus is set together with the selection (view.focus): the browser's focus()
 * alone puts the caret at the start of the page. A handover asked for again
 * (same `token`) that already ran changes nothing: a drawing put in since makes
 * the page's text differ from the primer's.
 */
export const buildPrimerHandoverJs = ({ token, text, focus, selection = null }: {
    token: number;
    text: string;
    focus: boolean;
    selection?: { start: number; end: number } | null;
}): string => `
(() => {
  const report = (payload) => {
    try {
      window.ReactNativeWebView?.postMessage(JSON.stringify({ type: '${PRIMER_HANDOVER_MESSAGE_TYPE}', payload }));
    } catch (error) {}
  };
  try {
    const editor = document.querySelector('.ProseMirror')?.editor;
    if (!editor) { report({ action: 'no-editor' }); return; }
    const view = editor.view;${PRIMER_PAGE_HELPERS}${PRIMER_LIST_HELPERS}
    if (view.vaultoPrimerHandover === ${token}) { report({ action: 'none', again: true }); return; }
    const text = ${JSON.stringify(text)};
    const selection = ${JSON.stringify(selection)};
    const doc = view.state.doc;
    const current = doc.textBetween(0, doc.content.size, '\\n', ' ');
    let action = 'none';
    if (text && !current.startsWith(text)) {
      const tr = view.state.tr;
      if (text.startsWith(current)) {
        // Exact text, spaces included: a parsed HTML copy drops a trailing space.
        tr.replaceWith(0, doc.content.size, paragraphs(text));
        action = 'replace';
      } else {
        tr.insert(0, paragraphs(text));
        action = 'prepend';
      }
      view.dispatch(tr);
    }
    const now = flat(view.state.doc);
    const last = now.at.length - 1;
    // Without a selection (a text loaded by the app): the end of the note.
    const from = selection ? Math.min(selection.start, last) : last;
    const to = selection ? Math.min(Math.max(selection.end, selection.start), last) : last;
    view.dispatch(select(view.state.tr, now.at[from], now.at[to]).setMeta('addToHistory', false).scrollIntoView());
    if (${focus ? 'true' : 'false'}) view.focus();
    view.vaultoPrimerHandover = ${token};
    report({ action, before: current.length, typed: text.length, after: view.state.doc.textContent.length, focused: view.hasFocus() });
  } catch (error) {
    report({ action: 'error', message: String(error && error.message || error) });
  }
})();
true;
`;

/**
 * Asked of the page right before Android focus moves: remember where the
 * primer's typing ended. A key that reached the primer in that very moment
 * comes to the page after keys typed straight into it, and belongs before them
 * (`late` below). Focus waits for the answer (`token`), however long: the page
 * takes keys ahead of the scripts still waiting for it, so moving on while it
 * is busy (3.4 s seen) puts the next words before the last ones. The primer
 * keeps the typing meanwhile; a page mounted anew is asked again.
 *
 * With `text` (the primer's, all of the note until this moment) the page first
 * checks that it has every word of it, in order, and takes the text again if it
 * lacks one: an edit repeated in a list may not find its place (Enter twice
 * leaves the list, where the primer has an empty line). Not with a picture in it.
 */
export const buildPrimerMarkJs = (token: number, text: string | null = null): string => `
(() => {
  const editor = document.querySelector('.ProseMirror')?.editor;
  const view = editor?.view;
  let restored = false;
  try {
    const text = ${JSON.stringify(text)};
    if (view && text !== null) {${PRIMER_PAGE_HELPERS}${PRIMER_LIST_HELPERS}
      const words = (value) => value.split('\\n').map((line) => {
        let rest = line;
        while (marked.test(rest)) rest = rest.replace(marked, '');
        return rest;
      }).join(' ').split(/\\s+/).filter(Boolean);
      const now = flat(view.state.doc).text;
      const typed = words(text);
      let found = 0;
      words(now).forEach((word) => { if (word === typed[found]) found += 1; });
      if (found < typed.length && !now.includes('\\ufffc')) {
        view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, paragraphs(text)));
        const { at } = flat(view.state.doc);
        view.dispatch(select(view.state.tr, at[at.length - 1], at[at.length - 1]));
        ${JSON.stringify(text === null ? [] : primerLists(text, primerMarkers(text)))}.forEach(makeList);
        restored = true;
      }
    }
  } catch (error) {
    console.warn('Checking the primer text failed', error);
  }
  if (view) view.vaultoPrimerMark = view.state.selection.head;
  window.ReactNativeWebView?.postMessage(JSON.stringify({ type: '${PRIMER_HANDOVER_MESSAGE_TYPE}', payload: { action: 'mark', token: ${token}, ...(restored ? { restored } : {}) } }));
})();
true;
`;

/**
 * An edit made in the primer after its text went to the page, repeated there.
 * Typing at the end goes in at the page's caret (after a player or a drawing
 * the command inserted), or with `late` at the mark. Anything else is found by
 * its place in the text, or by its distance from the caret (the mark) when the
 * page's text changed around it.
 */
export const buildPrimerEditJs = (edit: PrimerEdit, late = false): string => `
(() => {
  try {
    const editor = document.querySelector('.ProseMirror')?.editor;
    if (!editor) return;
    const view = editor.view;${PRIMER_PAGE_HELPERS}
    const edit = ${JSON.stringify(edit)};
    const mark = ${late ? 'view.vaultoPrimerMark' : 'undefined'};
    // The mark is a place in the text it was set in. After a text loaded since
    // it is any place ("e" of "eggs" went in below "after").
    const isMark = () => {
      if (typeof mark !== 'number' || mark > view.state.doc.content.size) return false;
      const $mark = view.state.doc.resolve(mark);
      if (!$mark.parent.isTextblock) return false;
      const line = $mark.parent.textBetween(0, $mark.parentOffset, '\\n', '\\ufffc');
      const typed = (edit.before + edit.removed).split('\\n').pop();
      if (edit.start + edit.removed.length < edit.length) return true;
      return typed ? typed.endsWith(line) || line.endsWith(typed) : !line;
    };
    const late = isMark();
    // Enter where the typing ended; returns the place after it.
    const enterAt = (pos) => {
      const { state } = view;
      const $pos = state.doc.resolve(pos);
      const holder = $pos.depth > 1 ? $pos.node(-1).type.name : '';
      const isItem = /item$/i.test(holder);
      const leave = isItem ? editor.commands.liftListItem : editor.commands.lift;
      if (holder && $pos.parentOffset === 0 && leave) {
        // Nothing in the line before it: Enter ends the list. The text keeps its lines.
        const before = flat(state.doc);
        const line = before.at.indexOf(pos);
        const caret = before.at.indexOf(state.selection.head);
        view.dispatch(select(state.tr, pos, pos));
        leave(holder);
        const { at } = flat(view.state.doc);
        view.dispatch(select(view.state.tr, at[caret], at[caret]));
        return at[line];
      }
      const depth = isItem ? 2 : 1;
      const isHeading = $pos.parent.type.name === 'heading';
      view.dispatch(state.tr.split(pos, depth, isHeading ? [{ type: state.schema.nodes.paragraph }] : undefined));
      return pos + depth * 2;
    };
    // The keys typed into the page after the mark, and its caret, stay behind it.
    const insertLate = (tr, pos, text) => {
      if (tr.docChanged) view.dispatch(tr);
      text.split(/\\r\\n|\\r|\\n/).forEach((line, index) => {
        if (index > 0) pos = enterAt(pos);
        if (line) { view.dispatch(view.state.tr.insertText(line, pos)); pos += line.length; }
      });
      view.vaultoPrimerMark = pos;
      view.dispatch(view.state.tr.scrollIntoView());
    };
    const append = (text) => {
      if (late) insertLate(view.state.tr, mark, text);
      else typeLines(text);
    };
    if (!edit.removed && edit.start === edit.length) { append(edit.inserted); return; }
    const now = flat(view.state.doc);
    let start = edit.start;
    const context = edit.before + edit.removed;
    if (now.text.substr(start - edit.before.length, context.length) !== context) {
      const end = now.at.indexOf(late ? mark : view.state.selection.head);
      start = end - (edit.length - edit.start);
      if (end < 0 || start < 0 || now.text.substr(start, edit.removed.length) !== edit.removed) {
        console.warn('A primer edit did not find its place');
        if (edit.inserted) append(edit.inserted);
        return;
      }
    }
    const from = now.at[start];
    const tr = view.state.tr;
    if (edit.removed) tr.delete(from, now.at[start + edit.removed.length]);
    if (late) {
      const after = tr.mapping.map(mark);
      if (from === after) { insertLate(tr, from, edit.inserted); return; }
      if (edit.inserted) tr.insertText(edit.inserted, from);
      view.vaultoPrimerMark = tr.mapping.map(mark);
      view.dispatch(tr.scrollIntoView());
      return;
    }
    if (/[\\r\\n]/.test(edit.inserted)) {
      view.dispatch(select(tr, from, from));
      typeLines(edit.inserted);
      return;
    }
    if (edit.inserted) tr.insertText(edit.inserted, from);
    view.dispatch(tr.scrollIntoView());
  } catch (error) {
    console.warn('Repeating a primer edit failed', error);
  }
})();
true;
`;

/** The lists of the handed text (primerLists), made in the page. */
export const buildPrimerListsJs = (lists: readonly PrimerList[]): string => `
(() => {
  try {
    const editor = document.querySelector('.ProseMirror')?.editor;
    if (!editor) return;
    const view = editor.view;${PRIMER_PAGE_HELPERS}${PRIMER_LIST_HELPERS}
    ${JSON.stringify(lists)}.forEach(makeList);
  } catch (error) {
    console.warn('A primer shortcut failed', error);
  }
})();
true;
`;
