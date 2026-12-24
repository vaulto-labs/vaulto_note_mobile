// Host integration of the production upload method. Native FS, API and crypto
// are boundaries; this does not exercise a real S3 server or encryption algorithm.
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const ts = require('typescript');
// Compatibility contract for existing deployed servers. A standalone mobile
// checkout need not contain the backend; when present, validate it as well.
const allowed = new Set(['audio/m4a', 'audio/mp4', 'audio/aac', 'audio/mpeg', 'audio/wav', 'application/octet-stream']);
const backendPath = path.resolve(root, '../backend/claude_gateway_service/app/presentation/api/routes/audio.py');
if (fs.existsSync(backendPath)) {
 const backend = fs.readFileSync(backendPath, 'utf8');
 const actual = new Set([...backend.match(/ALLOWED_MIME_TYPES = \{([\s\S]*?)\n\}/)[1].matchAll(/"([^"]+)"/g)].map(m => m[1]));
 assert.deepEqual(actual, allowed, 'Update the compatibility contract deliberately when backend MIME changes');
}
const formatExports = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(root+'/src/utils/audioFormat.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{exports:formatExports});
const sizeExports = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(root+'/src/utils/audioSizeLimit.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{exports:sizeExports});
const MiB=1024*1024;
const source = fs.readFileSync(root+'/src/services/SyncService.ts','utf8');
const method = source.slice(source.indexOf('    private async uploadNoteAudio('),source.indexOf('    private async downloadNoteAudio('));
const methodCode = ts.transpileModule('class Harness {\n'+method+'\n}\nexports.Harness=Harness;', {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
// opts: storedUpload (the size known from the stored file, null: another format),
// uploadBytes (the upload copy's size), maxSize (upload-url's max_size_bytes),
// urlError / commitError (a rejected request), limit (the limit known before),
// known (false: the server has not named its limit in this run yet).
function harness(payload, mode, status=200, opts={}) {
 const calls={writes:[],deletes:[],commits:[],targets:[],states:[],uploads:[],sizes:[]};
 const exports={};
 vm.runInNewContext(methodCode,{
  exports, ...formatExports, audioSyncLimitFrom:sizeExports.audioSyncLimitFrom, console:{log:()=>{},warn:()=>{}},
  getCryptoMode:()=>mode,
  // Writes the upload bytes natively (VAE1 for E2EE) and gives the hash of the audio's base64.
  AudioService:{syncUploadBytes:async(stored,scheme)=>{calls.sizes.push([stored,scheme]);return opts.storedUpload ?? null;},getFileSize:async(uri)=>opts.uploadBytes ?? 1000,prepareAudioUpload:async(stored,uri,scheme)=>{assert.equal(stored,'private/stored');assert.equal(scheme,mode==='e2ee'?'e2ee':'none');calls.writes.push([uri,scheme==='e2ee'?Buffer.from('encrypted:'+payload).toString('base64'):payload]);return {sha256:'f'.repeat(64),head:payload.slice(0,64)};}},
  audioApi:{getUploadUrl:async(...args)=>{calls.targets.push(args);assert.ok(allowed.has(args[1]),'backend rejects '+args[1]);if(opts.urlError)throw opts.urlError;return {url:'https://qa.invalid',headers:{'Content-Type':args[1]},max_size_bytes:opts.maxSize ?? 64*MiB,required_enc_scheme:mode==='e2ee'?'e2ee':'none',key_epoch:7,vault_generation:3,upload_id:'upload'};},commit:async(...args)=>{calls.commits.push(args);if(opts.commitError)throw opts.commitError;}},
  FileSystem:{cacheDirectory:'cache/',uploadAsync:async(...args)=>{calls.uploads.push(args);return {status};},deleteAsync:async(...args)=>calls.deletes.push(args)},
  setNoteAudioSyncState:async(...args)=>calls.states.push(args),
 });
 const service=new exports.Harness();
 Object.assign(service,{audioSyncLimitBytes:opts.limit ?? sizeExports.AUDIO_SYNC_MAX_BYTES,audioSyncLimitKnown:opts.known ?? true,audioRefusedThisRun:new Map(),currentKeyEpoch:7,currentVaultGeneration:3,currentTransitionToken:null,reconcileEncryptionState:async()=>false});
 return {service,calls};
}
const fixtures={wav:Buffer.from('RIFFxxxxWAVEfmt '),m4a:Buffer.from('\0\0\0\x18ftypM4A '),mp3:Buffer.from('ID3'),aac:Buffer.from([255,241,80,128]),ogg:Buffer.from('OggS\0OpusHead'),flac:Buffer.from('fLaC\0'),webm:Buffer.from([26,69,223,163]),amr:Buffer.from('#!AMR\n')};
for(const [container,bytes] of Object.entries(fixtures)) for(const mode of ['off','e2ee']) test('actual uploadNoteAudio '+container+' '+mode+' agrees with backend and preserves payload',async()=>{
 const payload=bytes.toString('base64');const {service,calls}=harness(payload,mode);
 await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored',audio_duration:12});
 assert.equal(calls.targets.length,1);assert.equal(calls.commits.length,1);
 const commit=calls.commits[0][1];
 assert.equal(commit.mime_type,calls.targets[0][1]);assert.equal(commit.enc_scheme,mode==='off'?'none':'e2ee');
 assert.equal(commit.enc_epoch,mode==='off'?0:7);assert.equal(commit.vault_generation,3);
 assert.equal(calls.writes[0][1],mode==='off'?payload:Buffer.from('encrypted:'+payload).toString('base64'));
 assert.equal(calls.uploads[0][2].headers['Content-Type'],commit.mime_type);
 assert.equal(calls.deletes[0][0],calls.writes[0][0]);assert.equal(calls.states[0][2].audio_synced,1);
});
test('failed PUT deletes the temporary upload file and does not commit or mark synced',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'off',503);
 await assert.rejects(service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'}),/HTTP 503/);
 assert.equal(calls.deletes.length,1);assert.equal(calls.deletes[0][0],calls.writes[0][0]);assert.equal(calls.commits.length,0);assert.equal(calls.states.length,0);
});

// Privacy: under E2EE the plaintext hash would let the server match a recording
// against a known file and link copies across accounts.
test('an E2EE commit carries no plaintext hash; a plain one still does; both keep it locally',async()=>{
 for(const mode of ['e2ee','off']){
  const {service,calls}=harness(fixtures.m4a.toString('base64'),mode);
  await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'});
  const commit=calls.commits[0][1];
  if(mode==='e2ee') assert.ok(!('sha256' in commit),'no sha256 sent under E2EE');
  else assert.equal(commit.sha256,'f'.repeat(64));
  assert.equal(calls.states[0][2].audio_sha256,'f'.repeat(64),'the local re-upload check keeps working');
 }
});
test('the same bytes already on the server are not uploaded again, with or without E2EE',async()=>{
 for(const mode of ['e2ee','off']){
  const {service,calls}=harness(fixtures.m4a.toString('base64'),mode);
  await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored',audio_remote:1,audio_sha256:'f'.repeat(64)});
  assert.equal(calls.targets.length,0);assert.equal(calls.commits.length,0);assert.equal(calls.uploads.length,0);
  assert.equal(JSON.stringify(calls.states[0][2]),JSON.stringify({audio_synced:1,audio_sha256:'f'.repeat(64),audio_too_large:0}));
 }
});

const dlMethod = source.slice(source.indexOf('    private async downloadNoteAudio('),source.indexOf('    private async applyServerImprovements('));
const dlCode = ts.transpileModule('class Harness {\n'+dlMethod+'\n}\nexports.Harness=Harness;', {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
function download(target, stored, decrypt) {
 const calls={decrypts:[],written:[],states:[]};
 const exports={};
 vm.runInNewContext(dlCode,{
  exports, console:{log:()=>{},warn:()=>{}},
  hasMasterKey:()=>true,
  AUDIO_NOT_E2EE_ERROR:'Audio is not end-to-end encrypted',
  getErrorMessage:(error)=>error?.message ?? String(error),
  audioApi:{getDownloadUrl:async()=>({url:'https://qa.invalid',duration:3,...target})},
  FileSystem:{cacheDirectory:'cache/',downloadAsync:async()=>({status:200}),readAsStringAsync:async()=>stored,deleteAsync:async()=>{}},
  // storeDownloadedAudio decrypts (an E2EE blob must be VAE1) and stores file to file;
  // here it stands for the JS fallback: decrypt, hash the plain base64, write.
  AudioService:{
   storeDownloadedAudio:async(uri,scheme,...rest)=>{
    assert.equal(uri,'cache/audiodl_n.bin');assert.equal(rest.length,0);
    const plain=scheme==='e2ee'?await (async(...args)=>{calls.decrypts.push(args);return decrypt(...args);})(stored):stored;
    calls.written.push(plain);
    return {filePath:'file:///dl.m4a',sha256:'h:'+plain};
   },
   deleteAudioFile:async(file)=>{calls.deleted=(calls.deleted||[]).concat(file);},
  },
  setNoteAudioSyncState:async(...args)=>calls.states.push(args),
 });
 return {service:new exports.Harness(),calls};
}
test('an E2EE download without a server hash is checked by decryption and hashed locally',async()=>{
 const {service,calls}=download({enc_scheme:'e2ee',sha256:null},'CIPHER',async()=>'PLAIN');
 await service.downloadNoteAudio('own-qa',{id:'n'});
 assert.equal(JSON.stringify(calls.decrypts[0]),JSON.stringify(['CIPHER']));
 assert.deepEqual(calls.written,['PLAIN']);
 assert.equal(calls.states[0][2].audio_sha256,'h:PLAIN','local hash for the re-upload check');
});
test('an E2EE download that fails its tag (or is not encrypted) writes nothing',async()=>{
 const {service,calls}=download({enc_scheme:'e2ee',sha256:null},'CIPHER',async()=>{throw new Error('Invalid ciphertext');});
 await assert.rejects(service.downloadNoteAudio('own-qa',{id:'n'}),/Invalid ciphertext/);
 assert.deepEqual(calls.written,[]);assert.deepEqual(calls.states,[]);
});
for (const [label,fail] of [['JS',()=>{throw new Error('Audio is not end-to-end encrypted');}],['native',()=>{throw Object.assign(new Error('x'),{code:'NOT_E2EE'});}]]) test('an E2EE blob without the VAE1 frame ('+label+') is not stored and not downloaded again',async()=>{
 for (const sha256 of [null,'h:PLAIN']) {
  const {service,calls}=download({enc_scheme:'e2ee',sha256},'PLAIN',async()=>fail());
  await service.downloadNoteAudio('own-qa',{id:'n'});
  assert.deepEqual(calls.written,[]);
  assert.equal(JSON.stringify(calls.states.map((s)=>s[2])),JSON.stringify([{audio_remote:0}]));
 }
});
test('a legacy blob with a server hash is still verified against it',async()=>{
 const ok=download({enc_scheme:'e2ee',sha256:'h:PLAIN'},'CIPHER',async()=>'PLAIN');
 await ok.service.downloadNoteAudio('own-qa',{id:'n'});
 assert.equal(ok.calls.written.length,1);
 const bad=download({enc_scheme:'none',sha256:'h:OTHER'},'PLAIN',async()=>{throw new Error('not called');});
 await assert.rejects(bad.service.downloadNoteAudio('own-qa',{id:'n'}),/checksum mismatch/);
 assert.deepEqual(bad.calls.decrypts,[]);assert.deepEqual(bad.calls.deleted,['file:///dl.m4a'],'the stored copy is removed again');assert.deepEqual(bad.calls.states,[]);
});
// Д-2 (24.12): 100 MB was encrypted into cache, PUT for ~8 min and refused by
// /audio/commit with 413, at every sync pass. Now refused once, before any work.
const http413=(detail)=>Object.assign(new Error('Request failed with status code 413'),{response:{status:413,data:{detail}}});
const tooLargeMark=(calls)=>calls.states.find((s)=>s[2].audio_too_large!==undefined)?.[2].audio_too_large;
for (const mode of ['off','e2ee']) test('a recording over the limit by its stored size is refused with no encryption, temp file or request ('+mode+')',async()=>{
 const upload=104_864_044+(mode==='e2ee'?32:0);
 const {service,calls}=harness(fixtures.wav.toString('base64'),mode,200,{storedUpload:upload});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'big',audio_file_path:'private/stored'}),'too_large');
 assert.deepEqual(calls.sizes,[['private/stored',mode==='e2ee'?'e2ee':'none']]);
 assert.equal(calls.writes.length,0);assert.equal(calls.targets.length,0);assert.equal(calls.uploads.length,0);assert.equal(calls.commits.length,0);
 assert.equal(calls.deletes.length,0);
 assert.equal(tooLargeMark(calls),upload);
 assert.equal(calls.states[0][2].audio_synced,undefined,'not marked synced: it never reached the server');
});
test('exactly at the limit still uploads; the size goes to upload-url for the server to check',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'e2ee',200,{storedUpload:64*MiB,uploadBytes:64*MiB});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'}),'uploaded');
 assert.equal(calls.targets[0][2],64*MiB);assert.equal(calls.commits.length,1);
 const last=calls.states.at(-1)[2];assert.equal(last.audio_synced,1);assert.equal(last.audio_too_large,0);
});
test('a file of another format is measured after it is prepared: refused before the PUT, the copy deleted',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'off',200,{storedUpload:null,uploadBytes:70*MiB});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'}),'too_large');
 assert.equal(calls.writes.length,1);assert.equal(calls.targets[0][2],70*MiB);assert.equal(calls.uploads.length,0);
 assert.equal(calls.deletes[0][0],calls.writes[0][0]);assert.equal(tooLargeMark(calls),70*MiB);
});
test('a smaller max_size_bytes from the server refuses before the PUT and is remembered',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'off',200,{storedUpload:null,uploadBytes:40*MiB,maxSize:32*MiB});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'}),'too_large');
 assert.equal(calls.uploads.length,0);assert.equal(calls.commits.length,0);assert.equal(service.audioSyncLimitBytes,32*MiB);
 assert.equal(calls.deletes.length,1);
});
test('a larger max_size_bytes lets a recording over the default through',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'off',200,{storedUpload:null,uploadBytes:100*MiB,maxSize:200*MiB});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'}),'uploaded');
 assert.equal(calls.uploads.length,1);assert.equal(service.audioSyncLimitBytes,200*MiB);
});
test('413 from upload-url marks the recording and learns the limit it names',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'off',200,{uploadBytes:50*MiB,urlError:http413(`Audio exceeds the ${48*MiB} byte limit.`)});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'}),'too_large');
 assert.equal(calls.uploads.length,0);assert.equal(tooLargeMark(calls),50*MiB);assert.equal(service.audioSyncLimitBytes,48*MiB);
 assert.equal(calls.deletes.length,1);
});
test('413 from /audio/commit marks the recording instead of uploading it again next pass',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'e2ee',200,{uploadBytes:60*MiB,commitError:http413('Uploaded audio exceeds the 1000 byte limit.')});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'}),'too_large');
 assert.equal(calls.commits.length,1);assert.equal(tooLargeMark(calls),60*MiB);
 assert.ok(!calls.states.some((s)=>s[2].audio_synced===1));
 // Whatever limit the 413 named, this size now counts as refused.
 assert.ok(service.audioSyncLimitBytes<60*MiB);
});
// A 413 naming no limit (a proxy's) must not lower the limit for everything:
// at 10 MB-1 every larger recording would be refused before it was sent.
test('a bare 413 (no limit in it) holds this file for the run, the known limit stays',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'off',200,{uploadBytes:10*MiB,commitError:http413(undefined)});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'}),'too_large');
 assert.equal(service.audioSyncLimitBytes,64*MiB);assert.equal(tooLargeMark(calls),10*MiB);
 assert.equal(service.audioRefusedThisRun.get('n'),'private/stored');
});
// Д-2 review: a user whose only big recording was refused never retried it after
// the server raised its limit (the limit was learned only from another upload).
test('before the server names its limit, a recording over the default asks upload-url first and goes up if it is raised',async()=>{
 const upload=100*MiB;
 const {service,calls}=harness(fixtures.wav.toString('base64'),'e2ee',200,{known:false,storedUpload:upload,uploadBytes:upload,maxSize:200*MiB});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'big',audio_file_path:'private/stored'}),'uploaded');
 assert.equal(calls.targets[0][1],'application/octet-stream');assert.equal(calls.targets[0][2],upload);
 assert.equal(service.audioSyncLimitKnown,true);assert.equal(service.audioSyncLimitBytes,200*MiB);
 assert.equal(calls.uploads.length,1);assert.equal(calls.states.at(-1)[2].audio_too_large,0);
});
test('the probe refused with the limit named: no encryption, and the limit is known',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'off',200,{known:false,storedUpload:100*MiB,urlError:http413(`Audio exceeds the ${64*MiB} byte limit.`)});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'big',audio_file_path:'private/stored'}),'too_large');
 assert.equal(calls.writes.length,0);assert.equal(calls.uploads.length,0);assert.equal(calls.targets.length,1);
 assert.equal(service.audioSyncLimitKnown,true);assert.equal(tooLargeMark(calls),100*MiB);
 assert.equal(service.audioRefusedThisRun.size,0,'the mark holds by the limit');
});
test('the probe answered with the same limit: refused with no encryption',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'off',200,{known:false,storedUpload:100*MiB});
 assert.equal(await service.uploadNoteAudio('own-qa',{id:'big',audio_file_path:'private/stored'}),'too_large');
 assert.equal(calls.writes.length,0);assert.equal(calls.targets.length,1);assert.equal(service.audioSyncLimitKnown,true);
});
test('other commit errors are thrown, not taken for "too large"',async()=>{
 const {service,calls}=harness(fixtures.wav.toString('base64'),'off',200,{commitError:Object.assign(new Error('x'),{response:{status:409}})});
 await assert.rejects(service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'}),/x/);
 assert.equal(tooLargeMark(calls),undefined);
});
