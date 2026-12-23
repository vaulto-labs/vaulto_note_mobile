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
const source = fs.readFileSync(root+'/src/services/SyncService.ts','utf8');
const method = source.slice(source.indexOf('    private async uploadNoteAudio('),source.indexOf('    private async downloadNoteAudio('));
const methodCode = ts.transpileModule('class Harness {\n'+method+'\n}\nexports.Harness=Harness;', {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
function harness(payload, mode, status=200) {
 const calls={writes:[],deletes:[],commits:[],targets:[],states:[],uploads:[]};
 const exports={};
 vm.runInNewContext(methodCode,{
  exports, ...formatExports, console:{log:()=>{},warn:()=>{}},
  getCryptoMode:()=>mode,
  // Writes the upload bytes natively (VAE1 for E2EE) and gives the hash of the audio's base64.
  AudioService:{prepareAudioUpload:async(stored,uri,scheme)=>{assert.equal(stored,'private/stored');assert.equal(scheme,mode==='e2ee'?'e2ee':'none');calls.writes.push([uri,scheme==='e2ee'?Buffer.from('encrypted:'+payload).toString('base64'):payload]);return {sha256:'f'.repeat(64),head:payload.slice(0,64)};}},
  audioApi:{getUploadUrl:async(...args)=>{calls.targets.push(args);assert.ok(allowed.has(args[1]),'backend rejects '+args[1]);return {url:'https://qa.invalid',headers:{'Content-Type':args[1]},required_enc_scheme:mode==='e2ee'?'e2ee':'none',key_epoch:7,vault_generation:3,upload_id:'upload'};},commit:async(...args)=>{calls.commits.push(args);}},
  FileSystem:{cacheDirectory:'cache/',uploadAsync:async(...args)=>{calls.uploads.push(args);return {status};},deleteAsync:async(...args)=>calls.deletes.push(args)},
  setNoteAudioSyncState:async(...args)=>calls.states.push(args),
 });
 const service=new exports.Harness();
 Object.assign(service,{currentKeyEpoch:7,currentVaultGeneration:3,currentTransitionToken:null,reconcileEncryptionState:async()=>false});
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
  assert.equal(JSON.stringify(calls.states[0][2]),JSON.stringify({audio_synced:1,audio_sha256:'f'.repeat(64)}));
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
  audioApi:{getDownloadUrl:async()=>({url:'https://qa.invalid',duration:3,...target})},
  FileSystem:{cacheDirectory:'cache/',downloadAsync:async()=>({status:200}),readAsStringAsync:async()=>stored,deleteAsync:async()=>{}},
  // storeDownloadedAudio decrypts (VAE1 required when asked) and stores file to file;
  // here it stands for the JS fallback: decrypt, hash the plain base64, write.
  AudioService:{
   storeDownloadedAudio:async(uri,scheme,options={})=>{
    assert.equal(uri,'cache/audiodl_n.bin');
    const plain=scheme==='e2ee'?await (async(...args)=>{calls.decrypts.push(args);return decrypt(...args);})(stored,{requireEncrypted:!!options.requireEncrypted}):stored;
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
 assert.equal(JSON.stringify(calls.decrypts[0]),JSON.stringify(['CIPHER',{requireEncrypted:true}]),'only a VAE1 payload is accepted');
 assert.deepEqual(calls.written,['PLAIN']);
 assert.equal(calls.states[0][2].audio_sha256,'h:PLAIN','local hash for the re-upload check');
});
test('an E2EE download that fails its tag (or is not encrypted) writes nothing',async()=>{
 const {service,calls}=download({enc_scheme:'e2ee',sha256:null},'CIPHER',async()=>{throw new Error('Invalid ciphertext');});
 await assert.rejects(service.downloadNoteAudio('own-qa',{id:'n'}),/Invalid ciphertext/);
 assert.deepEqual(calls.written,[]);assert.deepEqual(calls.states,[]);
});
test('a legacy blob with a server hash is still verified against it',async()=>{
 const ok=download({enc_scheme:'e2ee',sha256:'h:PLAIN'},'CIPHER',async()=>'PLAIN');
 await ok.service.downloadNoteAudio('own-qa',{id:'n'});
 assert.equal(ok.calls.decrypts[0][1].requireEncrypted,false);
 assert.equal(ok.calls.written.length,1);
 const bad=download({enc_scheme:'none',sha256:'h:OTHER'},'PLAIN',async()=>{throw new Error('not called');});
 await assert.rejects(bad.service.downloadNoteAudio('own-qa',{id:'n'}),/checksum mismatch/);
 assert.deepEqual(bad.calls.decrypts,[]);assert.deepEqual(bad.calls.deleted,['file:///dl.m4a'],'the stored copy is removed again');assert.deepEqual(bad.calls.states,[]);
});
