/** The tags' colour for a page already open whose theme has changed. */
export const getTagColorCss = (color: string): string => `::highlight(vaulto-tag) { color: ${color}; }`;

/**
 * #tags coloured inside the editor, as they already are on the note cards.
 *
 * Uses the CSS Custom Highlight API: ranges are painted without touching the
 * DOM, so ProseMirror never sees a change (no extra marks in the saved HTML,
 * caret and undo unaffected). Older WebViews without the API just show plain
 * text. The pattern matches `TAG_REGEX` in utils/tags.ts.
 *
 * Kept as a string (String.raw keeps the regex backslashes): Hermes release
 * builds have no function source to serialise.
 */
export const getTagHighlightJs = (color: string): string => String.raw`
(function () {
  if (window.__vaultoTagHighlight) return;
  window.__vaultoTagHighlight = true;
  if (!window.CSS || !CSS.highlights || typeof Highlight === 'undefined' || typeof Range === 'undefined') return;
  var style = document.createElement('style');
  style.textContent = '::highlight(vaulto-tag) { color: ${color}; }';
  (document.head || document.documentElement).appendChild(style);
  var pattern = /(^|[\s(])#([\p{L}\p{N}_][\p{L}\p{N}_-]{0,39})/gu;
  var numberOnly = /^\p{N}+$/u;
  var shown = 0;
  // Also called when the first paint gives way to the editor (editorFirstPaint.ts):
  // the tags keep their colour in between.
  var scan = window.__vaultoScanTags = function () {
    var root = document.querySelector('.ProseMirror');
    if (!root) return;
    var ranges = [];
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var node;
    while ((node = walker.nextNode())) {
      var text = node.nodeValue;
      if (!text || text.indexOf('#') < 0) continue;
      pattern.lastIndex = 0;
      var match;
      while ((match = pattern.exec(text))) {
        var raw = match[2].replace(/[-_]+$/, '');
        if (!raw || numberOnly.test(raw)) continue;
        var start = match.index + match[1].length;
        var range = new Range();
        range.setStart(node, start);
        range.setEnd(node, start + 1 + raw.length);
        ranges.push(range);
      }
    }
    if (!ranges.length && !shown) return;
    shown = ranges.length;
    var highlight = new Highlight();
    ranges.forEach(function (item) { highlight.add(item); });
    CSS.highlights.set('vaulto-tag', highlight);
  };
  var timer = null;
  var schedule = function () {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; scan(); }, 120);
  };
  new MutationObserver(schedule).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  schedule();
})();
`;
