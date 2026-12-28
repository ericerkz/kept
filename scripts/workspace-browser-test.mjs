import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {startFixture} from '../test-support/session-fixture.cjs';
const bundle=await build({stdin:{contents:`import {OfflineStoreService} from './src/app/services/offline-store.service';
import {WorkspaceService} from './src/app/services/workspace.service';
import {WorkspaceBackupService} from './src/app/services/workspace-backup.service';
import {NativeWorkspaceService} from './src/app/services/native-workspace.service';
import {TakeoutImportService} from './src/app/services/takeout-import.service';
import {ZipWriter,BlobWriter,BlobReader,TextReader} from '@zip.js/zip.js';
import {BehaviorSubject,Subject} from 'rxjs';
window.testWorkspace={TakeoutImportService,ZipWriter,BlobWriter,BlobReader,TextReader,OfflineStoreService,WorkspaceService,WorkspaceBackupService,NativeWorkspaceService,BehaviorSubject,Subject};`,resolveDir:process.cwd()},bundle:true,format:'iife',platform:'browser',write:false,tsconfigRaw:{compilerOptions:{experimentalDecorators:true,baseUrl:'.'}},plugins:[{name:'angular-test',setup(build){build.onResolve({filter:/^@angular\/core$/},()=>({path:'angular',namespace:'test'}));build.onLoad({filter:/.*/,namespace:'test'},()=>({contents:'export const Injectable=()=>target=>target;'}));}}]});
const fixture=await startFixture();let browser;
try {
 browser=await chromium.launch({headless:true});const context=await browser.newContext({serviceWorkers:'block'});
 const page=await context.newPage();page.setDefaultTimeout(15000);
 if(process.argv.includes('--large-backup')) await (await context.newCDPSession(page)).send('Storage.overrideQuotaForOrigin',{origin:fixture.origin,quotaSize:8*1024**3});
 await page.route('**/__workspace-test',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Workspace regression tests</title>'}));
 await page.goto(fixture.origin+'/__workspace-test');await page.addScriptTag({content:bundle.outputFiles[0].text});
 const result=await page.evaluate(async()=>{
  const {OfflineStoreService,WorkspaceService,WorkspaceBackupService}=window.testWorkspace;
  const store=new OfflineStoreService(),workspaces=new WorkspaceService(store);await workspaces.ready;
  const source=await workspaces.createLocal();
  const native={flush:async()=>{},ready:Promise.resolve()};
  const backups=new WorkspaceBackupService(store,workspaces,native);
  const note=await store.commitMutation(source,'note.upsert','note-portable',{noteTitle:'Portable note',pattern:'travel',noteBody:'<p>Stored <mark class="hl">locally</mark></p><div class="kept-checklist-anchor kept-list-first"></div><p>Between lists</p><div class="kept-checklist-anchor kept-list-second"></div><p>After both</p>',pinned:false,isCbox:true,bgColor:'',bgImage:'',labels:[],checkBoxes:[{id:25,listId:'first',data:'Indented',done:false,indentLevel:2},{id:26,listId:'second',data:'Another list',done:true}],locked:true,lockSalt:'salt',lockHash:'hash'});
  await store.commitMutation(source,'binder.upsert','empty-binder',{name:'Empty binder'});
  await store.commitMutation(source,'attachment.upsert','file-portable',{noteId:note.id,noteSyncId:note.syncId,originalName:'file.txt',mimeType:'text/plain',fileSize:5},{blobs:[{key:'attachment:file-portable',value:new Blob(['bytes'],{type:'text/plain'})}]});
  const directory=await navigator.storage.getDirectory();const handle=await directory.getFileHandle('backup.zip',{create:true});
  let writes=0,maxChunk=0;
  const file=await handle.createWritable();
  await backups.exportToStream(new WritableStream({write:chunk=>{writes++;maxChunk=Math.max(maxChunk,chunk.length);return file.write(chunk);},close:()=>file.close()}));
  const restored=await backups.restoreFromBlob(await handle.getFile());
  const notes=await store.listNotes(restored.partition);
  if(notes[0].syncId!=='note-portable'||notes[0].checkBoxes[0].indentLevel!==2||!notes[0].locked)throw Error('Restore lost note fields');
  if(notes[0].checkBoxes[0].listId!=='first'||notes[0].checkBoxes[1].listId!=='second'||!notes[0].noteBody.includes('Between lists')||!notes[0].noteBody.includes('kept-list-second'))throw Error('Restore lost checklist structure');
  if(notes[0].pattern!=='travel'||!notes[0].noteBody.includes('<mark class="hl">'))throw Error('Restore lost patterns or semantic highlights');
  if(await(await store.getBlob(restored.partition,'attachment:file-portable')).text()!=='bytes')throw Error('Restore lost file');
  if((await store.listResources('binder',restored.partition))[0].name!=='Empty binder')throw Error('Restore lost empty binder');
  const sourceNotes=await store.listNotes(source.partition);
  if(sourceNotes.length!==1)throw Error('Restore modified the source workspace');
  let corruptRejected=false;
  try{await backups.restoreFromBlob(new Blob(['invalid zip']));}catch{corruptRejected=true;}
  if(!corruptRejected||workspaces.local.id!==restored.id)throw Error('Invalid restore changed the active workspace');
  await directory.removeEntry('backup.zip');
  window.keptTestStore=store;window.keptTestWorkspaces=workspaces;window.keptTestBackups=backups;
  return {writes,maxChunk,id:restored.id};
 });
 assert.ok(result.writes>1);assert.ok(result.maxChunk<=1048576);console.log('PASS actual IndexedDB: plain ZIP64 export, staged restore, media, locks, empty binders, invalid archive preservation');
 // Google Keep notes imported on the device are part of its backups (#262).
 await page.evaluate(async()=>{
  const {OfflineStoreService,WorkspaceService,WorkspaceBackupService,TakeoutImportService,ZipWriter,BlobWriter,BlobReader,TextReader}=window.testWorkspace;
  const store=new OfflineStoreService(),workspaces=new WorkspaceService(store);await workspaces.ready;
  const source=await workspaces.createLocal();
  await store.commitMutation(source,'label.upsert','label-mine',{name:'Work',sortOrder:0});
  const zip=new ZipWriter(new BlobWriter('application/zip'),{useWebWorkers:false});
  await zip.add('Takeout/Keep/a.json',new TextReader(JSON.stringify({title:'With photo',textContent:'Hi',labels:[{name:'WORK'},{name:'New'}],attachments:[{filePath:'p.png',mimetype:'image/png'}],createdTimestampUsec:1e15,userEditedTimestampUsec:1e15})));
  await zip.add('Takeout/Keep/broken.json',new TextReader('{'));
  await zip.add('Takeout/Keep/p.png',new BlobReader(new Blob(['pixels'])));
  const takeout=await zip.close();
  const importer=new TakeoutImportService(store,{cacheChanged$:{next(){}}},workspaces);
  const result=await importer.import(takeout);
  if(result.imported!==1||result.errors!==1)throw Error('Unexpected import result '+JSON.stringify(result));
  const labels=await store.listResources('label',source.partition);
  if(labels.length!==2||labels.find(label=>label.name==='New').sortOrder!==1)throw Error('Labels were not matched to the ones already here');
  const chunks=[];const backups=new WorkspaceBackupService(store,workspaces,{flush:async()=>{},ready:Promise.resolve()});
  await backups.exportToStream(new WritableStream({write:chunk=>{chunks.push(chunk.slice());}}));
  const restored=await backups.restoreFromBlob(new Blob(chunks));
  const [note]=await store.listNotes(restored.partition);
  if(note.noteTitle!=='With photo'||await(await store.getBlob(restored.partition,'media:'+note.images[0].dataUrl)).text()!=='pixels')throw Error('A backup lost an imported note');
  let message='';try{await backups.restoreFromBlob(takeout);}catch(error){message=error.message;}
  if(!/Takeout/.test(message)&&!/takeout/.test(message))throw Error('A Takeout ZIP in Restore a backup is not explained: '+message);
  await store.patchWorkspace(restored.id,{status:'frozen'});await workspaces.refresh();
  let refused=false;try{await importer.import(takeout.slice());}catch{refused=true;}
  const again=await store.listNotes(restored.partition);if(again.length!==1)throw Error('An import changed a paused library');
 });
 console.log('PASS Google Keep import on the device: labels, photo, backup and restore, and a Takeout ZIP chosen as a backup');
 const nativeResult=await page.evaluate(async()=>{
  const {NativeWorkspaceService,BehaviorSubject,Subject}=window.testWorkspace;
  const store=window.keptTestStore,workspaces=window.keptTestWorkspaces;
  const workspace=await workspaces.createLocal();
  const note=await store.commitMutation(workspace,'note.upsert','widget-note',{noteTitle:'Widget',checkBoxes:[{id:1,listId:'first',data:'keep',done:false},{id:2,listId:'second',data:'other list',done:false}],labels:[]});
  const access=new Subject(),changed=new Subject();
  const auth={accessChanges$:access,isLocal:true,workspace:workspaces};
  const sync={partition:workspace.partition,cacheChanged$:changed,workspace:()=>store.getWorkspace(workspace.id),commit:(type,id,payload,options)=>store.commitMutation(workspace,type,id,payload,options)};
  const native=new NativeWorkspaceService(auth,sync,store,{run:fn=>fn()});
  const actions=[{actionId:'widget-checked',workspaceId:workspace.id,generation:workspace.generation,sequence:1,kind:'checklist.set',targetSyncId:'widget-note',payload:{checkboxId:1,done:true}}];
  let failAcknowledgement=true,quarantined=0;
  native.plugin={activateWorkspace:async()=>{},listActions:async()=>({actions:[...actions]}),acknowledgeActions:async()=>{if(failAcknowledgement){failAcknowledgement=false;throw Error('Simulated crash before acknowledgement');}actions.shift();},quarantineActions:async()=>{quarantined++;actions.shift();},publishSnapshot:async()=>{}};
  native.capabilities$.next({version:1,durableActions:true,workspaceSnapshots:true});
  try{await native.flush();}catch{}
  if(!await store.hasReceipt(workspace.partition,'widget-checked'))throw Error('Receipt was not committed');
  const revision=(await store.getWorkspace(workspace.id)).revision;
  await native.flush();
  if((await store.getWorkspace(workspace.id)).revision!==revision)throw Error('Native replay changed the note twice');
  if(!(await store.listNotes(workspace.partition))[0].checkBoxes[0].done)throw Error('Widget set action was lost');
  const checked=(await store.listNotes(workspace.partition))[0];
  if(checked.checkBoxes[0].listId!=='first'||checked.checkBoxes[1].listId!=='second'||checked.checkBoxes[1].done)throw Error('Widget tick changed another list or lost membership');
  if(quarantined)throw Error('Acknowledgement transport failure was incorrectly quarantined');
  actions.push({actionId:'obsolete',workspaceId:workspace.id,generation:'old-generation',sequence:2,kind:'note.delete',targetSyncId:'widget-note',payload:{}});
  await native.flush();
  if((await store.listNotes(workspace.partition)).length!==1 || quarantined!==1)throw Error('Obsolete native action affected a current note');
  return {revision};
 });
 console.log('PASS native bridge: crash after commit/before acknowledgement replays once; obsolete-generation actions are quarantined');
 if(process.argv.includes('--large-backup')){
  const large=await page.evaluate(async()=>{
   const store=window.keptTestStore,workspaces=window.keptTestWorkspaces,backups=window.keptTestBackups;
   const source=await workspaces.createLocal();
   const note=await store.commitMutation(source,'note.upsert','large-note',{noteTitle:'Large backup',labels:[],images:[]});
   const chunk=new Blob([new Uint8Array(24*1024*1024)],{type:'application/octet-stream'});
   for(let i=0;i<45;i++)await store.commitMutation(source,'attachment.upsert',`large-${i}`,{noteId:note.id,noteSyncId:note.syncId,originalName:`file-${i}.zip`,fileSize:chunk.size,mimeType:'application/zip'},{blobs:[{key:`attachment:large-${i}`,value:chunk}]});
   const directory=await navigator.storage.getDirectory(),handle=await directory.getFileHandle('large.zip',{create:true}),file=await handle.createWritable();
   let maxChunk=0,total=0;const start=performance.now();
   await backups.exportToStream(new WritableStream({write:bytes=>{maxChunk=Math.max(maxChunk,bytes.length);total+=bytes.length;return file.write(bytes);},close:()=>file.close()}));
   const restored=await backups.restoreFromBlob(await handle.getFile());
   const count=(await store.listResources('attachment',restored.partition)).length;
   await directory.removeEntry('large.zip');return{total,maxChunk,count,seconds:Math.round((performance.now()-start)/1000)};
  });
  assert.ok(large.total>1024**3);assert.ok(large.maxChunk<=1048576);assert.equal(large.count,45);console.log('PASS >1 GiB streamed backup and staged restore',large);
 }
 // Open the production application against the selected, real local partition.
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 const api=[];page.on('request',request=>{if(new URL(request.url()).pathname.startsWith('/api/'))api.push(request.url());});
 await page.goto(fixture.origin,{waitUntil:'domcontentloaded'});
 await page.locator('app-notes').waitFor();
 // The permanent "Saved on this device" pill is hidden in local mode; only error states show.
 assert.equal(await page.getByText('Saved on this device',{exact:true}).count(),0);
 await page.locator('app-input .placeholder:visible').click();
 const editor=page.locator('app-input .note-main:visible').last();
 await editor.getByRole('textbox',{name:'Title',exact:true}).fill('Created with no account');
 await editor.locator('.note-body[contenteditable]').fill('No server login or user identity.');
 await editor.getByRole('button',{name:'Close',exact:true}).click();
 await editor.waitFor({state:'hidden'});
 await page.reload({waitUntil:'domcontentloaded'});
 await page.locator('app-notes').getByText('Created with no account',{exact:true}).waitFor();
 assert.deepEqual(api,[],'local mode must not issue Kept API requests');assert.deepEqual(errors,[]);
 console.log('PASS production UI: account-free local note creation and reload, no Kept API requests');
 await context.addInitScript(()=>{window.CapacitorCustomPlatform={name:'android'};});
 await page.goto(fixture.origin+'/settings',{waitUntil:'domcontentloaded'});
 await page.getByRole('heading',{name:'Notes on this device',exact:true}).waitFor();
 assert.equal(await page.getByText('Delete your account',{exact:true}).count(),0);
 assert.equal(await page.getByText('Import from Google Keep',{exact:true}).count(),1,'Keep imports work without a server');
 assert.equal(await page.getByText('Export your Kept data',{exact:true}).count(),0);
 await page.getByRole('button',{name:'Save a complete backup',exact:true}).click();
 await page.getByText('Update the native Kept app to save a complete device backup.',{exact:true}).waitFor();
 console.log('PASS local mobile settings: server-only groups hidden; missing native file capability is gated honestly');
 for (const platform of ['ios','android']) {
   const fresh=await browser.newContext({serviceWorkers:'block'});
   await fresh.addInitScript(name=>{window.CapacitorCustomPlatform={name};localStorage.setItem('kept_notification_permission_prompt_dismissed','1');},platform);
   const first=await fresh.newPage();first.setDefaultTimeout(15000);
   const calls=[];first.on('request',request=>{if(new URL(request.url()).pathname.startsWith('/api/'))calls.push(request.url());});
   await first.goto(fixture.origin,{waitUntil:'domcontentloaded'});
   await first.getByRole('button',{name:'Use on this device',exact:true}).click();
   await first.locator('app-notes').waitFor();
   assert.equal(await first.getByText('Saved on this device',{exact:true}).count(),0);
   assert.deepEqual(calls,[]);console.log(`PASS ${platform} first-install emulation: welcome → device workspace, no account/server request`);
   await fresh.close();
 }
 await context.close();
}finally{await browser?.close();await fixture.close();}
