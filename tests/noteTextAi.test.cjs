// Improve and Find tasks on the note screen: protected notes, no model yet, no
// connection, a used-up allowance, × on the pill. Production screen
// (tests/noteScreenApp.cjs), the AI played. Host tests, NOT Android/UI tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openApp, settle, stub } = require('./noteScreenApp.cjs');
const { USER } = require('./localWritesApp.cjs');

const OPTION = { id: 'professional', label: 'Make Professional', icon: 'edit', prompt: 'Rewrite' };

const openNote = async (t, { html = '<p>Call mom tomorrow at 10:00</p>', isProtected = false, provider = 'vaulto_ai', model = false, limit = false, ai = {} } = {}) => {
  const asked = [];
  const modules = {
    // Signed in: cloud AI answers when nothing is in its way.
    'hooks/useAuth.ts': { useAuth: () => ({ userId: USER, isAuthenticated: true, isGuest: false, isLoading: false, user: null }) },
    'services/AIService.ts': stub({
      loadImprovementOptions: async () => [OPTION], DEFAULT_IMPROVEMENT_OPTIONS: [OPTION], optionExpectsJson: () => false, ensureTemplateHasPlaceholder: (template) => template,
      improveText: async (text, option, options) => { asked.push({ text, ...options }); return ai.improve ? ai.improve(options) : 'Better'; },
      extractTasks: async (text, _now, options) => { asked.push({ text, ...options }); return ai.tasks ? ai.tasks(options) : []; },
    }),
    'services/LocalLLMService.ts': stub({
      isLocalLLMRuntimeAvailable: () => true, isLocalLLMModelSupportedByDevice: async () => true,
      getSelectedLocalLLMModel: async () => ({ key: 'qwen3.5-4b' }),
      getLocalLLMModelStatus: async () => ({ isDownloaded: model, selectedModel: { key: 'qwen3.5-4b', sizeBytes: 1, label: '', sizeLabel: '' } }),
    }),
    'services/effectiveProvider.ts': stub({ getEffectiveAIProvider: async () => provider, isLocalLLMReady: async () => model }),
    'utils/aiLimitState.ts': stub({ isAiLimitKnown: () => limit, isUsageLimitError: () => false, LLM_LIMIT_REASON: 'llm' }),
  };
  const app = await openApp(t, { modules });
  const { id } = await app.notes().createNote({ title: 'Note', content: html, is_protected: isProtected });
  await app.run(300);
  const screen = await app.open({ noteId: id });
  await screen.ready();
  await app.run(800);
  return {
    app, asked,
    sheet: () => screen.find('TasksSheet').props,
    pill: () => screen.find('AIProcessingIndicator').props,
    findTasks: async () => { screen.find('FirstTextActions').props.onFindTasks(); await app.run(600); },
    alerts: () => app.shown.alerts,
    screen,
  };
};
const titles = (note) => note.sheet().tasks.map((task) => task.title);

test('no model yet: what the note says plainly is found without one', async (t) => {
  const note = await openNote(t, { provider: 'local' });
  await note.findTasks();
  assert.equal(note.sheet().visible, true);
  assert.deepEqual(titles(note), ['Call mom']);
  assert.equal(note.asked.length, 0);
  assert.equal(note.alerts().length, 0);
});

test('no model and nothing plain in the note: one sentence offers the download', async (t) => {
  const note = await openNote(t, { provider: 'local', html: '<p>The weather was nice and we walked a lot.</p>' });
  await note.findTasks();
  assert.equal(note.sheet().visible, false);
  assert.equal(note.alerts().length, 1);
  assert.equal(note.asked.length, 0);
});

test('a protected note with a model: on the phone only', async (t) => {
  const note = await openNote(t, { isProtected: true, model: true, ai: { tasks: () => [{ id: '1', title: 'Call mom', date: null, time: null }] } });
  await note.findTasks();
  assert.deepEqual(titles(note), ['Call mom']);
  assert.deepEqual(note.asked.map((item) => item.onDeviceOnly), [true]);
  assert.equal(note.alerts().length, 0);
});

test('a protected note without a model never asks the cloud', async (t) => {
  const note = await openNote(t, { isProtected: true, html: '<p>The weather was nice and we walked a lot.</p>' });
  await note.findTasks();
  assert.equal(note.asked.length, 0);
  assert.equal(note.alerts().length, 1);
});

test('no connection and no model: the plain tasks, not "check your connection"', async (t) => {
  const note = await openNote(t, { ai: { tasks: () => { throw new TypeError('Network request failed'); } } });
  await note.findTasks();
  assert.equal(note.asked.length, 1);
  assert.deepEqual(titles(note), ['Call mom']);
  assert.equal(note.sheet().error, null);
});

test('closing the sheet stops the search', async (t) => {
  let signal;
  const note = await openNote(t, { provider: 'local', model: true, ai: { tasks: (options) => { signal = options.signal; return new Promise(() => undefined); } } });
  await note.findTasks();
  assert.equal(note.sheet().loading, true);
  note.sheet().onClose();
  await settle();
  assert.equal(signal.aborted, true);
  assert.equal(note.sheet().visible, false);
});

test('the allowance is used up: the model on this phone answers', async (t) => {
  const note = await openNote(t, { limit: true, model: true, ai: { tasks: () => [{ id: '1', title: 'From the phone', date: null, time: null }] } });
  await note.findTasks();
  assert.deepEqual(titles(note), ['From the phone']);
});

test('the allowance is used up and there is no model: the plain tasks, no request', async (t) => {
  const note = await openNote(t, { limit: true });
  await note.findTasks();
  assert.deepEqual(titles(note), ['Call mom']);
  assert.equal(note.asked.length, 0);
});

const walk = (element, matches) => {
  if (!element || typeof element !== 'object') return null;
  if (Array.isArray(element)) { for (const child of element) { const found = walk(child, matches); if (found) return found; } return null; }
  return matches(element) ? element : walk(element.children, matches);
};
const improve = async (note) => {
  note.screen.find('FirstTextActions').props.onImprove();
  await note.app.run(300);
  const list = walk(note.screen.instance.output, (item) => item.props?.renderItem && item.props.data?.some?.((entry) => entry.id === OPTION.id));
  walk(list.props.renderItem({ item: OPTION, drag: () => undefined, isActive: false }), (item) => item.props?.onPress).props.onPress();
  await note.app.run(100);
};

test('Improve on a protected note: on the phone only, counted in the pill, stopped by ×, silently', async (t) => {
  let options;
  const note = await openNote(t, { isProtected: true, model: true, ai: { improve: (given) => {
    options = given;
    given.onProgress(2, 5);
    return new Promise((_resolve, reject) => given.signal.addEventListener('abort', () => reject(new Error('Local LLM stopped'))));
  } } });
  await improve(note);
  assert.equal(options.onDeviceOnly, true);
  const [task] = note.pill().tasks;
  assert.match(task.text, / 2\/5$/);
  note.pill().onCancelTask(task.id);
  await note.app.run(300);
  assert.equal(options.signal.aborted, true);
  assert.equal(note.pill().tasks.length, 0);
  assert.equal(note.alerts().length, 0);
  assert.ok(!note.screen.find('ErrorModal').props.visible);
});
