// No live account or external requests. Use a simulated MM protocol or ChatGptBridgeTest --fixture.
import assert from 'node:assert/strict';
import {launchPage,repoRoot} from '../lib/launch.mjs';
import {encodeMultiFrameTiff16} from '../lib/mini-tiff.mjs';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const {browser,page}=await launchPage({headless:true});
const hosted='https://hohlbeinlab.github.io/webSMLM/webSMLM.html';
const port=process.env.WEBSMLM_TEST_CHATGPT_PORT;
const base='ws://127.0.0.1:'+(port||'45678');
const requests=[],errors=[],seen=[],sockets=[];
const status=text=>page.locator('#aiPlanStatus').filter({hasText:text}).waitFor();
const address=value=>page.evaluate(v=>document.getElementById('liveStreamWsUrl').value=v,value);
let mode='legacy',finishFirst;
try{
  page.setDefaultTimeout(15000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route(/^https?:/,route=>{
    if(route.request().url()===hosted)
      return route.fulfill({body:readFileSync(join(repoRoot,'webSMLM.html')),contentType:'text/html'});
    requests.push(route.request().url());
    return route.abort();
  });
  if(port){
    assert(/^\d+$/.test(port));
    await page.context().grantPermissions(['local-network-access'],{origin:new URL(hosted).origin});
  }else await page.routeWebSocket(/^wss?:/,socket=>{
    sockets.push(socket.url());
    socket.onMessage(raw=>{
      const msg=JSON.parse(raw);
      seen.push(msg);
      const send=data=>socket.send(JSON.stringify({id:msg.id,...data}));
      if(mode==='waiting'||msg.op==='cancel')return;
      if(mode==='denied')return send({error:'signin'});
      if(msg.op==='login')send({result:{connected:true,account:'ChatGPT 1'}});
      else if(msg.op==='models')send({result:{data:[{id:'example-model',reasoning:{supported_efforts:['low']}}]}});
      else if(msg.op==='chat'){
        const complete=()=>send({result:{choices:[{message:{content:'**Plugin reply**'}}]}});
        if(!finishFirst){
          send({phase:'thinking'});send({summary:'Checking the frame.'});send({delta:'**Plugin '});
          finishFirst=()=>{send({delta:'reply**'});complete();};
        }else complete();
      }
      else if(msg.op==='logout')send({result:{revoked:true}});
      else errors.push('Unknown command');
    });
    socket.send(JSON.stringify(mode==='legacy'?{cmd:'stop'}:{protocol:'websmlm.chatgpt.v1',pair:'234567',images:mode!=='text',stream:mode!=='text'}));
  });
  await page.goto(hosted);
  await page.click('#assistantBtn');
  await page.fill('#aiQuestion','Explain localization precision');
  await page.click('#aiSetup');
  if(!port){
    for(const bad of ['ws://remote.invalid:8765','ws://user@localhost:8765','ws://localhost:8765?key=test','ws://localhost:8765/v1/responses']){
      await address(bad);
      await page.selectOption('#aiProvider','chatgpt');
      assert(await page.isDisabled('#aiPlanSignIn'));
      await page.selectOption('#aiProvider','guide');
    }
    await address(base);
    await page.click('#aiUsePlan');
    assert.deepEqual(sockets,[]);
    await page.click('#aiPlanSignIn');
    await status(/0\.4\.2/);
    assert.deepEqual(seen,[],'no data sent to older streaming plugins');
    mode='waiting';
    await page.click('#aiPlanSignIn');
    await status('234567');
    await page.click('#aiBack');
    assert.equal(await page.inputValue('#aiQuestion'),'Explain localization precision');
    await page.click('#aiSetup');
    await page.click('#aiUsePlan');
    mode='denied';
    await page.click('#aiPlanSignIn');
    await status(/cancelled/);
    assert(await page.isDisabled('#aiDone'));
    assert.deepEqual(seen.map(m=>m.op),['login','login']);
    mode='ready';
  }else{
    await address(base);
    await page.click('#aiUsePlan');
  }
  assert.match(await page.innerText('#aiPrivacy'),/OpenAI.*plan/);
  assert.match(await page.innerText('#aiPlanAddress'),/127\.0\.0\.1/);
  await page.click('#aiPlanSignIn');
  await page.waitForFunction(()=>document.querySelector('#aiModel').value==='example-model');
  assert(await page.isChecked('#aiContext')&&await page.isChecked('#aiVision'));
  await page.uncheck('#aiContext');
  assert(await page.isDisabled('#aiVision')&&!await page.isChecked('#aiVision'));
  await page.check('#aiContext');
  assert(await page.isEnabled('#aiVision')&&await page.isChecked('#aiVision'));
  assert.equal(await page.evaluate(()=>localStorage.getItem('webSMLM_bridgeURL')),base);
  assert.equal(await page.locator('#aiAllow').count(),0);
  assert(!seen.some(m=>m.op==='chat'));
  assert.equal(await page.inputValue('#aiCatalog'),'example-model');
  await page.selectOption('#aiEffort','low');
  await page.click('#aiDone');
  if(!port){
    await page.locator('#aiLog .ai-reply').filter({hasText:'Plugin'}).waitFor();
    assert.equal(seen.at(-1).body.stream,true);
    assert.equal(await page.getAttribute('#aiSend','aria-label'),'Stop');
    finishFirst();
  }
  await page.locator('#aiLog .ai-thought').filter({hasText:'Checking the frame.'}).first().waitFor();
  await page.locator('#aiLog strong').filter({hasText:'Plugin reply'}).waitFor();
  if(!port){
    assert(sockets.every(url=>url===base+'/synapse/chatgpt'));
    assert.equal(sockets.length,4);
    assert.deepEqual(seen.slice(-3).map(m=>m.op),['login','models','chat']);
    const {body}=seen.at(-1);
    assert.equal(body.messages.at(-1).content,'Explain localization precision');
    assert.equal(body.reasoning_effort,'low');
    assert(!JSON.stringify(seen).includes('access_token'));
  }
  // Send a real rendered frame, larger than the original text-only WebSocket limit.
  let seed=47;
  const frame=Uint16Array.from({length:640*480},()=>((seed=Math.imul(seed,1664525)+1013904223|0)>>>16));
  const count=seen.length;
  await page.setInputFiles('#file',{name:'sample-private.tif',mimeType:'image/tiff',
    buffer:encodeMultiFrameTiff16([frame,frame],640,480)});
  await page.waitForFunction(()=>stack?.n===2&&!!rawFull&&!_busy.length);
  assert.equal(seen.length,count,'loading a movie does not send anything');
  await page.fill('#aiQuestion','What do you see in the current image?');
  await page.click('#aiSend');
  await page.locator('#aiLog strong').filter({hasText:'Plugin reply'}).nth(1).waitFor();
  assert(!await page.evaluate(()=>JSON.stringify(aiHistory).includes('data:image/')));
  if(!port){
    const request=seen.at(-1).body, content=request.messages.at(-1).content;
    assert.match(content[1].image_url.url,/^data:image\/png;base64,/);
    assert(JSON.stringify(request).length>262144);
    assert(!JSON.stringify(request).includes('sample-private'));
    await page.click('#aiSetup');
    await page.uncheck('#aiVision');
    await page.click('#aiDone');
    assert(await page.evaluate(()=>aiConfig.context&&!aiConfig.vision));
    await page.fill('#aiQuestion','Why estimate noise?');
    await page.click('#aiSend');
    await page.locator('#aiLog strong').filter({hasText:'Plugin reply'}).nth(2).waitFor();
    assert(!JSON.stringify(seen.at(-1)).includes('data:image/'));
    mode='waiting';
    await page.fill('#aiQuestion','Explain PSF measurements');
    await page.click('#aiSend');
    await page.click('#aiSend');
    await page.waitForFunction(()=>!aiJob);
    assert.equal(await page.inputValue('#aiQuestion'),'Explain PSF measurements');
    mode='ready';
  }
  await page.click('#aiSetup');
  await page.selectOption('#aiProvider','compatible');
  await page.click('#aiBack');
  assert(await page.evaluate(()=>aiConfig.provider==='chatgpt'));
  await page.click('#aiSetup');
  await page.click('#aiPlanDisconnect');
  await status(/Signed out/);
  assert(await page.evaluate(()=>aiConfig===null&&aiHistory.length===0));
  assert(await page.isDisabled('#aiDone'));
  if(!port){
    assert.deepEqual(seen.slice(-3).map(m=>m.op),['chat','cancel','logout']);
    assert.equal(seen.at(-2).id,seen.at(-3).id);
    const before=sockets.length;
    await page.reload();
    await page.click('#assistantBtn');
    await page.click('#aiSetup');
    await page.click('#aiUsePlan');
    assert.equal(await page.inputValue('#aiBridgeBase'),base);
    assert(!await page.isVisible('#aiJarDownload'));
    assert(await page.isVisible('#aiPlanStart'));
    assert.equal(sockets.length,before,'Restoring a bridge address must never sign in automatically');
    mode='text';
    await page.click('#aiPlanSignIn');
    await page.waitForFunction(()=>document.querySelector('#aiModel').value==='example-model');
    assert(await page.isChecked('#aiContext'));
    assert(!await page.isChecked('#aiVision')&&await page.isDisabled('#aiVision'));
    assert.match(await page.innerText('#aiVisionHint'),/0\.4\.2/);
    await page.click('#aiDone');
    assert(await page.evaluate(()=>aiConfig.context&&!aiConfig.vision));
    await page.click('#aiSetup');
    await page.click('#aiPlanDisconnect');
    await status(/Signed out/);
    assert(await page.isVisible('#aiJarDownload'));
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(requests,[]);
  console.log((port?'Java':'Simulated')+' Micro-Manager ChatGPT sign-in, model list, consent, chat and sign-out passed.');
}finally{await browser.close();}
