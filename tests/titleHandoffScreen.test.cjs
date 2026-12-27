// Enter in the title of a note on a phone too busy to move focus at once: what is typed next
// belongs to the text. Production screen (tests/noteScreenApp.cjs). Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openApp, settle } = require('./noteScreenApp.cjs');

const openTitle = async (t) => {
    const app = await openApp(t);
    const { id } = await app.notes().createNote({ title: 'Shop', content: '<p>later</p>' });
    await app.run(300);
    const screen = await app.open({ noteId: id });
    await screen.ready();
    await app.run(800);
    const moved = [];
    const isTitle = (item) => item.props?.onSubmit && item.props.onChange && 'title' in item.props;
    const walk = (element) => {
        if (!element || typeof element !== 'object') return null;
        if (Array.isArray(element)) { for (const child of element) { const found = walk(child); if (found) return found; } return null; }
        return isTitle(element) ? element : walk(element.children);
    };
    const title = () => walk(screen.instance.output).props;
    const type = async (text) => {
        // Each render makes the handle anew.
        screen.props.ref.current.insertTextAtCaret = (keys) => { moved.push(keys); };
        title().onChange(text);
        await settle();
    };
    return { app, moved, title, type };
};

test('focus leaves the title only 5 s after Enter: the words typed meanwhile go to the text', async (t) => {
    const { app, moved, title, type } = await openTitle(t);
    title().onFocus();
    title().onSubmit();
    await app.run(4900);
    await type('Shopb');
    await type('Shopbo');
    title().onBlur();
    await app.run(1500);
    // The last key of the title's own keyboard connection.
    await type('Shopbod');
    await app.run(2500);
    assert.equal(moved.join(''), 'bod');
    assert.equal(title().title, 'Shop');
});

test('once focus moved, the title is a title again', async (t) => {
    const { app, moved, title, type } = await openTitle(t);
    title().onFocus();
    title().onSubmit();
    title().onBlur();
    await app.run(2500);
    title().onFocus();
    await type('Shops');
    assert.deepEqual(moved, []);
    assert.equal(title().title, 'Shops');
});

test('a render that is late does not put an older title back: its end is not copied into the text', async (t) => {
    const { app, moved, title, type } = await openTitle(t);
    title().onFocus();
    app.reactLag.effects = 300;
    // The effects of the render with "Sh" run after "Shop" was typed.
    await type('Sh');
    await app.run(250);
    await type('Shop');
    title().onSubmit();
    title().onBlur();
    await type('Shopb');
    await app.run(3000);
    assert.equal(moved.join(''), 'b');
    assert.equal(title().title, 'Shop');
});
