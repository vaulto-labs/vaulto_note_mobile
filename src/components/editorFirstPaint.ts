/**
 * A saved note's text on screen before its editor is.
 *
 * The editor page is half a megabyte of script that a phone compiles and runs
 * before it draws anything: an opened note stayed blank for seconds. The page
 * now first draws the beginning of the note as plain elements, with the
 * editor's own classes and styles in the editor's own place, and only then
 * starts the editor. Once the editor shows the note, the copy goes, in the same
 * frame, and the scroll position with it, so nothing moves.
 *
 * The copy is only looked at: a tap does nothing until the editor is there, as
 * on the blank page before. A note with anything but plain note elements in it
 * is not drawn like this; the editor starts at once.
 *
 * Kept as a string: Hermes release builds have no function source.
 */
const EDITOR_SCRIPT_TAG = '<script type="module"';
const HELD_SCRIPT_TYPE = 'vaulto/held-editor';

export const EDITOR_FIRST_PAINT_ID = 'vaulto-first-paint';

/** The page with its editor script waiting for the first paint; unchanged if the script is not found. */
export const withFirstPaint = (sourceHtml: string): string => (
    sourceHtml.split(EDITOR_SCRIPT_TAG).length === 2
        ? sourceHtml
            // First in the head: it runs before everything else in the page.
            .replace(EDITOR_SCRIPT_TAG, () => `<script>${getEditorFirstPaintJs()}</script><script type="${HELD_SCRIPT_TYPE}"`)
        : sourceHtml
);

const getEditorFirstPaintJs = (): string => String.raw`
(function () {
  var started = false;
  var start = function () {
    if (started) return;
    started = true;
    var held = document.querySelector('script[type="${HELD_SCRIPT_TYPE}"]');
    if (!held) return;
    var script = document.createElement('script');
    script.type = 'module';
    script.textContent = held.textContent;
    held.parentNode.replaceChild(script, held);
  };
  var ALLOWED = /^(P|H[1-6]|UL|OL|LI|LABEL|INPUT|SPAN|DIV|STRONG|B|EM|I|S|DEL|STRIKE|U|MARK|A|CODE|BLOCKQUOTE|BR|IMG)$/;
  /** As the editor writes the same elements. False: something else is in the note. */
  var prepare = function (root) {
    var all = root.querySelectorAll('*');
    var i;
    for (i = 0; i < all.length; i += 1) {
      var element = all[i];
      if (!ALLOWED.test(element.tagName)) return false;
      for (var j = element.attributes.length - 1; j >= 0; j -= 1) {
        if (/^(on|id$|class$|contenteditable$)/i.test(element.attributes[j].name)) element.removeAttribute(element.attributes[j].name);
      }
      if (element.style && /url\(/i.test(element.getAttribute('style') || '')) element.removeAttribute('style');
    }
    var items = root.querySelectorAll('li[data-type="taskItem"]');
    for (i = 0; i < items.length; i += 1) {
      var item = items[i];
      if (item.firstElementChild && item.firstElementChild.tagName === 'LABEL') continue;
      var body = document.createElement('div');
      while (item.firstChild) body.appendChild(item.firstChild);
      var label = document.createElement('label');
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = item.getAttribute('data-checked') === 'true';
      label.appendChild(box);
      label.appendChild(document.createElement('span'));
      item.appendChild(label);
      item.appendChild(body);
    }
    // A picture is a block of its own in the editor, also when it was stored in a line.
    var pictures = root.querySelectorAll('p > img');
    for (i = 0; i < pictures.length; i += 1) {
      var line = pictures[i].parentNode;
      var rest = line.cloneNode(false);
      while (pictures[i].nextSibling) rest.appendChild(pictures[i].nextSibling);
      line.parentNode.insertBefore(pictures[i], line.nextSibling);
      if (rest.firstChild) line.parentNode.insertBefore(rest, pictures[i].nextSibling);
    }
    var texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var text;
    while ((text = texts.nextNode())) {
      text.nodeValue = text.nodeValue.replace(/[ \t\r\n]+/g, ' ');
    }
    var lines = root.querySelectorAll('p,h1,h2,h3,h4,h5,h6');
    for (i = 0; i < lines.length; i += 1) {
      var last = lines[i].lastChild;
      if (!last || last.nodeName === 'BR') lines[i].appendChild(document.createElement('br'));
    }
    return true;
  };
  /** The first screens of the note; a long one is laid out whole only once, by the editor. */
  var beginning = function (from, to, room) {
    while (from.firstChild && room > 0) {
      var node = from.firstChild;
      if ((node.nodeName === 'UL' || node.nodeName === 'OL') && node.childNodes.length > 1) {
        var list = node.cloneNode(false);
        to.appendChild(list);
        room = beginning(node, list, room);
        from.removeChild(node);
      } else {
        to.appendChild(node);
        room -= Math.max(40, (node.textContent || '').length);
      }
    }
    return room;
  };
  var draw = function (html) {
    var template = document.createElement('template');
    template.innerHTML = html;
    var note = document.createElement('div');
    beginning(template.content, note, Math.max(4000, window.innerWidth * window.innerHeight / 80));
    if (!note.textContent.trim() && !note.querySelector('img,li')) return false;
    if (!prepare(note)) return false;
    note.className = 'tiptap ProseMirror';
    note.style.cssText = 'position:relative;min-height:100%;overflow:visible;word-wrap:break-word;white-space:break-spaces;font-variant-ligatures:none;font-feature-settings:"liga" 0';
    var layer = document.createElement('div');
    layer.id = '${EDITOR_FIRST_PAINT_ID}';
    layer.style.cssText = 'position:absolute;height:100%;width:100%;top:0;bottom:0;overflow:auto';
    // Seen, not touched: links and boxes answer once the editor is there.
    var ignore = function (event) { event.preventDefault(); event.stopPropagation(); };
    layer.addEventListener('click', ignore, true);
    layer.appendChild(note);
    // After the editor's place: whoever looks for the editor finds the real one first.
    document.body.appendChild(layer);
    var done = false;
    var observer = null;
    var timer = null;
    var handOver = function () {
      if (done) return;
      var root = document.getElementById('root');
      var editorDom = root && root.querySelector('.ProseMirror');
      if (!editorDom || !editorDom.editor || !editorDom.firstChild) return;
      done = true;
      if (observer) observer.disconnect();
      clearInterval(timer);
      var place = root.firstElementChild;
      if (place && layer.scrollTop > 0) place.scrollTop = layer.scrollTop;
      layer.remove();
      if (window.__vaultoScanTags) window.__vaultoScanTags();
    };
    // Before the next frame when the editor comes in; the timer in case it is filled later.
    observer = new MutationObserver(handOver);
    observer.observe(document.getElementById('root'), { childList: true, subtree: true });
    timer = setInterval(handOver, 16);
    return true;
  };
  var began = Date.now();
  var look = function () {
    var waiting = false;
    try {
      // The app sets both in one script as the page starts (tentap).
      if (!window.contentInjected && Date.now() - began < 300) { waiting = true; setTimeout(look, 4); return; }
      if (typeof window.initialContent === 'string' && document.getElementById('root') && draw(window.initialContent)) {
        waiting = true;
        // Drawn, then the long script; a page that is not on screen has no frames.
        requestAnimationFrame(function () { setTimeout(start, 0); });
        setTimeout(start, 200);
      }
    } catch (error) {
      waiting = false;
    } finally {
      if (!waiting) start();
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', look);
  else look();
})();
`;
