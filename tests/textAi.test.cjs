// Text AI in the cloud and on the phone: who answers, what never leaves the phone,
// and long notes on a small model. The real AIService with a played phone (textAiApp.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { textAiApp } = require('./textAiApp.cjs');

const option = (app, id) => app.ai.DEFAULT_IMPROVEMENT_OPTIONS.find((item) => item.id === id);
const custom = (prompt) => ({ id: 'custom_instruction', label: 'c', icon: 'edit', isCustom: true, prompt });
const cloudSays = (app, text) => { app.phone.fetch = async () => app.phone.answer(200, { text }); };
const cloudFails = (app, status, body = {}) => { app.phone.fetch = async () => app.phone.answer(status, body); };
const drawing = { request: 'Summarize', width: 100, height: 100, scope: 'page', image: null, strokes: [], words: [{ text: 'milk' }], noteText: '', history: [] };

test('the cloud answers when it can, and the phone is not touched', async () => {
  const app = textAiApp();
  cloudSays(app, 'Better text');
  assert.equal(await app.ai.improveText('Text', option(app, 'professional')), 'Better text');
  assert.equal(app.phone.requests.length, 1);
  assert.equal(app.phone.generations.length, 0);
});

const failures = {
  'no connection': (app) => { app.phone.fetch = async () => { throw new TypeError('Network request failed'); }; },
  'a timeout': (app) => { app.phone.fetch = async () => { throw Object.assign(new Error('The request timed out'), { name: 'TimeoutError' }); }; },
  'a 500': (app) => cloudFails(app, 500),
  'a 503': (app) => cloudFails(app, 503),
  'a 412': (app) => cloudFails(app, 412),
  'too many requests': (app) => cloudFails(app, 429),
  'the allowance used up': (app) => cloudFails(app, 403, { code: 'llm_monthly_limit_reached' }),
  'an empty answer': (app) => cloudSays(app, ''),
};
for (const [name, fail] of Object.entries(failures)) {
  test(`${name}: the model on the phone answers, silently`, async () => {
    const app = textAiApp();
    fail(app);
    app.phone.generate = async () => 'From the phone';
    assert.equal(await app.ai.improveText('Some text', option(app, 'professional')), 'From the phone');
    assert.deepEqual(app.phone.limitSheets, []);
    app.phone.generate = async () => '{"tasks":[{"title":"Buy milk","quote":"buy milk"}]}';
    assert.deepEqual((await app.ai.extractTasks('I must buy milk today')).map((task) => task.title), ['Buy milk']);
    // An empty reply about a drawing is an answer: the page itself was changed.
    if (name === 'an empty answer') return;
    app.phone.generate = async () => '{"reply":"Milk","note":""}';
    assert.equal((await app.ai.askInkAssistant(drawing)).reply, 'Milk');
    assert.deepEqual(app.phone.limitSheets, []);
  });
}

test('without a model on the phone the failure is told as before, the limit sheet included', async () => {
  for (const state of [{ modelReady: false }, { modelFits: false }]) {
    const app = textAiApp(state);
    cloudFails(app, 403, { code: 'llm_monthly_limit_reached' });
    await assert.rejects(app.ai.improveText('Text', option(app, 'professional')), /usage limit/i);
    assert.equal(app.phone.limitSheets.length, 1);
    assert.equal(app.phone.generations.length, 0);
  }
});

test('the phone fails too: the used-up allowance is told then, once', async () => {
  const app = textAiApp();
  cloudFails(app, 403, { code: 'llm_monthly_limit_reached' });
  app.phone.generate = async () => { throw new Error('out of memory'); };
  await assert.rejects(app.ai.improveText('Text', option(app, 'professional')), /usage limit/i);
  assert.equal(app.phone.limitSheets.length, 1);
});

test('a refused sign-in or a wrong request is not answered by the phone', async () => {
  for (const status of [400, 401, 404]) {
    const app = textAiApp();
    cloudFails(app, status);
    await assert.rejects(app.ai.improveText('Text', option(app, 'professional')));
    assert.equal(app.phone.generations.length, 0, String(status));
  }
});

test('stopped by the person: nothing else is started', async () => {
  const app = textAiApp();
  const controller = new AbortController();
  app.phone.fetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
  });
  const running = app.ai.improveText('Text', option(app, 'professional'), { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(running, { name: 'AbortError' });
  assert.equal(app.phone.generations.length, 0);
});

test('known to be offline: the phone answers at once, no request is tried', async () => {
  const app = textAiApp({ offline: true });
  app.phone.generate = async () => 'From the phone';
  assert.equal(await app.ai.improveText('Text', option(app, 'professional')), 'From the phone');
  assert.equal(app.phone.requests.length, 0);
});

test('Wi-Fi without internet: a request that hangs is given up after two silences of our server', async () => {
  const app = textAiApp({ serverReachable: false, setTimeout: (run, ms) => setTimeout(run, ms / 400) });
  app.phone.fetch = () => new Promise(() => undefined);
  app.phone.generate = async () => 'From the phone';
  const started = Date.now();
  assert.equal(await app.ai.improveText('Text', option(app, 'professional')), 'From the phone');
  assert.ok(Date.now() - started < 200);
  // The next one does not try the dead network again.
  await app.ai.improveText('Text', option(app, 'professional'));
  assert.equal(app.phone.requests.length, 1);
});

test('a slow answer of a server that is there is waited for', async () => {
  const app = textAiApp({ setTimeout: (run, ms) => setTimeout(run, ms / 400) });
  app.phone.fetch = async () => { await new Promise((done) => setTimeout(done, 120)); return app.phone.answer(200, { text: 'Slow but good' }); };
  assert.equal(await app.ai.improveText('Text', option(app, 'professional')), 'Slow but good');
  assert.equal(app.phone.generations.length, 0);
});

test('a protected note never reaches the network, whatever is chosen and whatever fails', async () => {
  for (const provider of ['vaulto_ai', 'openai', 'local']) {
    for (const modelReady of [true, false]) {
      const app = textAiApp({ provider, modelReady });
      cloudSays(app, 'From the cloud');
      app.phone.generate = async () => { if (!modelReady) throw new Error('Local LLM model is not downloaded'); return '{"tasks":[]}'; };
      const secret = 'The door code is 4471';
      const attempts = [
        ...app.ai.DEFAULT_IMPROVEMENT_OPTIONS.map((item) => app.ai.improveText(secret, item, { onDeviceOnly: true })),
        app.ai.improveText(secret, custom('Translate to German'), { onDeviceOnly: true }),
        app.ai.extractTasks(secret, new Date(), { onDeviceOnly: true }),
        app.ai.askInkAssistant({ ...drawing, noteText: secret, onDeviceOnly: true }),
      ];
      const results = await Promise.allSettled(attempts);
      assert.ok(results.every((result) => result.status === (modelReady ? 'fulfilled' : 'rejected')), `${provider} ${modelReady}`);
      assert.equal(app.phone.requests.length, 0);
      assert.equal(app.phone.probes, 0);
      assert.ok(app.phone.generations.length >= attempts.length);
    }
  }
});

test('cloud AI switched off or the phone chosen: a failing model does not send the text to the cloud', async () => {
  for (const state of [{ cloudOn: false }, { provider: 'local' }, { cloudOn: false, modelReady: false }]) {
    const app = textAiApp(state);
    cloudSays(app, 'From the cloud');
    app.phone.generate = async () => { throw new Error('broken'); };
    await assert.rejects(app.ai.improveText('Text', option(app, 'professional')));
    await assert.rejects(app.ai.extractTasks('Buy milk'));
    assert.equal(app.phone.requests.length, 0);
  }
});

test('Ask your notes: the screen decides about the phone, no limit sheet opens', async () => {
  const app = textAiApp();
  cloudFails(app, 403, { code: 'llm_monthly_limit_reached' });
  await assert.rejects(app.ai.answerFromNotes('When?', 'sources'), /usage limit/i);
  assert.equal(app.phone.generations.length, 0);
  assert.deepEqual(app.phone.limitSheets, []);
});

test("Vaulto's own models on the server get the prompts of the phone's model, in parts", async () => {
  const app = textAiApp({ serverProvider: 'vaulto_local', modelReady: false });
  cloudSays(app, 'Der Text');
  await app.ai.improveText('Teh text', option(app, 'grammar'));
  const [{ body }] = app.phone.requests;
  assert.equal(body.prompt, app.parts.SMALL_MODEL_RULES);
  assert.ok(!/is_correct/.test(JSON.stringify(body)), 'the JSON prompt of the large model is not used');
  app.phone.requests.length = 0;
  await app.ai.improveText('A sentence about the roof. '.repeat(500), option(app, 'professional'));
  assert.ok(app.phone.requests.length >= 3);
  for (const { body: part } of app.phone.requests) assert.ok(app.parts.estimateTokens(part.text) < 1600);
});

// ─── Long notes ─────────────────────────────────────────────────────────────

const longNote = Array.from({ length: 60 }, (_, index) => `## Part ${index + 1}\n\nThe ${index + 1}th paragraph says that the roof, the fence and the garden need ${index * 7} hours of work, and Anna will look at it.\n\n- [ ] job ${index}\n- [x] done ${index}`).join('\n\n');

test('splitting loses nothing and keeps the parts within their size', () => {
  const { parts } = textAiApp();
  const texts = [longNote, longNote.replace(/\n/g, ' '), 'слово '.repeat(4000), '字'.repeat(9000), '😀'.repeat(3000), '\n\n  a\n\n\n', '', `x\n![drawing](data:${'A'.repeat(50000)})\ny`];
  for (const text of texts) {
    for (const budget of [150, 700, 1200]) {
      const split = parts.splitForSmallModel(text, budget);
      assert.equal(split.map((part) => part.text + part.after).join(''), text);
      for (const part of split) if (!part.embed) assert.ok(parts.estimateTokens(part.text) <= budget + 2);
    }
  }
});

test('a long note on the phone is rewritten whole, in order, with its progress', async () => {
  const app = textAiApp({ provider: 'local' });
  // A model that repeats the text between the marks, in capitals.
  app.phone.generate = async (prompt) => /<<<TEXT\n([\s\S]*)\nTEXT>>>/.exec(prompt)[1].toUpperCase();
  const progress = [];
  const result = await app.ai.improveText(longNote, option(app, 'professional'), { onProgress: (part, parts) => progress.push(`${part}/${parts}`) });
  assert.equal(result, longNote.toUpperCase());
  assert.ok(app.phone.generations.length > 2);
  assert.equal(progress.length, app.phone.generations.length);
  assert.equal(progress.at(-1), `${progress.length}/${progress.length}`);
  for (const { prompt, options } of app.phone.generations) {
    assert.ok(app.parts.estimateTokens(prompt) + options.maxTokens + 200 <= 4096, 'instruction, text and answer fit the window');
    assert.ok(options.rejectCut);
  }
});

test('pictures, drawings and recordings stay where they are and are not shown to the model', async () => {
  const app = textAiApp();
  const text = `First.\n\n![drawing](data:image/png;base64,${'A'.repeat(20000)})\n\nSecond.\n\n![audio](file:///a.m4a)\n\nThird.`;
  const result = await app.parts.runOverParts(text, { mode: 'rewrite', promptFor: (part) => part, run: async (prompt) => { assert.ok(!prompt.includes('![')); return prompt.toUpperCase(); } });
  assert.equal(result, text.replace('First', 'FIRST').replace('Second', 'SECOND').replace('Third', 'THIRD'));
});

test('an answer that did not fit is asked for in halves; a part that cannot be answered stays as it was', async () => {
  const { parts } = textAiApp();
  const text = Array.from({ length: 80 }, (_, index) => `Line ${index} about the garden and the fence.`).join('\n');
  let cut = 0;
  const run = async (prompt) => {
    if (prompt.length > 1500) { cut += 1; throw new parts.SmallModelCut(prompt.slice(0, 100)); }
    return prompt.toUpperCase();
  };
  assert.equal(await parts.runOverParts(text, { mode: 'rewrite', promptFor: (part) => part, run }), text.toUpperCase());
  assert.ok(cut > 0);
  const never = async () => { throw new parts.SmallModelCut('half'); };
  assert.equal(await parts.runOverParts(text, { mode: 'rewrite', promptFor: (part) => part, run: never }), text);
});

test('a correction that lost half of the text is not taken', async () => {
  const app = textAiApp({ provider: 'local' });
  app.phone.generate = async () => 'Short.';
  const answer = JSON.parse(await app.ai.improveText('This sentence is long enough to notice that most of it has gone.', option(app, 'grammar')));
  assert.deepEqual(answer, { is_correct: true, fixed_text: 'This sentence is long enough to notice that most of it has gone.' });
});

test('a long meeting: notes of the parts, then one set in its language', async () => {
  const app = textAiApp({ provider: 'local' });
  app.phone.generate = async (_prompt, _options, call) => `notes ${call}`;
  const talk = 'Антон сказал, что релиз будет в марте, и попросил Олю подготовить тексты. '.repeat(200);
  const result = await app.ai.improveText(talk, option(app, 'meeting'));
  const { generations } = app.phone;
  assert.equal(result, `notes ${generations.length}`);
  const merge = generations.at(-1).prompt;
  for (let call = 1; call < generations.length; call += 1) assert.ok(merge.includes(`notes ${call}`));
  for (const { prompt } of generations) assert.match(prompt, /in Russian\.$/);
});

test('a long text summed up: every part is in the summary', async () => {
  const app = textAiApp({ provider: 'local' });
  app.phone.generate = async (_prompt, _options, call) => `- summary ${call}`;
  const result = await app.ai.improveText(longNote, option(app, 'summarize'));
  assert.equal(result, app.phone.generations.map((_item, index) => `- summary ${index + 1}`).join('\n\n'));
});

test("a person's own instruction that shortens is asked once more over the answers", async () => {
  const app = textAiApp({ provider: 'local' });
  app.phone.generate = async (_prompt, _options, call) => `Sentence ${call}.`;
  const result = await app.ai.improveText(longNote, custom('Shorten to one sentence'));
  assert.equal(result, `Sentence ${app.phone.generations.length}.`);
});

test('stopped between the parts of a long note: no further part is started', async () => {
  const app = textAiApp({ provider: 'local' });
  const controller = new AbortController();
  app.phone.generate = async () => { controller.abort(); return 'text'; };
  await assert.rejects(app.ai.improveText(longNote, option(app, 'professional'), { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(app.phone.generations.length, 1);
});

test('the tasks of a long note come from all of its parts, those of a cut answer too', async () => {
  const app = textAiApp({ provider: 'local' });
  const note = `Buy paint.\n\n${'The weather was nice and we walked in the park for a while. '.repeat(260)}\n\nCall Anna.`;
  app.phone.generate = async (prompt) => {
    const tasks = [];
    if (prompt.includes('Buy paint.')) tasks.push({ title: 'Buy paint', quote: 'Buy paint' });
    if (prompt.includes('Call Anna.')) tasks.push({ title: 'Call Anna', quote: 'Call Anna' });
    return JSON.stringify({ tasks });
  };
  assert.deepEqual((await app.ai.extractTasks(note)).map((task) => task.title), ['Buy paint', 'Call Anna']);
  const raw = await app.parts.collectJsonItems('Buy paint', { key: 'tasks', maxTokens: 100, promptFor: (part) => part, run: async () => { throw new app.parts.SmallModelCut('{"tasks":[{"title":"Buy paint"},{"title":"Ca'); } });
  assert.deepEqual(JSON.parse(raw).tasks, [{ title: 'Buy paint' }]);
});
