/**
 * A text that came to the open note from elsewhere (a transcript, a sync) goes
 * into the page beside what is typed there.
 *
 * The page is up to seconds behind React Native on a busy phone: any whole text
 * sent to it replaces keys React Native has not heard of yet, and merging those
 * late keys in and sending the note again only opens the next such window. So
 * the page gets the change itself, `base` -> `next`, and makes it in the
 * document it has at that moment, in one step with no key in between. Typed
 * paragraphs, the caret and the undo steps stay. It then answers with its HTML;
 * every report before that answer is of the text without the change, every one
 * after it is the note.
 *
 * Kept as a string: Hermes release builds have no function source.
 */
export const EDITOR_ADOPT_MESSAGE_TYPE = 'vaulto-editor-adopted';

export type EditorAdoptAnswer = { id: number; html?: string; error?: string };

/** A text on its way into the page: what `next` was made from, and it. */
export type EditorAdopt = { id: number; base: string; next: string; sent: boolean };

export const buildAdoptJs = ({ id, base, next }: { id: number; base: string; next: string }): string => `
(function () {
  var answer = function (payload) {
    window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify({ type: '${EDITOR_ADOPT_MESSAGE_TYPE}', payload: payload }));
  };
  // Not up yet: asked again until there is an answer.
  var dom = document.querySelector('.ProseMirror');
  var editor = dom && dom.editor;
  if (!editor) return;
  var view = editor.view;
  if (view.vaultoAdopted >= ${id}) { answer({ id: ${id}, html: editor.getHTML() }); return; }
  try {
    var parse = function (html) {
      var holder = document.createElement('div');
      holder.innerHTML = html;
      return view.state.schema.cached.domParser.parse(holder, { preserveWhitespace: true });
    };
    var tr = view.state.tr;
    var edits = [];
    var filled = null;
    var children = function (node) { var list = []; node.forEach(function (child) { list.push(child); }); return list; };
    // Colours are written in more than one way.
    var keyOf = function (node) { return JSON.stringify(node.toJSON(), function (name, value) { return name === 'color' ? undefined : value; }); };
    // For each block of a its index in b, or -1 (longest common subsequence).
    var align = function (a, b) {
      var x = a.map(keyOf), y = b.map(keyOf), at = x.map(function () { return -1; });
      var start = 0, endA = x.length, endB = y.length, i, j;
      while (start < endA && start < endB && x[start] === y[start]) { at[start] = start; start += 1; }
      while (endA > start && endB > start && x[endA - 1] === y[endB - 1]) { endA -= 1; endB -= 1; at[endA] = endB; }
      if ((endA - start) * (endB - start) > 1000000) return at;
      var lengths = [];
      for (i = endA; i >= start; i -= 1) {
        lengths[i] = [];
        for (j = endB; j >= start; j -= 1) {
          lengths[i][j] = i === endA || j === endB ? 0
            : x[i] === y[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
        }
      }
      for (i = start, j = start; i < endA && j < endB;) {
        if (x[i] === y[j]) { at[i] = j; i += 1; j += 1; } else if (lengths[i + 1][j] >= lengths[i][j + 1]) i += 1; else j += 1;
      }
      return at;
    };
    // How much of the shorter block both have at the start and the end; 0: not one block changed into the other.
    var likeness = function (x, y) {
      if (x.type !== y.type) return 0;
      if (!x.isTextblock) return x.isLeaf ? 0 : 1;
      var one = x.textContent, two = y.textContent, shorter = Math.min(one.length, two.length), head = 0, tail = 0;
      while (head < shorter && one[head] === two[head]) head += 1;
      while (tail < shorter - head && one[one.length - 1 - tail] === two[two.length - 1 - tail]) tail += 1;
      return shorter && (head + tail) * 2 >= shorter ? (head + tail) / Math.max(one.length, two.length) + 0.01 : 0;
    };
    // The blocks of a that b has changed, too: paired in order with what is most like them between the same neighbours.
    var pair = function (at, a, b) {
      var paired = at.slice(), i = 0, free = 0;
      while (i < at.length) {
        if (at[i] >= 0) { free = at[i] + 1; i += 1; continue; }
        var end = i;
        while (end < at.length && at[end] < 0) end += 1;
        var limit = end < at.length ? at[end] : b.length;
        if ((end - i) * (limit - free) <= 40000) {
          var best = [], x, y;
          for (x = end; x >= i; x -= 1) {
            best[x] = [];
            for (y = limit; y >= free; y -= 1) {
              best[x][y] = x === end || y === limit ? 0 : Math.max(best[x + 1][y], best[x][y + 1], likeness(a[x], b[y]) && likeness(a[x], b[y]) + best[x + 1][y + 1]);
            }
          }
          for (x = i, y = free; x < end && y < limit;) {
            var like = likeness(a[x], b[y]);
            if (like && best[x][y] === like + best[x + 1][y + 1]) { paired[x] = y; x += 1; y += 1; } else if (best[x][y] === best[x + 1][y]) x += 1; else y += 1;
          }
        }
        i = end;
      }
      return paired;
    };
    // The one stretch in which b differs from a: [from, to) of a is [from, end) of b.
    var stretch = function (a, b) {
      var from = a.content.findDiffStart(b.content);
      if (from === null) return null;
      var end = a.content.findDiffEnd(b.content);
      var over = Math.max(0, from - Math.min(end.a, end.b));
      return { from: from, to: end.a + over, end: end.b + over };
    };
    // Changed here and there: both stay, the typed one first.
    var keepBoth = function (after, now, theirs) {
      if (theirs.textContent && now.textContent.indexOf(theirs.textContent) >= 0) return;
      edits.push({ from: after, to: after, content: theirs });
    };
    // was -> theirs is the change; now, at pos, is what the page has of was.
    var mergeNode = function (was, theirs, now, pos) {
      if (keyOf(now) === keyOf(theirs)) return;
      var end = pos + now.nodeSize;
      var untouched = keyOf(now) === keyOf(was);
      if (was.type !== theirs.type || was.type !== now.type || was.isLeaf) {
        if (untouched) edits.push({ from: pos, to: end, content: theirs });
        else keepBoth(end, now, theirs);
        return;
      }
      if (!was.isTextblock) mergeChildren(was, theirs, now, pos + 1);
      else {
        var change = stretch(was, theirs);
        var typed = stretch(was, now);
        if (change) {
          var shift = 0;
          if (typed && change.from === typed.from && change.to === typed.to && change.from === change.to) {
            // Both went on from the same place.
            if (!was.content.size || !/^\\s/.test(theirs.textBetween(change.from, change.end, ' ', ' '))) { keepBoth(end, now, theirs); return; }
            shift = typed.end - typed.to;
          } else if (typed && change.from >= typed.to) shift = typed.end - typed.to;
          else if (typed && change.to > typed.from) { keepBoth(end, now, theirs); return; }
          edits.push({ from: pos + 1 + shift + change.from, to: pos + 1 + shift + change.to, content: theirs.content.cut(change.from, change.end) });
        }
      }
      var attrs = function (node) { return JSON.stringify(node.attrs); };
      if (attrs(was) !== attrs(theirs) && attrs(was) === attrs(now)) edits.push({ at: pos, attrs: theirs.attrs });
    };
    var mergeChildren = function (was, theirs, now, start) {
      var a = children(was), b = children(theirs), c = children(now);
      var places = [start];
      c.forEach(function (node) { places.push(places[places.length - 1] + node.nodeSize); });
      var toB = align(a, b), toC = align(a, c);
      var inB = pair(toB, a, b), inC = pair(toC, a, c);
      var known = {}, own = {};
      a.forEach(function (node) { own[keyOf(node)] = true; });
      c.forEach(function (node) { if (node.textContent && !own[keyOf(node)]) known[keyOf(node)] = true; });
      // Blocks b has of its own, unless they were typed here as well.
      var add = function (place, nodes) {
        var added = nodes.filter(function (node) { return !known[keyOf(node)]; });
        if (added.length) edits.push({ from: place, to: place, content: added });
      };
      for (var i = 0, j = 0; i <= a.length; i += 1, j += 1) {
        var first = i;
        while (i < a.length && toB[i] < 0) i += 1;
        var end = i < a.length ? toB[i] : b.length;
        if (i === first && end === j) continue;
        var here = first < i ? inC[first] : -1;
        if (i - first === 1 && here >= 0 && toC[first] >= 0 && a[first].isTextblock && !a[first].content.size && end > j) {
          // An empty line got the text: the caret goes to its end, as in a loaded note.
          var caret = view.state.selection.head;
          if (caret >= places[here] && caret <= places[here + 1]) filled = places[here + 1];
          edits.push({ from: places[here], to: places[here + 1], content: b.slice(j, end) });
          j = end;
          continue;
        }
        // Added blocks go below what was typed in the same place.
        var next = first;
        while (next < a.length && inC[next] < 0) next += 1;
        var place = places[next < a.length ? inC[next] : c.length];
        for (var k = first; k < i; k += 1) {
          var at = inC[k], to = inB[k];
          if (to >= 0) {
            add(place, b.slice(j, to));
            j = to + 1;
            if (at >= 0) mergeNode(a[k], b[to], c[at], places[at]);
            else add(place, [b[to]]);
          } else if (at >= 0 && toC[k] >= 0) edits.push({ from: places[at], to: places[at + 1] });
          if (at >= 0) place = places[at + 1];
        }
        add(place, b.slice(j, end));
        j = end;
      }
    };
    mergeChildren(parse(${JSON.stringify(base)}), parse(${JSON.stringify(next)}), view.state.doc, 0);
    // Additions first: a list or the note is never left without a block.
    edits.filter(function (edit) { return edit.content; }).concat(edits.filter(function (edit) { return !edit.content; })).forEach(function (edit) {
      var map = tr.mapping;
      if (edit.attrs) tr.setNodeMarkup(map.map(edit.at), undefined, edit.attrs);
      else if (edit.content) tr.replaceWith(map.map(edit.from), Math.max(map.map(edit.from), map.map(edit.to, -1)), edit.content);
      else tr.delete(map.map(edit.from), map.map(edit.to, -1));
    });
    if (tr.docChanged) {
      tr.doc.check();
      var selection = view.state.selection;
      var Text = editor.state.selection.constructor;
      if (filled !== null) {
        var spot = tr.mapping.map(filled, -1);
        var inside = tr.doc.resolve(Math.max(0, Math.min(spot, tr.doc.content.size)));
        while (inside.pos > 0 && !inside.parent.isTextblock) inside = tr.doc.resolve(inside.pos - 1);
        if (inside.parent.isTextblock && Text.create && selection.$head.parent.isTextblock) tr.setSelection(Text.create(tr.doc, inside.pos));
      } else if (selection.$head.parent.isTextblock && selection.$anchor.parent.isTextblock && Text.create) {
        // Words added right at the caret come after it: typing goes on where it was.
        var ends = [tr.mapping.map(selection.anchor, -1), tr.mapping.map(selection.head, -1)];
        if (tr.doc.resolve(ends[0]).parent.isTextblock && tr.doc.resolve(ends[1]).parent.isTextblock) tr.setSelection(Text.create(tr.doc, ends[0], ends[1]));
      }
      view.dispatch(tr.setMeta('addToHistory', false));
    }
    view.vaultoAdopted = ${id};
    answer({ id: ${id}, html: editor.getHTML() });
  } catch (error) {
    view.vaultoAdopted = ${id};
    answer({ id: ${id}, error: String(error && error.message || error) });
  }
})();
true;
`;
