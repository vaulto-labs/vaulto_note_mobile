/**
 * Round-trip guards for the note formatting pipeline.
 * Build first:
 *   npx tsc src/utils/markdownUtils.tsx src/utils/tiptapMarkdownAdapter.ts \
 *     --target ES2020 --module commonjs --jsx react --outDir .test-build/md \
 *     --skipLibCheck --esModuleInterop --moduleResolution node
 */
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'react-native') {
        return {
            Text: () => null,
            StyleSheet: { flatten: (style) => style, create: (styles) => styles },
        };
    }
    if (request === 'react') {
        return { createElement: (...args) => ({ args }) };
    }
    return originalLoad.apply(this, arguments);
};

const { parseMarkdownToData, stripMarkdownSyntax } = require('../.test-build/md/utils/markdownUtils');
const { markdownToTiptapHtml } = require('../.test-build/md/utils/tiptapMarkdownAdapter');

let failures = 0;
const check = (name, actual, expected) => {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (!ok) {
        failures += 1;
        console.error(`FAIL ${name}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
    } else {
        console.log(`ok   ${name}`);
    }
};

// --- emphasis must not eat ordinary underscores / asterisks ------------------
const plain = (text) => parseMarkdownToData(text).content;
const types = (text) => parseMarkdownToData(text).formats.map((f) => f.type);

check('snake_case survives', plain('use user_id and order_id'), 'use user_id and order_id');
check('snake_case has no italics', types('use user_id and order_id'), []);
check('file name survives', plain('open my_file_name.txt'), 'open my_file_name.txt');
check('url survives', plain('https://x.com/a_b_c_d'), 'https://x.com/a_b_c_d');
check('multiplication survives', plain('2 * 3 * 4 = 24'), '2 * 3 * 4 = 24');
check('real underscore italic still parses', plain('a _word_ here'), 'a word here');
check('real underscore italic marks', types('a _word_ here'), ['italic']);
check('real star italic still parses', plain('a *word* here'), 'a word here');
check('italic after a snake_case word', plain('user_id and _real_ italic'), 'user_id and real italic');
check('italic after snake_case marks', types('user_id and _real_ italic'), ['italic']);
check('bold untouched', types('**bold**'), ['bold']);
check('highlight untouched', types('==note=='), ['highlight']);
check('strip keeps identifiers', stripMarkdownSyntax('- fix user_id in my_file.py'), 'fix user_id in my_file.py');

check('bare ** is kept as typed', plain('**'), '**');
check('bare ** produces no format', types('**'), []);
check('bare == is kept as typed', plain('=='), '==');
check('spaced stars are kept', plain('a ** b'), 'a ** b');
check('cyrillic underscores survive', plain('файл_с_именем.txt'), 'файл_с_именем.txt');
check('quoted italic still parses', types('«_курсив_»'), ['italic']);

// --- checklist parsing ------------------------------------------------------
check(
    'empty brackets checklist does not crash',
    markdownToTiptapHtml('- [] buy milk'),
    '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>buy milk</p></li></ul>'
);
check(
    'checked checklist',
    markdownToTiptapHtml('- [x] done'),
    '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>done</p></li></ul>'
);
check(
    'empty checklist item stays a checklist',
    markdownToTiptapHtml('- [ ]'),
    '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p><br></p></li></ul>'
);
check(
    'identifier inside a bullet is preserved',
    markdownToTiptapHtml('- rename user_id to account_id'),
    '<ul><li><p>rename user_id to account_id</p></li></ul>'
);

// --- nested lists -----------------------------------------------------------
const { tiptapDocumentToMarkdown, markdownToTiptapDocument } = require('../.test-build/md/utils/tiptapMarkdownAdapter');
const roundTrip = (markdown) => tiptapDocumentToMarkdown(markdownToTiptapDocument(markdown));

check(
    'nested bullets keep their nesting',
    markdownToTiptapHtml('- Top\n  - Child\n- Second'),
    '<ul><li><p>Top</p><ul><li><p>Child</p></li></ul></li><li><p>Second</p></li></ul>'
);
check(
    'nested bullet round-trips back to markdown',
    roundTrip('- Top\n  - Child\n- Second'),
    '- Top\n  - Child\n- Second'
);
check(
    'ordered list nested under a bullet',
    roundTrip('- Top\n  1. First\n  2. Second'),
    '- Top\n  1. First\n  2. Second'
);
check(
    'nested checklist round-trips',
    roundTrip('- [ ] Task\n  - [x] Subtask'),
    '- [ ] Task\n  - [x] Subtask'
);
check(
    'three levels deep',
    roundTrip('- A\n  - B\n    - C'),
    '- A\n  - B\n    - C'
);
check(
    'flat list is unchanged',
    roundTrip('- One\n- Two\n- Three'),
    '- One\n- Two\n- Three'
);
check(
    'ordered list keeps its start number',
    roundTrip('3. Three\n4. Four'),
    '3. Three\n4. Four'
);
check(
    'a bullet list following a checklist stays separate',
    markdownToTiptapHtml('- [ ] Task\n- Bullet'),
    '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Task</p></li></ul><ul><li><p>Bullet</p></li></ul>'
);
check(
    'paragraph after a list is not swallowed',
    roundTrip('- One\nPlain line'),
    '- One\nPlain line'
);

// --- HTML -> markdown handed to the AI --------------------------------------
const {
    richContentToAgentMarkdown,
    richContentToMarkdown,
    richContentToPreviewText,
    normalizeModelMarkdownForEditor,
    isEditorEchoOf,
    isEditorRenderingOf,
    titleMatchesContextScript,
    deriveAutoTitleFromPlainText,
} = require('../.test-build/md/utils/richContent');

check(
    'nested bullets keep indentation for the AI',
    richContentToAgentMarkdown('<ul><li><p>Top</p><ul><li><p>Child</p></li><li><p>Child2</p></li></ul></li><li><p>Second</p></li></ul>'),
    '- Top\n  - Child\n  - Child2\n- Second'
);
check(
    'three list levels keep indentation',
    richContentToAgentMarkdown('<ul><li><p>A</p><ul><li><p>B</p><ul><li><p>C</p></li></ul></li></ul></li></ul>'),
    '- A\n  - B\n    - C'
);
check(
    'nested checklist keeps its state',
    richContentToAgentMarkdown('<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Parent</p><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Kid</p></li></ul></li></ul>'),
    '- [ ] Parent\n  - [x] Kid'
);
check(
    'flat list has no blank lines between items',
    richContentToAgentMarkdown('<ul><li><p>One</p></li><li><p>Two</p></li></ul>'),
    '- One\n- Two'
);
check(
    'wrapped item line is indented under its bullet',
    richContentToAgentMarkdown('<ul><li><p>Line one<br>Line two</p></li></ul>'),
    '- Line one\n  Line two'
);
check(
    'empty item is dropped',
    richContentToAgentMarkdown('<ul><li><p></p></li><li><p>Real</p></li></ul>'),
    '- Real'
);
check(
    'paragraphs around a list are kept',
    richContentToAgentMarkdown('<p>Intro</p><ul><li><p>One</p></li></ul><p>Outro</p>'),
    'Intro\n\n- One\nOutro'
);

// --- raw view / copy: editor HTML back to Markdown --------------------------
const EDITOR_NOTE_HTML = '<p>user_id and my_file.txt</p>'
    + '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked><span></span></label><div><p>Milk</p></div></li>'
    + '<li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>Bread</p></div></li></ul>'
    + '<p><strong>Bold</strong> and <em>italic</em></p><ul><li><p>One</p></li><li><p>Two</p></li></ul>';
check(
    'rich html becomes markdown, not tags',
    richContentToMarkdown(EDITOR_NOTE_HTML),
    'user_id and my_file.txt\n- [x] Milk\n- [ ] Bread\n**Bold** and _italic_\n- One\n- Two'
);
check(
    'markdown from rich html round-trips to the same html',
    markdownToTiptapHtml(richContentToMarkdown(EDITOR_NOTE_HTML)),
    '<p>user_id and my_file.txt</p><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Milk</p></li><li data-type="taskItem" data-checked="false"><p>Bread</p></li></ul><p><strong>Bold</strong> and <em>italic</em></p><ul><li><p>One</p></li><li><p>Two</p></li></ul>'
);
check(
    'heading and one empty paragraph',
    richContentToMarkdown('<h2>Title</h2><p><br></p><p>Body</p>'),
    '## Title\n\nBody'
);
check(
    'underline and highlight keep adapter syntax',
    richContentToMarkdown('<p><u>u</u> <mark>m</mark></p>'),
    '<u>u</u> ==m=='
);
check('plain markdown passes through', richContentToMarkdown('- [ ] task'), '- [ ] task');

// --- AI output: CommonMark blank lines are not empty paragraphs --------------
check(
    'blank lines around headings and lists are dropped',
    normalizeModelMarkdownForEditor('## Title\n\n\n**List:**\n\n- a\n- b\n\nOne.\n\nTwo.\n'),
    '## Title\n**List:**\n- a\n- b\nOne.\nTwo.'
);
check(
    'a single blank line between paragraphs is only a separator',
    markdownToTiptapHtml(normalizeModelMarkdownForEditor('First paragraph.\n\nSecond paragraph.\n\nThird.')),
    '<p>First paragraph.</p><p>Second paragraph.</p><p>Third.</p>'
);
check(
    'two blank lines keep one deliberate empty line',
    normalizeModelMarkdownForEditor('One.\n\n\nTwo.\n\n\n\nThree.'),
    'One.\n\nTwo.\n\nThree.'
);
check(
    'empty lines typed in the editor are not touched by the editor conversion',
    markdownToTiptapHtml('One.\n\nTwo.'),
    '<p>One.</p><p><br></p><p>Two.</p>'
);
check(
    'code fences keep their blank lines',
    normalizeModelMarkdownForEditor('```\na\n\nb\n```'),
    '```\na\n\nb\n```'
);
check('html results are left alone', normalizeModelMarkdownForEditor('<p>x</p>'), '<p>x</p>');

// --- undo history: the editor's HTML echo of loaded Markdown is not a step ---
check(
    'editor html of loaded markdown is an echo',
    isEditorEchoOf(
        '## Plan\nIntro.\n\n- [ ] Milk\n- [x] Bread',
        '<h2>Plan</h2><p>Intro.</p><p></p><ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>Milk</p></div></li><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked="checked"><span></span></label><div><p>Bread</p></div></li></ul>'
    ),
    true
);
check(
    'a ticked box is a real change, not an echo',
    isEditorEchoOf(
        '- [ ] Milk',
        '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked="checked"><span></span></label><div><p>Milk</p></div></li></ul>'
    ),
    false
);
check('typed text is a real change', isEditorEchoOf('Hello', '<p>Hello!</p>'), false);
check('html to html is never treated as an echo', isEditorEchoOf('<p><mark data-color="red">a</mark></p>', '<p><mark data-color="blue">a</mark></p>'), false);
const LOADED_FROM_MARKDOWN = markdownToTiptapHtml('## Plan\nIntro.\n\n- [ ] Milk');
check(
    "tiptap's rewrite of loaded markdown counts as its rendering",
    isEditorRenderingOf(
        LOADED_FROM_MARKDOWN,
        '<h2>Plan</h2><p>Intro.</p><p></p><ul data-type="taskList"><li data-checked="false" data-type="taskItem"><label><input type="checkbox"><span></span></label><div><p>Milk</p></div></li></ul>'
    ),
    true
);
check(
    'the previous text still on screen is not the rendering',
    isEditorRenderingOf(LOADED_FROM_MARKDOWN, '<p>Old note</p>'),
    false
);
check(
    'a box ticked after loading is not the rendering',
    isEditorRenderingOf(
        LOADED_FROM_MARKDOWN,
        '<h2>Plan</h2><p>Intro.</p><p></p><ul data-type="taskList"><li data-checked="true" data-type="taskItem"><label><input type="checkbox" checked="checked"><span></span></label><div><p>Milk</p></div></li></ul>'
    ),
    false
);

// --- note card preview ------------------------------------------------------
check(
    'card preview keeps lines and checklist state',
    richContentToPreviewText(EDITOR_NOTE_HTML),
    'user_id and my_file.txt\n☑ Milk\n☐ Bread\nBold and italic\n• One\n• Two'
);
check(
    'card preview is capped',
    richContentToPreviewText('a\nb\nc\nd', 2),
    'a\nb'
);

// --- numbered lists ---------------------------------------------------------
const NUMBERED_HTML = '<ol><li><p>one</p></li><li><p>two</p></li></ol><p>after</p>';
check('card preview keeps the numbers', richContentToPreviewText(NUMBERED_HTML), '1. one\n2. two\nafter');
check('markdown keeps the numbers', richContentToMarkdown(NUMBERED_HTML), '1. one\n2. two\nafter');
check('the AI is sent the numbers', richContentToAgentMarkdown(NUMBERED_HTML), '1. one\n2. two\nafter');
check(
    'numbering goes on around a nested list and starts where the list says',
    richContentToMarkdown('<ol start="3"><li><p>a</p><ul><li><p>x</p></li></ul></li><li><p>b</p><ol><li><p>y</p></li></ol></li><li><p>c</p></li></ol>'),
    '3. a\n  - x\n4. b\n  1. y\n5. c'
);
check(
    'bulleted, numbered and task lists side by side',
    richContentToMarkdown('<ul><li><p>m</p></li></ul><ol><li><p>n</p></li></ol><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>t</p></li></ul>'),
    '- m\n1. n\n- [x] t'
);
for (const text of ['1. one\n2. two\nafter', '1. Top\n  - In\n2. Next', '1. Top\n  1. In\n2. Next']) {
    const html = markdownToTiptapHtml(text);
    check(`numbered list survives markdown and back: ${JSON.stringify(text)}`, markdownToTiptapHtml(richContentToMarkdown(html)), html);
}

// --- links ------------------------------------------------------------------
check(
    'markdown link becomes an editor link',
    markdownToTiptapHtml('see [docs](https://x.com/a_b) now'),
    '<p>see <a href="https://x.com/a_b">docs</a> now</p>'
);
check(
    'formatted link label',
    markdownToTiptapHtml('[**bold**](https://x.com)'),
    '<p><a href="https://x.com"><strong>bold</strong></a></p>'
);
check(
    'link survives html -> markdown -> html',
    markdownToTiptapHtml(richContentToMarkdown('<p>a <a href="https://x.com/p?q=1">link</a></p>')),
    '<p>a <a href="https://x.com/p?q=1">link</a></p>'
);
check('image syntax is not a link', types('![alt](https://x.com/i.png)'), []);
check('non-web target stays literal', plain('[x](javascript:alert(1))'), '[x](javascript:alert(1))');
check('link label in plain text', stripMarkdownSyntax('go [here](https://x.com)'), 'go here');

// --- agent title language guard ----------------------------------------------
check('russian title on english note is rejected', titleMatchesContextScript('Список дел', 'Buy milk and call the dentist'), false);
check('english title on english note is kept', titleMatchesContextScript('Weekly Checklist', 'Buy milk'), true);
check('russian title on russian note is kept', titleMatchesContextScript('Покупки', 'Купить молоко'), true);
check('mixed note allows either script', titleMatchesContextScript('Milk list', 'Купить milk'), true);
check('digits-only title is kept', titleMatchesContextScript('2026', 'anything'), true);

// --- auto title for untitled notes --------------------------------------------
check('short heading used whole', deriveAutoTitleFromPlainText('Weekend plan\n- milk'), 'Weekend plan');
check('short first sentence used whole', deriveAutoTitleFromPlainText('Call the dentist tomorrow. Then gym.'), 'Call the dentist tomorrow');
check('six-word sentence used whole', deriveAutoTitleFromPlainText('Ship v2 is planned for Thursday. Dima owns QA.'), 'Ship v2 is planned for Thursday');
check('long sentence cut with ellipsis', deriveAutoTitleFromPlainText('Marketing needs an additional week before the release'), 'Marketing needs an additional…');
check('bullet marker skipped', deriveAutoTitleFromPlainText('• Buy milk'), 'Buy milk');
check('russian', deriveAutoTitleFromPlainText('Купить хлеб, молоко и кофе'), 'Купить хлеб, молоко и кофе');
check('cjk long line truncated', deriveAutoTitleFromPlainText('明天上午十点和团队开会讨论第二版的发布计划以及测试安排还有市场推广的时间表需要确认'), '明天上午十点和团队开会讨论第二版的发布计划以及测…');
check('empty', deriveAutoTitleFromPlainText(''), '');
check('hashtags left out of the title', deriveAutoTitleFromPlainText('Подготовить отчёт к пятнице #работа'), 'Подготовить отчёт к пятнице');

// --- AI output and voice inserts -------------------------------------------
const { stripTrailingLineSpaces, appendPlainTextSnippetToRichContent } = require('../.test-build/md/utils/richContent');
check('model hard-break spaces are dropped', normalizeModelMarkdownForEditor('First line  \n- [ ] item  \nEnd'), 'First line\n- [ ] item\nEnd');
check('code keeps its spaces', normalizeModelMarkdownForEditor('```\na  \n```'), '```\na  \n```');
check('trailing line spaces stripped', stripTrailingLineSpaces('- [ ] a  \n- [ ] b \t'), '- [ ] a\n- [ ] b');
check('html left alone by trailing-space strip', stripTrailingLineSpaces('<p>a  </p>'), '<p>a  </p>');
check('voice text after an empty first line has no blank line', appendPlainTextSnippetToRichContent('<p></p>', 'Hello'), '<p>Hello</p>');
check('voice text after trailing empty paragraphs', appendPlainTextSnippetToRichContent('<p>Title</p><p><br></p><p></p>', 'Hello'), '<p>Title</p><p>Hello</p>');
check('plain base starting with a newline', appendPlainTextSnippetToRichContent('\n', 'Hello'), 'Hello');
check('text before the insert is kept', appendPlainTextSnippetToRichContent('<p>One</p>', 'Two'), '<p>One</p><p>Two</p>');

if (failures > 0) {
    console.error(`\n${failures} test(s) failed`);
    process.exit(1);
}
console.log('\nAll formatting tests passed');
