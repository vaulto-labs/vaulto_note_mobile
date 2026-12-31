/**
 * The real AIService with the real prompts, long-text and fallback logic; only the
 * phone around it is played: storage, the network, the session, and the model itself.
 * Used by textAi.test.cjs, and by hand with a llama.cpp server (see runModel).
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');

exports.textAiApp = (state = {}) => {
  const phone = {
    provider: 'vaulto_ai',        // what is chosen in Settings
    modelReady: true,
    modelFits: true,
    cloudOn: true,
    offline: false,
    serverReachable: true,
    serverProvider: 'openai',
    limitSheets: [],
    probes: 0,
    generations: [],
    requests: [],
    fetch: async () => { throw new TypeError('Network request failed'); },
    generate: async () => 'answer',
    ...state,
  };
  class CloudAIDisabled extends Error { constructor() { super('off'); this.name = 'CloudAIDisabled'; } }
  const request = async (url, init) => {
    phone.requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
    return phone.fetch(url, init);
  };
  const answerOf = (status, body) => ({
    ok: status >= 200 && status < 300, status,
    json: async () => body, text: async () => JSON.stringify(body), clone() { return this; },
  });
  phone.answer = answerOf;
  const stubs = {
    'services/effectiveProvider.ts': {
      isLocalLLMReady: async () => phone.modelReady,
      getEffectiveAIProvider: async () => (phone.provider === 'vaulto_ai' && phone.modelReady && (phone.offline || !phone.cloudOn) ? 'local' : phone.provider),
    },
    'services/LocalLLMService.ts': {
      getSelectedLocalLLMModel: async () => ({ key: 'qwen3.5-4b' }),
      isLocalLLMModelSupportedByDevice: async () => phone.modelFits,
      generateWithLocalLLM: async (prompt, options = {}) => {
        phone.generations.push({ prompt, options });
        return phone.generate(prompt, options, phone.generations.length);
      },
    },
    'services/cloudAIConsent.ts': {
      requireCloudAI: async () => { if (!phone.cloudOn) throw new CloudAIDisabled(); return () => undefined; },
      forgetCloudAIProvider: () => undefined,
      authorizeVaultoAIRequest: async () => {
        if (!phone.cloudOn) throw new CloudAIDisabled();
        return () => ({ 'X-Vaulto-AI-Provider': phone.serverProvider });
      },
    },
    'api/sessionFetch.ts': { fetchWithSession: (url, init) => request(url, init('token')) },
    'utils/connectivity.ts': { canReachServer: async () => { phone.probes += 1; return phone.serverReachable; }, isDeviceOffline: async () => phone.offline },
    'utils/storage.ts': { storage: { getRefreshToken: async () => 'an account' }, getOpenAIApiKey: async () => 'key', getOpenAIBaseUrl: async () => 'https://own.example/v1', getOpenAIModel: async () => 'm' },
    'utils/env.ts': { API_URL: 'https://server.example' },
    'utils/uuid.ts': { generateUUID: async () => 'uuid' },
    'utils/limitEvents.ts': { onLimitReached: { emit: (reason) => phone.limitSheets.push(reason) }, limitReasonOf: async (r) => (await r.json()).code },
  };
  const loaded = new Map();
  const load = (file) => {
    if (stubs[file]) return stubs[file];
    if (loaded.has(file)) return loaded.get(file);
    const source = fs.readFileSync(path.join(root, 'src', file), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React, esModuleInterop: true },
    });
    const exports = {};
    loaded.set(file, exports);
    const need = (name) => {
      if (!name.startsWith('.')) {
        if (name === '@react-native-async-storage/async-storage') return { default: { getItem: async () => null, setItem: async () => undefined }, __esModule: true };
        throw Error(`Unexpected dependency ${name} of ${file}`);
      }
      const base = path.posix.join(path.posix.dirname(file), name);
      const found = [`${base}.ts`, `${base}.tsx`].find((item) => stubs[item] || fs.existsSync(path.join(root, 'src', item)));
      if (!found) throw Error(`No ${name} of ${file}`);
      return load(found);
    };
    vm.runInThisContext(`(function (exports, require, fetch, console, setTimeout) {${outputText}\n})`, { filename: file })(
      exports, need, request, { ...console, log: () => undefined, warn: () => undefined, error: () => undefined }, phone.setTimeout ?? setTimeout,
    );
    return exports;
  };
  return { phone, load, ai: load('services/AIService.ts'), parts: load('utils/smallModelText.ts') };
};

/** `generate` on a llama.cpp server with the sampling of LocalLLMService (used by hand, not in the tests). */
exports.runModel = (parts, url = 'http://127.0.0.1:8093') => async (prompt, options) => {
  const started = Date.now();
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: options.signal,
    body: JSON.stringify({
      messages: [{ role: 'system', content: options.systemPrompt ?? parts.SMALL_MODEL_RULES }, { role: 'user', content: prompt }],
      max_tokens: options.maxTokens ?? 384, temperature: 0.2, top_p: 0.9, top_k: 40, repeat_penalty: 1.1, cache_prompt: false,
      chat_template_kwargs: { enable_thinking: false },
      ...(options.jsonSchema ? { response_format: { type: 'json_schema', json_schema: { name: 'a', strict: true, schema: options.jsonSchema } } } : {}),
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(data));
  const text = data.choices[0].message.content.trim();
  const cut = data.choices[0].finish_reason === 'length';
  exports.log?.({ prompt: data.usage.prompt_tokens, estimate: parts.estimateTokens(prompt), output: data.usage.completion_tokens, max: options.maxTokens, cut, seconds: (Date.now() - started) / 1000 });
  if (cut && options.rejectCut) throw new parts.SmallModelCut(text);
  return text;
};
