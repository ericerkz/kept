const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {startFixture}=require('../test-support/session-fixture.cjs');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
test('protocol v2 catalog replay, ownership, tombstones, v1 compatibility and resumable local imports',async()=>{
 const fixture=await startFixture();let token;let counter=0;
 const credentials={username:'owner',displayName:'Owner',password:'test-password-123'};
 async function request(route,body,method=body?'POST':'GET',status=200,access=token){
  const response=await fetch(fixture.origin+'/api'+route,{method,headers:{...(access?{Authorization:`Bearer ${access}`} : {}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  assert.equal(response.status,status,await response.clone().text());return response.status===204?null:response.json();
 }
 const mutation=(type,syncId,payload,physicalMs=Date.now())=>({type,syncId,payload,operationId:`operation-${++counter}`,lww:{physicalMs,logical:counter,deviceId:'test',operationId:`stamp-${counter}`}});
 const send=async mutations=>(await request('/sync/mutations',{protocolVersion:2,mutations})).results;
 try{
  await request('/setup/admin',credentials,'POST',201);token=(await request('/auth/login',credentials)).token;
  const note=mutation('note.upsert','existing',{noteTitle:'Existing server content',noteBody:'Keep me',labels:[]});
  assert.equal((await send([note]))[0].ok,true);
  const before=await fixture.sql('SELECT * FROM notes WHERE syncId = ?',['existing']);
  const label=mutation('label.upsert','local-label',{id:1,name:'Work'});
  const [created]=await send([label]);assert.equal(created.ok,true);assert.equal(created.operationId,label.operationId);
  assert.deepEqual((await send([label]))[0],created);
  assert.equal((await fixture.sql("SELECT count(*) AS n FROM labels WHERE name = 'Work'"))[0].n,1);
  assert.equal((await send([{...label,payload:{name:'Changed under same receipt'}}]))[0].ok,false);
  const binder=mutation('binder.upsert','binder',{name:'Empty Binder'});assert.equal((await send([binder]))[0].ok,true);
  const aliasA=(await send([mutation('label.upsert','alias-a',{name:'Duplicate'})]))[0];
  const aliasB=(await send([mutation('label.upsert','alias-b',{name:'Duplicate'})]))[0];
  assert.equal(aliasA.id,aliasB.id);
  await send([mutation('label.upsert','alias-b',{name:'Renamed'})]);
  assert.equal((await request('/sync/bootstrap?protocolVersion=2')).labels.filter(item=>['alias-a','alias-b'].includes(item.syncId)).every(item=>item.name==='Renamed'),true);
  await send([mutation('label.delete','alias-a',{})]);
  assert.equal((await request('/sync/bootstrap?protocolVersion=2')).labels.some(item=>['alias-a','alias-b'].includes(item.syncId)),false);
  const boot=await request('/sync/bootstrap?protocolVersion=2');assert.equal(boot.protocolVersion,2);assert.equal(boot.binders.some(item=>item.name==='Empty Binder'),true);
  const old=await request('/sync/changes?cursor=0&limit=500');assert.ok(old.changes.every(change=>['note','reminder','attachment'].includes(change.resourceType)));
  const deleted=mutation('label.delete','local-label',{},Date.now()+1000);assert.equal((await send([deleted]))[0].ok,true);
  assert.equal((await send([mutation('label.upsert','local-label',{name:'Stale'},Date.now()-1000)]))[0].skipped,true);
  await send([mutation('note.delete','deleted-before-created',{},Date.now()+1000)]);
  const staleCreate=(await send([mutation('note.upsert','deleted-before-created',{noteTitle:'Must not resurrect'},Date.now()-1000)]))[0];
  assert.equal(staleCreate.skipped,true);assert.equal(staleCreate.canonical,null);
  const occurredAt=new Date(Date.now()-2*86400000).toISOString();
  const recurring=mutation('reminder.upsert','native-series',{noteSyncId:'existing',dueAtUtc:occurredAt,timezone:'UTC',repeatRule:JSON.stringify({type:'daily'}),status:'pending'});
  const series=(await send([recurring]))[0];assert.equal(series.ok,true);
  const occurrence=mutation('reminder.occurrence','native-series',{occurrenceId:`native-series@${occurredAt}#v1`,occurrenceDueAtUtc:occurredAt,scheduleVersion:1});
  const advanced=(await send([occurrence]))[0];assert.equal(advanced.ok,true);assert.equal(advanced.canonical.scheduleVersion,1,'native progress does not edit the schedule definition');
  assert.ok(Date.parse(advanced.canonical.dueAtUtc)>Date.now());
  assert.deepEqual((await send([occurrence]))[0],advanced);
  // A location reminder goes off on arrival or leaving, at no scheduled time (#273).
  for (const locationTrigger of ['arrive','leave']) {
    const id=`place-${locationTrigger}`,place={noteSyncId:null,dueAtUtc:null,timezone:'UTC',status:'pending',title:'Buy milk',locationName:'Shop',latitude:45.5,longitude:-73.5,radiusMeters:120,locationTrigger};
    assert.equal((await send([mutation('reminder.upsert',id,place)]))[0].ok,true);
    const went=new Date(Date.now()-1000).toISOString(),trigger=(payload={})=>mutation('reminder.occurrence',id,{...place,occurrenceId:`${id}@${went}#v1`,occurrenceDueAtUtc:went,scheduleVersion:1,...payload});
    assert.equal((await send([trigger({occurrenceId:`other@${went}#v1`})]))[0].ok,false,'an occurrence of something else is still refused');
    const fired=(await send([trigger()]))[0];
    assert.equal(fired.ok,true,fired.error);
    assert.equal(fired.canonical.status,'fired');assert.equal(fired.canonical.dueAtUtc,null,'it gains no due date');assert.equal(fired.canonical.scheduleVersion,1);
    assert.equal((await send([trigger()]))[0].ok,true,'reporting it again is harmless');
    // Set again for the next visit: a late report of the last one leaves it alone.
    const again=mutation('reminder.upsert',id,place,Date.now()+60000);assert.equal((await send([again]))[0].canonical.status,'pending');
    assert.equal((await send([trigger()]))[0].canonical.status,'pending');
    // A phone only watches again when the schedule is new: another place,
    // radius or direction, or the same one set again.
    const version=(await send([mutation('reminder.upsert',id,{...place,title:'Buy oat milk'},Date.now()+70000)]))[0].canonical.scheduleVersion;
    assert.equal(version,1,'a new title is not a new schedule');
    for (const [at,change] of [[2,{radiusMeters:500}],[3,{radiusMeters:500,locationTrigger:locationTrigger==='arrive'?'leave':'arrive'}],[4,{latitude:46}],[5,{latitude:46,scheduleVersion:5}]])
      assert.equal((await send([mutation('reminder.upsert',id,{...place,...change},Date.now()+70000+at*1000)]))[0].canonical.scheduleVersion,at,JSON.stringify(change));
    // Set for a date instead: nothing of the place stays behind.
    const dated=(await send([mutation('reminder.upsert',id,{...place,dueAtUtc:'2099-01-01T09:00:00.000Z',locationName:null,latitude:null,longitude:null,radiusMeters:null,scheduleVersion:6},Date.now()+90000)]))[0].canonical;
    assert.deepEqual([dated.scheduleVersion,dated.locationName,dated.latitude,dated.dueAtUtc],[6,null,null,'2099-01-01T09:00:00.000Z']);
    await send([mutation('reminder.upsert',id,{...place,status:'dismissed'},Date.now()+120000)]);
    assert.equal((await send([trigger({scheduleVersion:7,occurrenceId:`${id}@${went}#v7`})]))[0].canonical.status,'dismissed');
  }
  const other=await request('/users',{...credentials,username:'other'},'POST',201);
  const otherToken=(await request('/auth/login',{username:'other',password:credentials.password})).token;
  const denied=await request('/sync/mutations',{protocolVersion:2,mutations:[mutation('note.upsert','existing',{id:before[0].id,noteTitle:'Hacked'})]},'POST',200,otherToken);
  assert.equal(denied.results[0].ok,false);
  const job=await request('/workspace-import',{sourceId:'device',generation:'first'});
  await request(`/workspace-import/${job.id}`,undefined,'GET',404,otherToken);
  const manifest=[];
  async function record(type,value){const key=`record:${type}:${value.syncId}`,payload={type,value},digest=hash(JSON.stringify(payload));await request(`/workspace-import/${job.id}/items`,{key,kind:'record',payload,digest},'PUT');manifest.push({key,digest});}
  await record('label',{id:1,syncId:'source-label',name:'Personal',sortOrder:2});
  await record('binder',{id:2,syncId:'source-binder',name:'Empty imported binder',sortOrder:3});
  const imageSource='/__kept_local_media/migration-photo';
  const imageBytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/C8kAAAAASUVORK5CYII=','base64');
  await record('note',{id:before[0].id,syncId:'source-note',pattern:'travel',noteTitle:'Imported <script>alert(1)</script>',noteBody:`<p>Local</p><div class="kept-checklist-anchor kept-list-first"></div><p>Between lists</p><div class="kept-checklist-anchor kept-list-second"></div><img src="${imageSource}" alt="Photo"><script>alert(1)</script>`,images:[{id:'photo',dataUrl:imageSource,name:'photo.png',placement:'top'}],binder:'Empty imported binder',checkBoxes:[{id:55,listId:'first',data:'item',done:false,indentLevel:2},{id:56,listId:'second',data:'second item',done:true}],isCbox:true,labels:[{id:1,syncId:'source-label',name:'Personal',added:true}],locked:true,lockSalt:'salt',lockHash:'hash'});
  const imageKey=`blob:media:${imageSource}`,imageDigest=hash(imageBytes);
  await request(`/workspace-import/${job.id}/items`,{key:imageKey,kind:'blob',digest:imageDigest,payload:{blobKey:`media:${imageSource}`,size:imageBytes.length,mimeType:'image/png',name:'photo.png'},offset:0,base64:imageBytes.toString('base64')},'PUT');
  manifest.push({key:imageKey,digest:imageDigest});
  await record('reminder',{id:3,syncId:'source-reminder',noteId:before[0].id,dueAtUtc:'2030-01-01T12:00:00Z',timezone:'UTC',title:'Reminder',status:'pending'});
  const bytes=Buffer.from('Portable attachment');const key='blob:attachment:source-file',payload={blobKey:'attachment:source-file',size:bytes.length,mimeType:'text/plain',name:'file.txt'},digest=hash(bytes);
  const chunk={key,kind:'blob',payload,digest,offset:0,base64:bytes.subarray(0,8).toString('base64')};
  await request(`/workspace-import/${job.id}/items`,chunk,'PUT');await request(`/workspace-import/${job.id}/items`,chunk,'PUT');
  assert.equal((await request(`/workspace-import/${job.id}`)).items.find(item=>item.key===key).offset,8);
  manifest.push({key,digest});
  await request(`/workspace-import/${job.id}/finalize`,{items:manifest},'POST',409);
  assert.equal((await fixture.sql("SELECT count(*) AS n FROM notes WHERE noteTitle LIKE 'Imported%'"))[0].n,0);
  await request(`/workspace-import/${job.id}/items`,{...chunk,offset:8,base64:bytes.subarray(8).toString('base64')},'PUT');
  await record('attachment',{id:4,syncId:'source-file',noteId:before[0].id,originalName:'file.txt',fileSize:bytes.length,mimeType:'text/plain'});
  const result=await request(`/workspace-import/${job.id}/finalize`,{items:manifest});assert.equal(result.verified,true);
  assert.deepEqual(await request(`/workspace-import/${job.id}/finalize`,{items:manifest}),result,'lost completion response replays without duplicate notes');
  assert.equal((await fixture.sql('SELECT noteTitle FROM notes WHERE id = ?',[before[0].id]))[0].noteTitle,'Existing server content');
  const imported=await request(`/notes/${result.mappings.notes[before[0].id].id}`);
  assert.equal((await request('/sync/bootstrap?protocolVersion=2')).binders.find(item=>item.name==='Empty imported binder').sortOrder,3,'local-to-server imports preserve binder order');
  assert.equal((await request('/sync/bootstrap?protocolVersion=2')).labels.find(item=>item.name==='Personal').sortOrder,2,'local-to-server imports preserve label order');
  assert.equal(imported.checkBoxes[0].indentLevel,2);assert.equal(imported.checkBoxes[0].listId,'first');assert.equal(imported.checkBoxes[1].listId,'second');assert.match(imported.noteBody,/kept-list-second/);assert.equal(imported.pattern,'travel');assert.equal(imported.locked,true);assert.equal(imported.labels[0].id,result.mappings.labels[1].id);
  assert.equal(imported.noteBody.includes('<script'),false);assert.equal(imported.attachments.length,1);
  const imageUrl=imported.images[0].dataUrl;
  assert.match(imageUrl,/^\/api\/uploads\/images\/import-[a-f0-9]{64}\.png$/);
  assert.equal(imported.noteBody.includes(imageUrl),true);assert.equal(imported.noteBody.includes(imageSource),false);
  const image=await fetch(fixture.origin+imageUrl,{headers:{Authorization:`Bearer ${token}`}});
  assert.equal(image.status,200,'a verified import must expose its image through the authenticated image endpoint');
  assert.equal(image.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()),imageBytes);
  assert.equal((await fetch(fixture.origin+imageUrl)).status,401);
  assert.equal((await fetch(fixture.origin+imageUrl,{headers:{Authorization:`Bearer ${otherToken}`}})).status,404);
  assert.equal((await fixture.sql('SELECT noteId FROM note_images WHERE storedFilename = ?',[imageUrl.split('/').at(-1)]))[0].noteId,imported.id);
  await request(`/notes/${imported.id}/collaborators`,{userIds:[other.id]},'PUT');
  assert.equal((await fetch(fixture.origin+imageUrl,{headers:{Authorization:`Bearer ${otherToken}`}})).status,200);
  // Earlier imports left the image unlinked because the filename was rejected.
  await fixture.sql('UPDATE note_images SET noteId = NULL WHERE storedFilename = ?',[imageUrl.split('/').at(-1)]);
  assert.equal((await fetch(fixture.origin+imageUrl,{headers:{Authorization:`Bearer ${token}`}})).status,200,'existing imported files are readable without re-importing');
  for (const filename of [`import-${'a'.repeat(63)}.png`,`import-${'g'.repeat(64)}.png`,`import-${'a'.repeat(64)}.svg`]) {
    assert.equal((await fetch(fixture.origin+`/api/uploads/images/${filename}`,{headers:{Authorization:`Bearer ${token}`}})).status,400);
  }
  const file=await fetch(fixture.origin+`/api/attachments/${imported.attachments[0].id}`,{headers:{Authorization:`Bearer ${token}`}});
  assert.equal(file.status,200);assert.equal(await file.text(),bytes.toString());
  assert.equal(other.id>0,true);
  const legacyQueue=Array.from({length:501},()=>({type:'note.upsert',syncId:'existing',payload:{id:before[0].id,noteTitle:'Stale offline edit'},lww:{physicalMs:1,logical:0,deviceId:'legacy',operationId:'legacy-stale'}}));
  const legacyResult=await request('/sync/mutations',{mutations:legacyQueue});
  assert.equal(legacyResult.results.length,501,'1.8 clients can flush an entire offline queue');
  assert.equal(legacyResult.results.every(item=>item.ok&&item.skipped),true);
  assert.equal(legacyResult.protocolVersion,undefined);
  await request('/sync/mutations',{protocolVersion:2,mutations:legacyQueue},'POST',400);
 }finally{await fixture.close();}
});

test('a binder whose name differs from another only in case can still be saved under its own name',async()=>{
 const fixture=await startFixture();let token;let counter=0;
 const credentials={username:'owner',displayName:'Owner',password:'test-password-123'};
 async function request(route,body,method=body?'POST':'GET',status=200){
  const response=await fetch(fixture.origin+'/api'+route,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  assert.equal(response.status,status,await response.clone().text());return response.json();
 }
 const mutation=(type,syncId,payload)=>({type,syncId,payload,operationId:`case-${++counter}`,lww:{physicalMs:Date.now(),logical:counter,deviceId:'test',operationId:`case-stamp-${counter}`}});
 const send=async mutations=>(await request('/sync/mutations',{protocolVersion:2,mutations})).results;
 try{
  await request('/setup/admin',credentials,'POST',201);token=(await request('/auth/login',credentials)).token;
  assert.equal((await send([mutation('binder.upsert','upper',{name:'Toronto Apartments'})]))[0].ok,true);
  // Older servers could create a second binder that differs only in case.
  const [{id:userId}]=await fixture.sql("SELECT id FROM users WHERE username = 'owner'");
  await fixture.sql('INSERT INTO binders(userId,name) VALUES(?,?)',[userId,'Toronto apartments']);
  const lower=(await request('/sync/bootstrap?protocolVersion=2')).binders.find(item=>item.name==='Toronto apartments');
  assert.ok(lower,'the second binder is published');
  const reordered=(await send([mutation('binder.upsert',lower.syncId,{name:'Toronto apartments',sortOrder:3})]))[0];
  assert.equal(reordered.ok,true,reordered.error);assert.equal(reordered.canonical.sortOrder,3);
  assert.equal((await send([mutation('binder.upsert','upper',{name:'Toronto Apartments',sortOrder:1})]))[0].ok,true);
  const clash=(await send([mutation('binder.upsert',lower.syncId,{name:'TORONTO APARTMENTS'})]))[0];
  assert.equal(clash.ok,false);assert.equal(clash.error,'That name is already in use.');
  const renamed=(await send([mutation('binder.upsert',lower.syncId,{name:'Toronto flats'})]))[0];
  assert.equal(renamed.ok,true);assert.equal(renamed.canonical.name,'Toronto flats');
  assert.equal((await send([mutation('binder.upsert','fresh',{name:'toronto apartments'})]))[0].canonical.name,'Toronto Apartments','a new binder with an existing name joins it');
 }finally{await fixture.close();}
});

test('notes saved through the API or MCP join a binder whose name differs only in case',async()=>{
 const fixture=await startFixture();let token;
 const credentials={username:'owner',displayName:'Owner',password:'test-password-123'};
 async function request(route,body,method=body?'POST':'GET',status=200){
  const response=await fetch(fixture.origin+'/api'+route,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  assert.equal(response.status,status,await response.clone().text());return response.status===204?null:response.json();
 }
 const note=(title,binder)=>({noteTitle:title,noteBody:'',labels:[],images:[],checkBoxes:[],isCbox:false,binder});
 try{
  await request('/setup/admin',credentials,'POST',201);token=(await request('/auth/login',credentials)).token;
  const first=await request('/notes',note('First','Toronto Apartments'),'POST',201);
  await request('/sync/bootstrap?protocolVersion=2');
  const created=await request('/notes',note('Second','toronto apartments'),'POST',201);
  assert.equal(created.binder,'Toronto Apartments','a new note joins the existing binder');
  await request(`/notes/${first.id}`,{binder:'TORONTO APARTMENTS'},'PATCH',204);
  const patched=await request(`/notes/${first.id}`);
  assert.equal(patched.binder,'Toronto Apartments','an update joins it too');
  const third=await request('/notes',note('Third',''),'POST',201);
  const moved=await request(`/notes/${third.id}/binder`,{binderName:'toronto Apartments'},'PATCH');
  assert.equal(moved.binder,'Toronto Apartments','and so does moving a note by binder name');
  const binders=(await request('/sync/bootstrap?protocolVersion=2')).binders.filter(item=>item.name.toLowerCase()==='toronto apartments');
  assert.deepEqual(binders.map(item=>item.name),['Toronto Apartments'],'no second binder appears');
  assert.equal((await request('/notes',note('Other','Lisbon'),'POST',201)).binder,'Lisbon','a new name still makes a new binder');
 }finally{await fixture.close();}
});
