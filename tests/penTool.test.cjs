const test = require('node:test');
const assert = require('node:assert/strict');
const { penErases, touchAction } = require('../.test-build/penTool/penTool');

// InkInputView's ERASER_PRESSURE.
const ERASER = -2;
const modes = ['ink', 'erase', 'text', 'select', 'listen'];
const touch = (over) => ({ mode: 'ink', stylusOnly: false, isStylus: false, erasing: false, nativeInk: false, ...over });

test('a pen marked by the native view erases; real pressure and fingers never do', () => {
    assert.equal(penErases(true, ERASER, ERASER), true);
    assert.equal(penErases(true, -1.5, ERASER), true);
    for (const pressure of [0, 0.3, 1, 2.5]) {
        assert.equal(penErases(true, pressure, ERASER), false, `pressure ${pressure}`);
    }
    assert.equal(penErases(true, undefined, ERASER), false);
    assert.equal(penErases(true, null, ERASER), false);
    assert.equal(penErases(false, ERASER, ERASER), false);
});

test('the side button or eraser end erases with every tool picked', () => {
    for (const mode of modes) {
        for (const nativeInk of [false, true]) {
            for (const stylusOnly of [false, true]) {
                assert.equal(touchAction(touch({ mode, isStylus: true, erasing: true, nativeInk, stylusOnly })), 'erase', `${mode} native=${nativeInk} stylusOnly=${stylusOnly}`);
            }
        }
    }
});

test('without the button the next stroke uses the picked tool again', () => {
    const picked = { ink: 'draw', erase: 'erase', text: 'text', select: 'select', listen: 'listen' };
    for (const mode of modes) {
        assert.equal(touchAction(touch({ mode, isStylus: true, erasing: true })), 'erase');
        assert.equal(touchAction(touch({ mode, isStylus: true })), picked[mode], mode);
    }
});

test('fingers: pen-only mode scrolls except for labels and listening; native ink hands ink fingers over', () => {
    assert.equal(touchAction(touch({ mode: 'ink', stylusOnly: true })), 'scroll');
    assert.equal(touchAction(touch({ mode: 'erase', stylusOnly: true })), 'scroll');
    assert.equal(touchAction(touch({ mode: 'select', stylusOnly: true })), 'scroll');
    assert.equal(touchAction(touch({ mode: 'text', stylusOnly: true })), 'text');
    assert.equal(touchAction(touch({ mode: 'listen', stylusOnly: true })), 'listen');
    assert.equal(touchAction(touch({ mode: 'ink', nativeInk: true })), 'none');
    assert.equal(touchAction(touch({ mode: 'erase', nativeInk: true })), 'erase');
    assert.equal(touchAction(touch({ mode: 'ink' })), 'draw');
});
