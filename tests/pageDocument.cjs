// The document of the editor page for host tests: the page's own schema and ProseMirror's own
// steps, without a browser. HTML goes in and out for the tags a note has; the scripts the app
// injects run against it as they do in the page (`.ProseMirror`.editor).
const { getSchema } = require('@tiptap/core');
const { default: StarterKit } = require('@tiptap/starter-kit');
const { TaskList, TaskItem } = require('@tiptap/extension-list');
const { default: Highlight } = require('@tiptap/extension-highlight');
const { default: Image } = require('@tiptap/extension-image');
const { EditorState, TextSelection } = require('@tiptap/pm/state');

const schema = getSchema([StarterKit, TaskList, TaskItem.configure({ nested: true }), Highlight.configure({ multicolor: true }), Image]);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: '\u00a0', '#39': "'" };
const decode = (text) => text.replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, name) => ENTITIES[name]);
const encode = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\u00a0/g, '&nbsp;');
const MARKS = { strong: 'bold', b: 'bold', em: 'italic', i: 'italic', u: 'underline', s: 'strike', code: 'code', mark: 'highlight' };
const attribute = (tag, name) => { const found = new RegExp(`\\b${name}="([^"]*)"`).exec(tag); return found ? decode(found[1]) : null; };

/** What a load drops (setContent, the first text): spaces at the ends of a line, and all but one of several. */
const loadedHtml = (html) => {
    let isOpen = true;
    return html
        .replace(/<[^>]+>|[^<]+/g, (token) => {
            if (token[0] === '<') {
                if (/^<\/?(p|h\d|li|ul|ol|blockquote|div|br)\b/i.test(token)) isOpen = true;
                return token;
            }
            const text = token.replace(/[ \t\r\n\f]+/g, ' ').replace(/^ /, isOpen ? '' : ' ');
            if (text) isOpen = text.endsWith(' ');
            return text;
        })
        .replace(/ ((?:<\/(?:strong|b|em|i|u|s|code|mark|span)>)*<\/(?:p|h\d)>)/g, '$1');
};

/** As ProseMirror's parser: without `preserveWhitespace` the spaces go as in a load. */
const parse = (html, { preserveWhitespace = true } = {}) => {
    if (!preserveWhitespace) return parse(loadedHtml(html));
    const root = { type: 'doc', content: [] };
    const stack = [{ node: root, tag: '' }];
    let marks = [];
    let skip = 0;
    const top = () => stack[stack.length - 1].node;
    const inline = (node) => {
        const holder = top();
        if (['paragraph', 'heading'].includes(holder.type)) { holder.content.push(node); return; }
        const last = holder.content[holder.content.length - 1];
        if (last?.loose) last.content.push(node);
        else holder.content.push({ type: 'paragraph', content: [node], loose: true });
    };
    for (const [token] of html.matchAll(/<[^>]+>|[^<]+/g)) {
        const [, close, name] = /^<(\/?)([a-z0-9]+)/i.exec(token) ?? [];
        if (!name) {
            if (skip || (!token.trim() && !['paragraph', 'heading'].includes(top().type))) continue;
            inline({ type: 'text', text: decode(token.replace(/[\r\n]+/g, ' ')), ...(marks.length ? { marks: marks.map(({ mark }) => mark) } : {}) });
        } else if (name === 'label') skip += close ? -1 : 1;
        else if (['div', 'span', 'input'].includes(name)) continue;
        else if (MARKS[name]) {
            if (close) marks = marks.slice(0, -1);
            else marks = [...marks, { mark: { type: MARKS[name], ...(name === 'mark' ? { attrs: { color: attribute(token, 'data-color') } } : {}) } }];
        } else if (name === 'br') inline({ type: 'hardBreak' });
        else if (name === 'hr') top().content.push({ type: 'horizontalRule' });
        else if (name === 'img') top().content.push({ type: 'image', attrs: { src: attribute(token, 'src'), alt: attribute(token, 'alt') } });
        else if (close) { while (stack.length > 1 && stack.pop().tag !== name); } else {
            const isTask = attribute(token, 'data-type');
            const node = name === 'p' ? { type: 'paragraph' }
                : /^h\d/.test(name) ? { type: 'heading', attrs: { level: Number(name[1]) } }
                    : name === 'ul' ? { type: isTask === 'taskList' ? 'taskList' : 'bulletList' }
                        : name === 'ol' ? { type: 'orderedList' }
                            : name === 'li' ? (top().type === 'taskList' ? { type: 'taskItem', attrs: { checked: attribute(token, 'data-checked') === 'true' } } : { type: 'listItem' })
                                : name === 'blockquote' ? { type: 'blockquote' } : null;
            if (!node) throw new Error(`pageDocument.cjs does not know ${token}`);
            node.content = [];
            top().content.push(node);
            stack.push({ node, tag: name });
        }
    }
    if (!root.content.length) root.content.push({ type: 'paragraph' });
    return schema.nodeFromJSON(root);
};

const htmlOf = (node) => {
    const inner = () => { let html = ''; node.forEach((child) => { html += htmlOf(child); }); return html; };
    if (node.isText) {
        return node.marks.reduceRight((html, { type, attrs }) => {
            const tag = Object.keys(MARKS).find((name) => MARKS[name] === type.name);
            return `<${tag}${tag === 'mark' && attrs.color ? ` data-color="${attrs.color}" style="background-color: ${attrs.color}; color: inherit"` : ''}>${html}</${tag}>`;
        }, encode(node.text));
    }
    switch (node.type.name) {
        case 'doc': return inner();
        case 'paragraph': return `<p>${inner()}</p>`;
        case 'heading': return `<h${node.attrs.level}>${inner()}</h${node.attrs.level}>`;
        case 'bulletList': return `<ul>${inner()}</ul>`;
        case 'orderedList': return `<ol>${inner()}</ol>`;
        case 'taskList': return `<ul data-type="taskList">${inner()}</ul>`;
        case 'listItem': return `<li>${inner()}</li>`;
        case 'taskItem': return `<li data-checked="${node.attrs.checked}" data-type="taskItem"><label><input type="checkbox"${node.attrs.checked ? ' checked="checked"' : ''}><span></span></label><div>${inner()}</div></li>`;
        case 'blockquote': return `<blockquote>${inner()}</blockquote>`;
        case 'hardBreak': return '<br>';
        case 'horizontalRule': return '<hr>';
        case 'image': return `<img src="${encode(node.attrs.src)}"${node.attrs.alt ? ` alt="${encode(node.attrs.alt)}"` : ''}>`;
        default: throw new Error(`pageDocument.cjs cannot write ${node.type.name}`);
    }
};

schema.cached.domParser = { parse: (holder, { preserveWhitespace = false } = {}) => parse(holder.innerHTML, { preserveWhitespace }) };

/**
 * Runs an injected script on `html` with the caret at the end of top-level block `caret`.
 * `memory`: what the scripts keep on the page's view between runs.
 */
const runInPage = (js, { html, caret, memory, post }) => {
    const doc = parse(html);
    let end = 0;
    for (let i = 0; i <= Math.min(caret, doc.childCount - 1); i += 1) end += doc.child(i).nodeSize;
    let at = end;
    while (at > 0 && !doc.resolve(at).parent.isTextblock) at -= 1;
    memory.state = EditorState.create({ doc, selection: at > 0 || doc.resolve(0).parent.isTextblock ? TextSelection.create(doc, at) : undefined });
    memory.dispatch = (tr) => { memory.state = memory.state.apply(tr); };
    const editor = { view: memory, get state() { return memory.state; }, schema, getHTML: () => htmlOf(memory.state.doc) };
    const changed = () => !memory.state.doc.eq(doc);
    const window = { ReactNativeWebView: { postMessage: (message) => post(JSON.parse(message)) } };
    const document = { querySelector: (selector) => (selector === '.ProseMirror' ? { editor } : null), createElement: () => ({ innerHTML: '' }) };
    new Function('window', 'document', js)(window, document);
    return { html: changed() ? htmlOf(memory.state.doc) : html, caret: memory.state.selection.$head.index(0), changed: changed() };
};

module.exports = { parse, htmlOf, loadedHtml, runInPage };
