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
const objectExports = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(root+'/src/utils/audioObjectDelete.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{exports:objectExports});
const selectionExports = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(root+'/src/services/syncSelection.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{exports:selectionExports});
const source = fs.readFileSync(root+'/src/services/SyncService.ts','utf8');
class AudioTransferError extends Error { constructor(message,sentAll=false){super(message);this.sentAll=sentAll;} }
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
  exports, ...formatExports, ...objectExports, serverAudioPlainSize:selectionExports.serverAudioPlainSize, audioTransferable:selectionExports.audioTransferable, audioSyncLimitFrom:sizeExports.audioSyncLimitFrom, console:{log:()=>{},warn:()=>{}},
  getCryptoMode:()=>mode,
  // Writes the upload bytes natively (VAE1 for E2EE) and gives the hash of the audio's base64.
  AudioService:{syncUploadBytes:async(stored,scheme)=>{calls.sizes.push([stored,scheme]);return opts.storedUpload ?? null;},getFileSize:async(uri)=>opts.uploadBytes ?? 1000,prepareAudioUpload:async(stored,uri,scheme)=>{assert.equal(stored,'private/stored');assert.equal(scheme,mode==='e2ee'?'e2ee':'none');calls.writes.push([uri,scheme==='e2ee'?Buffer.from('encrypted:'+payload).toString('base64'):payload]);return {sha256:'f'.repeat(64),head:payload.slice(0,64),size:Buffer.from(payload,'base64').length};}},
  audioApi:{getUploadUrl:async(...args)=>{calls.targets.push(args);assert.ok(allowed.has(args[1]),'backend rejects '+args[1]);if(opts.urlError)throw opts.urlError;return {url:'https://qa.invalid',headers:{'Content-Type':args[1]},max_size_bytes:opts.maxSize ?? 64*MiB,required_enc_scheme:mode==='e2ee'?'e2ee':'none',key_epoch:7,vault_generation:3,upload_id:'upload'};},commit:async(...args)=>{calls.commits.push(args);if(calls.commitError)throw calls.commitError;if(opts.commitError)throw opts.commitError;return calls.commitReply;}},
  AudioTransferError,uploadAudio:async(url,file,headers)=>{calls.uploads.push([url,file,{headers}]);if(calls.putError)throw calls.putError;return {status};},
  FileSystem:{cacheDirectory:'cache/',deleteAsync:async(...args)=>calls.deletes.push(args)},
  setNoteAudioSyncState:async(...args)=>calls.states.push(args),
 });
 const service=new exports.Harness();
 Object.assign(service,{currentUserId:'own-qa',audioSyncLimitBytes:opts.limit ?? sizeExports.AUDIO_SYNC_MAX_BYTES,audioSyncLimitKnown:opts.known ?? true,audioRefusedThisRun:new Map(),sentAudio:new Map(),currentKeyEpoch:7,currentVaultGeneration:3,currentTransitionToken:null,reconcileEncryptionState:async()=>false,noteServerAudioScheme:()=>{}});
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
  const payloadBytes=fixtures.m4a.length;
  assert.equal(JSON.stringify(calls.states[0][2]),JSON.stringify({audio_synced:1,audio_sha256:'f'.repeat(64),audio_too_large:0,audio_local_size:payloadBytes,audio_server_size:payloadBytes}));
  assert.equal(calls.states[0][3],'private/stored');
 }
});
// Review item 6: the sha-skip used to set audio_server_size to the local size,
// hiding a recording another device had put in its place.
test('the same-bytes skip keeps a server size already known, so a replaced copy stays stale',async()=>{
 const {service,calls}=harness(fixtures.m4a.toString('base64'),'e2ee');
 await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored',audio_remote:1,audio_sha256:'f'.repeat(64),audio_server_size:999});
 const state=calls.states[0][2];
 assert.equal(state.audio_local_size,fixtures.m4a.length);assert.ok(!('audio_server_size' in state),'not overwritten');
 assert.equal(selectionExports.localAudioStale({audio_file_path:'private/stored',audio_synced:1,audio_remote:1,audio_local_size:state.audio_local_size,audio_server_size:999}),true);
});

const dlMethod = source.slice(source.indexOf('    private async downloadNoteAudio('),source.indexOf('    private async applyServerImprovements('));
const dlCode = ts.transpileModule('class Harness {\n'+dlMethod+'\n}\nexports.Harness=Harness;', {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
function download(target, stored, decrypt, opts={}) {
 const calls={decrypts:[],written:[],states:[],deleted:[],fetched:[],urls:0};
 const exports={};
 vm.runInNewContext(dlCode,{
  exports, ...objectExports, console:{log:()=>{},warn:()=>{}},
  hasMasterKey:()=>true,
  AUDIO_NOT_E2EE_ERROR:'Audio is not end-to-end encrypted',
  getErrorMessage:(error)=>error?.message ?? String(error),
  audioApi:{getDownloadUrl:async()=>{calls.urls+=1;return {url:'https://qa.invalid',duration:3,...target};}},
  downloadAudio:async(...args)=>{calls.fetched.push(args);return {status:200};},
  FileSystem:{cacheDirectory:'cache/',readAsStringAsync:async()=>stored,deleteAsync:async()=>{}},
  // storeDownloadedAudio decrypts (an E2EE blob must be VAE1) and stores file to file;
  // here it stands for the JS fallback: decrypt, hash the plain base64, write.
  AudioService:{
   canStoreAudio:async(size)=>size<=(opts.canStore ?? Infinity),
   storeDownloadedAudio:async(uri,scheme,...rest)=>{
    assert.match(uri,/^cache\/audiodl_n_\d+\.bin$/);assert.equal(rest.length,0);
    const plain=scheme==='e2ee'?await (async(...args)=>{calls.decrypts.push(args);return decrypt(...args);})(stored):stored;
    calls.written.push(plain);
    return {filePath:'file:///dl.m4a',sha256:'h:'+plain,size:plain.length};
   },
   deleteAudioFile:async(file)=>{calls.deleted.push(file);},
  },
  isAudioFileReferenced:async(_user,file)=>(opts.referenced||[]).includes(file),
  setNoteAudioSyncState:async(...args)=>{calls.states.push(args);return opts.applied ?? true;},
  storeTrashedNoteAudio:async()=>({stored:false}), // the note is not in the trash
 });
 return {service:Object.assign(new exports.Harness(),{currentUserId:'own-qa'}),calls};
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
  assert.equal(JSON.stringify(calls.states.map((s)=>s[2])),JSON.stringify([{audio_remote:0,audio_object_id:null}]));
  // A stale copy kept here is then the only one: no longer compared with the server's.
  const held=download({enc_scheme:'e2ee',sha256},'PLAIN',async()=>fail());
  await held.service.downloadNoteAudio('own-qa',{id:'n',audio_file_path:'file:///old.m4a'});
  assert.equal(JSON.stringify(held.calls.states.map((s)=>s[2])),JSON.stringify([{audio_remote:0,audio_object_id:null,audio_server_size:null}]));
 }
});
test('a download records the size counted while storing, and its own hash, never the server\'s',async()=>{
 const {service,calls}=download({enc_scheme:'none',sha256:'h:PLAIN'},'PLAIN',async()=>{throw new Error('not called');});
 await service.downloadNoteAudio('own-qa',{id:'n'});
 const [,,state,expectPath]=calls.states[0];
 assert.equal(state.audio_sha256,'h:PLAIN');assert.equal(state.audio_local_size,5);assert.equal(state.audio_server_size,5);
 assert.equal(state.audio_too_large,0);assert.equal(expectPath,'');
});
test('a stale copy is replaced only while the note still holds it; a recording that owns the old file keeps it',async()=>{
 const stale={id:'n',audio_file_path:'file:///old.m4a',audio_synced:1,audio_local_size:3,audio_server_size:5};
 const replaced=download({enc_scheme:'none',sha256:null},'PLAIN',null);
 await replaced.service.downloadNoteAudio('own-qa',stale);
 assert.equal(replaced.calls.states[0][3],'file:///old.m4a');assert.deepEqual(replaced.calls.deleted,['file:///old.m4a']);
 const owned=download({enc_scheme:'none',sha256:null},'PLAIN',null,{referenced:['file:///old.m4a']});
 await owned.service.downloadNoteAudio('own-qa',stale);
 assert.deepEqual(owned.calls.deleted,[]);
 // A recording made during the download: the row moved on, the downloaded file goes.
 const moved=download({enc_scheme:'none',sha256:null},'PLAIN',null,{applied:false});
 await moved.service.downloadNoteAudio('own-qa',stale);
 assert.deepEqual(moved.calls.deleted,['file:///dl.m4a']);
});
test('audio this phone cannot take in is not downloaded at every pass, a smaller one is',async()=>{
 const known=download({enc_scheme:'none',size_bytes:20*MiB},'PLAIN',null,{canStore:12*MiB});
 assert.equal(await known.service.downloadNoteAudio('own-qa',{id:'n',audio_server_size:20*MiB}),false);
 assert.deepEqual([known.calls.urls,known.calls.fetched],[0,[]]);
 const learned=download({enc_scheme:'none',size_bytes:20*MiB},'PLAIN',null,{canStore:12*MiB});
 assert.equal(await learned.service.downloadNoteAudio('own-qa',{id:'n'}),false);
 assert.deepEqual([learned.calls.urls,learned.calls.fetched,learned.calls.states],[1,[],[]]);
 const small=download({enc_scheme:'none',size_bytes:5},'PLAIN',null,{canStore:12*MiB});
 assert.equal(await small.service.downloadNoteAudio('own-qa',{id:'n'}),true);
 assert.equal(small.calls.fetched.length,1);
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
test('an upload records the plaintext size of the audio it sent and of what the server now holds',async()=>{
 const payload=fixtures.m4a.toString('base64');
 // Counted by prepareAudioUpload (natively: AudioFileGcm while it copied), never by reading the file again.
 for(const [mode,reply,expected] of [['off',undefined,12],['e2ee',{audio_size_bytes:44,audio_enc_scheme:'e2ee'},12],['off',{audio_size_bytes:12,audio_enc_scheme:'none'},12]]){
  const {service,calls}=harness(payload,mode);calls.commitReply=reply;
  await service.uploadNoteAudio('own-qa',{id:'n',audio_file_path:'private/stored'});
  const [,,state,expectPath]=calls.states[0];
  assert.equal(state.audio_local_size,12);assert.equal(state.audio_server_size,expected);
  assert.equal(expectPath,'private/stored','only while the note still holds the uploaded file');
 }
});

// "Without sending again what was taken": the bytes are in storage, only the
// answer was lost. The next attempt repeats the commit, not the upload.
const lost=()=>Object.assign(new Error('Network Error'),{code:'ERR_NETWORK'});
const status=(code)=>Object.assign(new Error('HTTP '+code),{response:{status:code}});
const uploader=(mode='e2ee')=>{const h=harness(fixtures.m4a.toString('base64'),mode);return h;};
const voice={id:'n',audio_file_path:'private/stored'};
test('a commit whose answer was lost is repeated without a second upload',async()=>{
 const {service,calls}=uploader();
 calls.commitError=lost();
 await assert.rejects(service.uploadNoteAudio('own-qa',voice),/Network Error/);
 calls.commitError=null;
 assert.equal(await service.uploadNoteAudio('own-qa',voice),'uploaded');
 assert.equal(calls.uploads.length,1);assert.equal(calls.writes.length,1,'nor encrypted again');
 assert.equal(calls.commits.length,2);assert.deepEqual(calls.commits[1],calls.commits[0]);
 assert.equal(calls.states.at(-1)[2].audio_synced,1);assert.equal(service.sentAudio.size,0);
});
test('a PUT that lost only its answer is committed; if the object is not there it goes up again',async()=>{
 for(const there of [true,false]){
  const {service,calls}=uploader();
  calls.putError=new AudioTransferError('stalled',true);
  await assert.rejects(service.uploadNoteAudio('own-qa',voice),/stalled/);
  assert.equal(calls.commits.length,0);calls.putError=null;
  if(there){ assert.equal(await service.uploadNoteAudio('own-qa',voice),'uploaded');assert.equal(calls.uploads.length,1);continue; }
  const audioCommits=calls.commits;const push=audioCommits.push.bind(audioCommits);
  audioCommits.push=(...a)=>{calls.commitError=audioCommits.length===0?status(400):null;return push(...a);};
  assert.equal(await service.uploadNoteAudio('own-qa',voice),'uploaded');
  assert.equal(calls.uploads.length,2);assert.equal(calls.commits.length,2);
 }
});
test('a PUT cut off half-way, another file or another key never reuses the sent object',async()=>{
 const half=uploader();half.calls.putError=new AudioTransferError('stalled',false);
 await assert.rejects(half.service.uploadNoteAudio('own-qa',voice),/stalled/);assert.equal(half.service.sentAudio.size,0);
 const {service,calls}=uploader();calls.commitError=lost();
 await assert.rejects(service.uploadNoteAudio('own-qa',voice));calls.commitError=null;
 service.currentKeyEpoch=8;
 await service.uploadNoteAudio('own-qa',voice);
 assert.equal(calls.uploads.length,2,'the old object is under the old key');assert.equal(calls.commits.at(-1)[1].enc_epoch,8);
});
