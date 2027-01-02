// Real TIFF, assistant actions, IndexedDB and downloaded HTML. Only the model is simulated.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {launchPage} from '../lib/launch.mjs';
import {encodeMultiFrameTiff16} from '../lib/mini-tiff.mjs';

const {page,browser}=await launchPage({headless:true});
const first='What is FRC?',second='What is AIM?',followup='How do I interpret the curve?';
const secret='fixture-key-never-persist',base='http://127.0.0.1:45815/v1';
const replies=['**FRC answer** [1] <img src=x onerror=alert(1)><script>window.pwned=1</script>',
  'Independent AIM answer','Continued FRC answer'];
const calls=[],errors=[];
const rows=page.locator('#aiSavedChats>div'), row=title=>rows.filter({hasText:title});
const history=async()=>{
  await page.click('#aiHistoryBtn');
  await row(first).waitFor();
  await row(second).waitFor();
  assert.equal(await rows.count(),2);
};
const open=async title=>{
  await row(title).locator('button').first().click();
  await page.locator('#aiLog').filter({hasText:title}).waitFor();
};
const configure=async()=>{
  await page.click('#aiSetup');
  await page.selectOption('#aiProvider','compatible');
  await page.fill('#aiBase',base);
  await page.fill('#aiToken',secret);
  await page.fill('#aiModel','history-model');
  await page.check('#aiContext');
  await page.check('#aiVision');
  await page.click('#aiDone');
};
const ask=async text=>{
  await page.fill('#aiQuestion',text);
  await page.click('#aiSend');
  await page.waitForFunction(()=>!aiJob);
};
try{
  page.setDefaultTimeout(15000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route(base+'/**',route=>{
    const req=route.request(),headers={'Access-Control-Allow-Origin':'null',
      'Access-Control-Allow-Headers':'authorization,content-type'};
    if(req.method()==='OPTIONS')return route.fulfill({status:204,headers});
    if(req.url()!==base+'/chat/completions'||req.headers().authorization!=='Bearer '+secret)
      return route.fulfill({status:403,headers});
    calls.push(req.postDataJSON().messages);
    return route.fulfill({headers,json:{choices:[{message:{content:replies[calls.length-1]}}]}});
  });
  const frame=Uint16Array.from({length:96*96},(_,i)=>100+i%7+(i===4100?600:0));
  await page.setInputFiles('#file',{name:'history.tif',mimeType:'image/tiff',
    buffer:encodeMultiFrameTiff16([frame,frame],96,96)});
  await page.waitForFunction(()=>stack?.n===2&&!!rawFull&&!_busy.length);
  await page.click('#assistantBtn');
  await configure();
  await ask(first);
  assert.match(await page.innerText('#aiLog'),/FRC answer/);
  await ask('Show raw frame 2');
  await page.locator('#aiLog figure canvas').first().waitFor();
  await page.click('#aiClear');
  await ask(second);
  assert.match(await page.innerText('#aiLog'),/Independent AIM answer/);
  assert.equal(calls.length,2);
  assert.equal(calls[1].length,2,'A new chat must not inherit exchanges');
  await history();
  const [file]=await Promise.all([page.waitForEvent('download'),row(first).getByRole('button',{name:/Export/}).click()]);
  assert.match(file.suggestedFilename(),/\.html$/);
  const html=readFileSync(await file.path(),'utf8');
  assert(!html.includes(secret)&&!html.includes('Independent AIM answer'));
  const report=await browser.newPage();
  await report.route('**/*',route=>{errors.push('External resource in export');return route.abort();});
  await report.setContent(html);
  assert.equal(await report.locator('script,[onerror],[onload],iframe').count(),0);
  assert.match(await report.textContent('body'),/FRC answer.*<img src=x onerror=alert\(1\)>/s);
  assert.match(await report.textContent('body'),/Guide references/);
  assert.match(await report.textContent('body'),/Analysis settings and measurements/);
  assert(await report.locator('figure img').first().evaluate(img=>img.src.startsWith('data:image/png;base64,')&&img.naturalWidth>0));
  await report.close();
  await page.reload();
  await page.click('#assistantBtn');
  await history();
  await open(second);
  assert.doesNotMatch(await page.innerText('#aiLog'),/FRC answer/);
  assert.equal(await page.locator('#aiLog > figure').count(),0,'No raw-frame tool output from the first thread');
  assert(await page.locator('#aiLog details figure img').count()>0,'Keep images sent with this specific question');
  await history();
  await open(first);
  assert.doesNotMatch(await page.innerText('#aiLog'),/Independent AIM answer/);
  await page.locator('#aiLog > figure img').first().click();
  await page.locator('#aiImageDialog[open]').waitFor();
  await page.click('#aiImageClose');
  assert.equal(calls.length,2,'Opening saved chats must be offline');
  const stored=await page.evaluate(async()=>{
    const records=[localStorage,sessionStorage];
    const read=req=>new Promise((ok,fail)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>fail(req.error);});
    for(const {name} of await indexedDB.databases()){
      const db=await read(indexedDB.open(name));
      for(const store of db.objectStoreNames)records.push(await read(db.transaction(store).objectStore(store).getAll()));
      db.close();
    }
    return JSON.stringify(records);
  });
  assert(stored.includes('FRC answer')&&!stored.includes(secret));
  await configure();
  await ask(followup);
  assert.equal(calls.length,3);
  assert.deepEqual(calls[2].map(m=>m.role),['system','user','assistant','user']);
  assert.equal(calls[2][1].content,first);
  assert.match(calls[2][2].content,/FRC answer/);
  assert.match(await page.innerText('#aiLog'),/Continued FRC answer/);
  // The working preview budget must not truncate an experiment archive.
  await page.evaluate(async()=>{
    for(let i=0;i<245;i++)aiSay('Observation '+i);
    await aiArchive.list();
  });
  assert.equal(await page.locator('#aiLog>*').count(),240);
  await history();
  await page.fill('#aiChatSearch','frc');
  assert(!await row(second).isVisible());
  await open(first);
  assert.match(await page.innerText('#aiLog'),/FRC answer[\s\S]*Observation 244/);
  await history();
  page.once('dialog',d=>d.dismiss());
  await row(second).getByRole('button',{name:/Delete/}).click();
  await row(second).waitFor();
  page.once('dialog',d=>d.accept());
  await row(second).getByRole('button',{name:/Delete/}).click();
  await row(second).waitFor({state:'detached'});
  await row(first).waitFor();
  assert.equal((await page.evaluate(()=>aiArchive.list())).length,1);
  assert.deepEqual(errors,[]);
  console.log('Saved chats, isolated reload, offline export, image zoom, credential exclusion and continuation passed.');
}finally{await browser.close();}
