const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
function load(file, imports = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: name => {
    assert.ok(name in imports, `Unexpected dependency ${name}`);
    return imports[name];
  }, console, setTimeout, clearTimeout, setInterval, clearInterval }, { filename: file });
  return exports;
}
const format = load('src/utils/audioFormat.ts');
const wav = Buffer.alloc(52);
wav.write('RIFF'); wav.writeUInt32LE(44, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(8, 40);
wav.writeInt16LE(2000, 44); wav.writeInt16LE(-2000, 46);
const m4a = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(16)]);
const samples = [
  ['wav', wav], ['m4a', m4a], ['mp3', Buffer.from('ID3\x04\x00\x00', 'binary')],
  ['mp3', Buffer.from([0xff, 0xfb, 0x90, 0x64])], ['aac', Buffer.from([0xff, 0xf1, 0x50, 0x80])],
  ['ogg', Buffer.from('OggS\x00\x02OpusHead')], ['flac', Buffer.from('fLaC\x00\x00')],
  ['webm', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f])], ['amr', Buffer.from('#!AMR\n')],
];
test('audio bytes take precedence over stale or misleading filename extensions', () => {
  for (const [extension, bytes] of samples) {
    assert.equal(format.audioExtension(bytes.toString('base64'), 'file:///legacy.m4a'), extension);
  }
  assert.equal(format.audioExtension(Buffer.from('RIFFxxxxAVI ').toString('base64')), 'm4a');
  assert.equal(format.audioExtension('', 'file:///speech.WAV?download=1'), 'wav');
});
const sizeLimit = load('src/utils/audioSizeLimit.ts');
/**
 * The native file crypto (crypto/nativeAudioFile), played here: it seals as
 * `v3d.` + base64 so the tests can tell its files from the JS `sealed:` ones.
 */
function fakeNative(files, calls) {
  return {
    encryptFile: async (src, dst, keyHex, prefix) => {
      calls.push(['encryptFile', src, dst, prefix]);
      const raw = files.get(src);
      files.set(dst, Buffer.from(`${prefix}${raw.toString('base64')}`));
      return { sha256: 'x', size: raw.length, head: raw.subarray(0, 48).toString('base64') };
    },
    decryptFile: async (src, dst) => {
      calls.push(['decryptFile', src, dst]);
      const text = files.get(src).toString();
      if (!text.startsWith('v3d.')) throw Object.assign(new Error('unsupported'), { code: 'UNSUPPORTED' });
      const raw = Buffer.from(text.slice(4), 'base64');
      files.set(dst, raw);
      return { sha256: 'x', size: raw.length, head: raw.subarray(0, 48).toString('base64') };
    },
  };
}
function audioStore({ native = null, os = 'android', documents = 'file:///private/' } = {}) {
  const files = new Map();
  const writes = [];
  const fullReads = [];
  const calls = [];
  const nativeModule = native ? fakeNative(files, calls) : null;
  const service = load('src/services/AudioService.ts', {
    'expo-audio': {},
    'react-native': { Platform: { OS: os }, NativeModules: {} },
    '@react-native-async-storage/async-storage': { getItem: async () => null, setItem: async () => {} },
    '../utils/audioFormat': format,
    '../utils/containerPath': load('src/utils/containerPath.ts'),
    './syncSelection': load('src/services/syncSelection.ts'),
    '../utils/recordingClock': load('src/utils/recordingClock.ts'),
    '../utils/recordingRecovery': load('src/utils/recordingRecovery.ts'),
    './exportTemp': { clearExportTemp: async () => undefined },
    './audioShareFiles': { sweepSharedAudio: async () => 0 },
    './recordingJournal': {
      loadRecoveryState: async () => ({ sessions: [], handled: {}, joins: {} }),
      noteRecordingHandled: async () => {},
      noteRecordingJoin: async () => {},
      noteRecordingMode: async () => {},
      noteRecordingPart: async () => {},
    },
    '../utils/backgroundRecording': load('src/utils/backgroundRecording.ts'),
    './temporaryFiles': { eraseTemporaryFiles: async options => { calls.push(['erase', options]); } },
    '../crypto/encryption': {
      encrypt: async value => `sealed:${value}`,
      decrypt: async value => { assert.ok(value.startsWith('sealed:')); return value.slice(7); },
      currentEncryptionKey: async () => ({ key: new Uint8Array(32), prefix: 'v3d.' }),
      v3DecryptionKey: async head => (head.startsWith('v3') ? new Uint8Array(32) : null),
    },
    '../crypto/e2ee': { getMasterKey: () => null },
    '../crypto/nativeAudioFile': {
      nativeAudioFiles: async () => nativeModule,
      isUnsupportedAudioFile: error => error?.code === 'UNSUPPORTED',
      keyHex: () => '00'.repeat(32),
      readStoredHead: async uri => files.get(uri).subarray(0, 8).toString('latin1'),
      readPlainHead: async uri => files.get(uri).subarray(0, 48).toString('base64'),
    },
    '../utils/audioSizeLimit': sizeLimit,
    'expo-crypto': {},
    'expo-file-system/legacy': {
      documentDirectory: documents, cacheDirectory: 'file:///cache/',
      getInfoAsync: async uri => ({ exists: true, ...(files.has(uri) ? { size: files.get(uri).length } : {}) }),
      moveAsync: async ({ from, to }) => { files.set(to, files.get(from)); files.delete(from); },
      readDirectoryAsync: async dir => [...files.keys()].filter(uri => uri.startsWith(dir)).map(uri => uri.slice(dir.length)),
      readAsStringAsync: async (uri, { encoding }) => {
        assert.ok(files.has(uri), `Missing ${uri}`);
        fullReads.push(uri);
        return files.get(uri).toString(encoding === 'base64' ? 'base64' : 'utf8');
      },
      writeAsStringAsync: async (uri, value, { encoding }) => {
        writes.push(uri); files.set(uri, Buffer.from(value, encoding === 'base64' ? 'base64' : 'utf8'));
      },
      deleteAsync: async uri => files.delete(uri),
    },
  }).AudioService;
  return { files, writes, fullReads, calls, service };
}
test('offline save and decrypted retry preserve WAV bytes and a correct upload extension', async () => {
  const { files, service } = audioStore();
  files.set('file:///shared.wav', wav);
  const saved = await service.saveAudioFile('file:///shared.wav');
  assert.match(saved, /\.wav$/);
  assert.ok(files.get(saved).toString().startsWith('sealed:'));
  assert.equal(files.has('file:///shared.wav'), false);
  const retry = await service.readAudioFile(saved, 'retry');
  assert.match(retry, /\.wav$/);
  assert.deepEqual(files.get(retry), wav);
});
test('already installed legacy WAVs named m4a are repaired on read without changing stored ciphertext', async () => {
  const { files, service } = audioStore();
  const ciphertext = Buffer.from(`sealed:${wav.toString('base64')}`);
  files.set('file:///old/audio.m4a', ciphertext);
  const retry = await service.readAudioFile('file:///old/audio.m4a');
  assert.match(retry, /\.wav$/);
  assert.deepEqual(files.get(retry), wav);
  assert.deepEqual(files.get('file:///old/audio.m4a'), ciphertext);
});
test('native AAC recordings keep the M4A container and remain byte-identical after decrypt', async () => {
  const { files, service } = audioStore();
  files.set('file:///recording.m4a', m4a);
  const saved = await service.saveAudioFile('file:///recording.m4a', false);
  const retry = await service.readAudioFile(saved);
  assert.match(saved, /\.m4a$/); assert.match(retry, /\.m4a$/);
  assert.deepEqual(files.get(retry), m4a);
  assert.deepEqual(files.get('file:///recording.m4a'), m4a);
});
test('audio downloaded from sync keeps its actual container for later playback and recognition', async () => {
  const { files, service } = audioStore();
  const saved = await service.writeAudioBase64(wav.toString('base64'));
  assert.match(saved, /\.wav$/);
  const retry = await service.readAudioFile(saved);
  assert.deepEqual(files.get(retry), wav);
  assert.equal(format.audioMimeType(wav.toString('base64')), 'audio/wav');
  assert.equal(format.audioMimeType(m4a.toString('base64')), 'audio/mp4');
});
test('temporary decoded WAVs are cleaned up without deleting saved audio or unrelated cache files', async () => {
  const { files, service } = audioStore();
  files.set('file:///cache/temp_speech.wav', wav);
  files.set('file:///cache/temp_speech.m4a', m4a);
  files.set('file:///cache/unrelated.wav', wav);
  files.set('file:///private/audio_saved.wav', Buffer.from('sealed:audio'));
  await service.cleanupTempFiles();
  assert.equal(files.has('file:///cache/temp_speech.wav'), false);
  assert.equal(files.has('file:///cache/temp_speech.m4a'), false);
  assert.equal(files.has('file:///cache/unrelated.wav'), true);
  assert.equal(files.has('file:///private/audio_saved.wav'), true);
});

test('natively the file goes from file to file: never read whole into JS, same extension, same bytes back', async () => {
  const { files, service, fullReads, calls } = audioStore({ native: true });
  files.set('file:///shared.wav', wav);
  const saved = await service.saveAudioFile('file:///shared.wav');
  assert.match(saved, /\.wav$/);
  assert.ok(files.get(saved).toString().startsWith('v3d.'));
  const retry = await service.readAudioFile(saved, 'retry');
  assert.match(retry, /\.wav$/);
  assert.deepEqual(files.get(retry), wav);
  assert.deepEqual(fullReads, [], 'no whole-file read in JS');
  assert.deepEqual(calls.map(([name]) => name), ['encryptFile', 'decryptFile']);
  // A file stored by an older version (the JS format) still plays, through JS.
  files.set('file:///old/audio.m4a', Buffer.from(`sealed:${wav.toString('base64')}`));
  assert.deepEqual(files.get(await service.readAudioFile('file:///old/audio.m4a')), wav);
});

test('the 28.8 MB WAV of the report: stored natively; without the native module refused in words before any read', async () => {
  const big = Buffer.alloc(28_800_044);
  wav.copy(big);
  const natively = audioStore({ native: true });
  natively.files.set('file:///incoming/big.wav', big);
  const saved = await natively.service.saveAudioFile('file:///incoming/big.wav', false);
  assert.match(saved, /\.wav$/);
  assert.deepEqual(natively.fullReads, []);

  const inJs = audioStore();
  inJs.files.set('file:///incoming/big.wav', big);
  await assert.rejects(inJs.service.saveAudioFile('file:///incoming/big.wav', false), (error) => {
    assert.ok(sizeLimit.isAudioTooLarge(error));
    assert.equal(error.sizeBytes, 28_800_044);
    return true;
  });
  assert.deepEqual(inJs.fullReads, [], 'refused before the whole file was read');
  assert.ok(inJs.files.has('file:///incoming/big.wav'), 'the source is kept');
});

test('a raw OutOfMemoryError from the JS path becomes the too-large error, never the raw text', async () => {
  const { files, service } = audioStore();
  files.set('file:///rec.m4a', m4a);
  const original = service.encryptAudioPayload;
  service.encryptAudioPayload = async () => { throw new Error('java.lang.OutOfMemoryError: Failed to allocate a 153600376 byte allocation'); };
  await assert.rejects(service.saveAudioFile('file:///rec.m4a', false), (error) => sizeLimit.isAudioTooLarge(error));
  service.encryptAudioPayload = original;
});

test('erasing leftovers removes stored recordings only when no account has data left', async () => {
  const { files, service } = audioStore();
  files.set('file:///private/audio/a.wav', Buffer.from('x'));
  await service.eraseLeftovers({ storedRecordings: false });
  assert.equal(files.size, 1);
  await service.eraseLeftovers({ storedRecordings: true });
  assert.equal(files.size, 0);
});
test('iOS moved the app folder on an update: a recording saved before it is read, measured and deleted', async () => {
  const container = uuid => `file:///var/mobile/Containers/Data/Application/${uuid}/Documents/`;
  const documents = container('0BDD3E25-4FEC-434C-B68C-5FF8FF5E86C0');
  const { files, service } = audioStore({ os: 'ios', documents });
  const now = `${documents}audio/audio_1.m4a`;
  const saved = `${container('F53A308B-66F8-444F-9AAC-40B2C70C7FB2')}audio/audio_1.m4a`;
  files.set(now, Buffer.from(`sealed:${m4a.toString('base64')}`));
  assert.deepEqual(files.get(await service.readAudioFile(saved)), m4a);
  assert.equal(await service.getFileSize(saved), files.get(now).length);
  assert.equal(service.currentPath(saved), now);
  await service.deleteAudioFile(saved);
  assert.equal(files.has(now), false);
});
