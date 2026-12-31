/**
 * The editor page pushes its HTML to React Native after every change.
 *
 * Normally the app pulls the text (tentap getHTML) 150 ms after typing stops,
 * which is a WebView round trip. Leaving with Home in that window lost the last
 * keystrokes: Android pauses the WebView in the background, so the pull only
 * answered once the app came back, or never if the system closed it. A pushed
 * copy is already on the RN side when the app goes to the background.
 *
 * That is the whole note for every letter, and tiptap writes it by building all
 * of its elements anew: in a long note the letters came late. Blocks and list
 * items that did not change are the same objects in the next document, so their
 * HTML is kept. If the pieces ever differ from what tiptap itself writes
 * (checked for the first change and in every pause), tiptap's text is sent and
 * the pieces are not used again.
 *
 * tiptap keeps its Editor on the `.ProseMirror` element (`dom.editor`).
 * Kept as a string: Hermes release builds have no function source.
 */
export const EDITOR_SNAPSHOT_MESSAGE_TYPE = 'vaulto-editor-html-snapshot';

export const getEditorSnapshotJs = (): string => String.raw`
(function () {
  if (window.__vaultoEditorSnapshot) return;
  window.__vaultoEditorSnapshot = true;
  var queued = false;
  var pieces = typeof WeakMap === 'function' ? new WeakMap() : null;
  var checked = false;
  var checkTimer = null;
  var LISTS = { taskList: 1, bulletList: 1, orderedList: 1 };
  var outer = function (serializer, node) {
    var holder = document.createElement('div');
    holder.appendChild(serializer.serializeNode(node));
    return holder.innerHTML;
  };
  var pieceOf = function (serializer, node) {
    var html = pieces.get(node);
    if (html !== undefined) return html;
    if (LISTS[node.type.name] && node.childCount > 1) {
      var shell = outer(serializer, node.type.create(node.attrs, null, node.marks));
      var end = shell.lastIndexOf('</');
      html = shell.slice(0, end) + joined(serializer, node) + shell.slice(end);
    } else {
      html = outer(serializer, node);
    }
    pieces.set(node, html);
    return html;
  };
  var joined = function (serializer, parent) {
    var html = '';
    parent.forEach(function (child) { html += pieceOf(serializer, child); });
    return html;
  };
  /** The note from its pieces, or null when they cannot be used. */
  var fromPieces = function (editor) {
    if (!pieces) return null;
    try {
      var serializer = editor.schema.cached.domSerializer;
      return serializer ? joined(serializer, editor.state.doc) : null;
    } catch (error) {
      pieces = null;
      return null;
    }
  };
  var post = function (html) {
    window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify({
      type: '${EDITOR_SNAPSHOT_MESSAGE_TYPE}',
      payload: html
    }));
  };
  var send = function (editor) {
    queued = false;
    try {
      var html = checked ? fromPieces(editor) : null;
      if (html !== null) {
        post(html);
      } else {
        html = editor.getHTML();
        post(html);
        if (!checked && pieces && fromPieces(editor) !== html) pieces = null;
        checked = true;
      }
      if (!pieces) return;
      if (checkTimer) clearTimeout(checkTimer);
      checkTimer = setTimeout(function () {
        checkTimer = null;
        try {
          var written = editor.getHTML();
          if (fromPieces(editor) === written) return;
          pieces = null;
          post(written);
        } catch (error) {}
      }, 1000);
    } catch (error) {}
  };
  var attach = function () {
    var dom = document.querySelector('.ProseMirror');
    var editor = dom && dom.editor;
    if (!editor || typeof editor.on !== 'function') return false;
    if (dom.__vaultoSnapshotAttached) return true;
    dom.__vaultoSnapshotAttached = true;
    editor.on('update', function () {
      // One message per burst of changes in the same task (e.g. a paste).
      if (queued) return;
      queued = true;
      Promise.resolve().then(function () { send(editor); });
    });
    return true;
  };
  if (!attach()) {
    var timer = setInterval(function () { if (attach()) clearInterval(timer); }, 250);
  }
})();
`;
