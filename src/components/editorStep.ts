/**
 * Undo and Redo in the page: the document becomes the text of the step by
 * changing only the stretch that differs, with the caret at the end of it and
 * the place in view. Loading the whole text anew moved the caret, and a long
 * note with it, to the very end, far from what had changed.
 *
 * The keyboard stays as it is, up or down.
 *
 * Kept as a string: Hermes release builds have no function source.
 */
export const buildStepJs = (html: string): string => `
(function vaultoStep() {
  var dom = document.querySelector('.ProseMirror');
  var editor = dom && dom.editor;
  // Not up yet: the app asks what the page shows and sends the text again.
  if (!editor) return;
  var view = editor.view;
  var holder = document.createElement('div');
  holder.innerHTML = ${JSON.stringify(html)};
  var next = view.state.schema.cached.domParser.parse(holder, { preserveWhitespace: true });
  var now = view.state.doc;
  var from = now.content.findDiffStart(next.content);
  if (from === null) return;
  var end = now.content.findDiffEnd(next.content);
  var over = Math.max(0, from - Math.min(end.a, end.b));
  var tr = view.state.tr;
  try {
    tr.replace(from, end.a + over, next.slice(from, end.b + over));
    if (!tr.doc.eq(next)) throw new Error('not the text of the step');
  } catch (error) {
    // The two texts are built too differently: all of it, the caret still where they part.
    tr = view.state.tr.replaceWith(0, now.content.size, next.content);
  }
  var changed = Math.max(0, Math.min(end.b + over, tr.doc.content.size));
  tr.setSelection(view.state.selection.constructor.near(tr.doc.resolve(changed), -1));
  view.dispatch(tr);
  if (!view.coordsAtPos) return;
  var show = function () {
    var box = dom.parentElement;
    while (box && !(/auto|scroll/.test(getComputedStyle(box).overflowY) && box.scrollHeight > box.clientHeight + 1)) box = box.parentElement;
    if (!box) return;
    var caret = view.coordsAtPos(Math.min(view.state.selection.head, view.state.doc.content.size));
    var frame = box.getBoundingClientRect();
    var bottom = frame.bottom - (window.__vaultoCaretInsetBottom || 0);
    if (caret.top >= frame.top && caret.bottom <= bottom) return;
    // Out of sight: a third of the way down, with what is around it.
    box.scrollTop += caret.top - frame.top - Math.max(0, bottom - frame.top) / 3;
  };
  show();
  requestAnimationFrame(show);
})();
true;
`;
