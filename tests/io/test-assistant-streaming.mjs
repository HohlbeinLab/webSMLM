// Real fetch/Response body, decoder, cancellation and local analysis. The provider
// controls each SSE write so partial rendering can be checked before completion.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {launchPage} from '../lib/launch.mjs';
import {encodeMultiFrameTiff16} from '../lib/mini-tiff.mjs';

const {page,browser}=await launchPage({headless:true});
page.setDefaultTimeout(10000);
const errors=[],requests=[];
page.on('pageerror',e=>errors.push(e.message));
const server=createServer(async(req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','null');
  res.setHeader('Access-Control-Allow-Headers','content-type,authorization');
  res.setHeader('Access-Control-Allow-Private-Network','true');
  if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
  if(req.url!=='/v1/chat/completions'){res.writeHead(404);return res.end();}
  let body='';
  for await(const part of req)body+=part;
  const call={body:JSON.parse(body),res,closed:false};
  res.on('close',()=>{call.closed=true;});
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache'});
  res.write(': keep-alive\r\n\r\n');
  requests.push(call);
});
const event=delta=>Buffer.from('data: '+JSON.stringify({choices:[{index:0,delta}]})+'\r\n\r\n');
const emit=(call,content)=>call.res.write(event({content}));
const finish=call=>call.res.end('data: [DONE]\r\n\r\n');
const log=()=>page.innerText('#aiLog');
const sendButton=page.locator('#aiSend');
async function checkButton(name){
  assert(await sendButton.isVisible()&&await sendButton.isEnabled(),name+' must be usable');
  assert.equal(await sendButton.and(page.getByRole('button',{name,exact:true})).count(),1);
  assert(await sendButton.evaluate(b=>b===window.initialSend),'same button throughout the request');
}
async function request(index,question){
  if(question){
    await page.fill('#aiQuestion',question);
    await sendButton.click();
  }
  for(let i=0;i<500&&!requests[index];i++)await delay(15);
  assert(requests[index],await log());
  assert.equal(requests[index].body.stream,true);
  await checkButton('Stop');
  return requests[index];
}
async function idle(){
  await page.waitForFunction(()=>!aiJob);
  await checkButton('Send');
  assert.deepEqual(await page.evaluate(()=>window.leaks),[]);
  assert.doesNotMatch(await page.textContent('#aiLog'),/Guide sources/i);
}
const visible=text=>page.waitForFunction(s=>$('aiLog').innerText.includes(s),text);
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  await page.click('#assistantBtn');
  await page.click('#aiSetup');await page.click('#aiUseLocal');
  await page.fill('#aiBase','http://127.0.0.1:'+server.address().port+'/v1');
  await page.fill('#aiModel','local-stream');
  const auto=page.locator('#aiSettings #aiAuto');
  assert(await auto.isVisible()&&await auto.isChecked(),'automatic analysis starts enabled in settings');
  await page.uncheck('#aiVision');await page.click('#aiDone');
  assert(await auto.isHidden());
  const pixels=Uint16Array.from({length:64*64},(_,i)=>100+i%10);
  await page.setInputFiles('#file',{name:'sample.tif',mimeType:'image/tiff',buffer:encodeMultiFrameTiff16([pixels],64,64)});
  await page.waitForFunction(()=>stack?.n===1&&!_busy.length&&!scrubBusy);
  await page.evaluate(()=>{
    window.initialSend=$('aiSend');
    window.leaks=[];
    // Detect even content which appeared for one update, then disappeared on completion.
    const unsafe=/PRIVATE_TRACE|HIDDEN_PLAN|<\/?(?:thi$|think(?:ing)?>|reasoning>)|"(?:answer|actions|settings)"\s*:|Guide sources/i;
    new MutationObserver(records=>{
      for(const r of records){
        const parts=[r.oldValue,...Array.from(r.addedNodes,node=>node.textContent),r.target.textContent];
        for(const text of parts)if(text&&unsafe.test(text))window.leaks.push(text.slice(-200));
      }
    }).observe($('aiLog'),{subtree:true,childList:true,characterData:true,characterDataOldValue:true});
  });
  await checkButton('Send');
  const first=await request(0,'What does the PSF width tell me about these pixels?');
  first.res.write(event({role:'assistant',reasoning_content:'PRIVATE_TRACE',reasoning:'PRIVATE_TRACE',reasoning_details:[
    {type:'reasoning.text',text:'PRIVATE_TRACE'},{type:'reasoning.summary',summary:'Checking the displayed frame.'}
  ]}));
  await visible('Checking the displayed frame.');
  assert.equal(await page.innerText('#aiLog .ai-thought'),'Checking the displayed frame.');
  emit(first,'<thi');await delay(60);
  emit(first,'nk>PRIVATE_TRACE');await delay(60);
  emit(first,'</thi');emit(first,'nk>');
  const answer=event({content:'First result Δ'});
  const cut=answer.indexOf('Δ')+1;
  first.res.write(answer.subarray(0,cut));await delay(50);
  first.res.write(answer.subarray(cut,-1));await delay(40);
  first.res.write(answer.subarray(-1)); // final CRLF split between reads
  await visible('First result Δ');
  assert(!first.res.writableEnded,'partial text must precede the end of the response');
  await checkButton('Stop');
  emit(first,' with **units**.');finish(first);await idle();
  assert.match(await log(),/First result Δ with units\./);
  assert.equal((await log()).split('First result Δ').length,2,'no duplicate final response');
  assert(await auto.isChecked(),'sending did not reset the preference');

  const interrupted=await request(1,'Tell me more about my reconstruction.');
  emit(interrupted,'Halfway through this reply');
  await visible('Halfway through this reply');
  await sendButton.click();await idle();
  for(let i=0;i<150&&!interrupted.closed;i++)await delay(10);
  assert(interrupted.closed&&!interrupted.res.writableEnded,'Stop must abort the network stream');
  assert(await auto.isChecked());

  const original=await page.inputValue('#psf');
  const invalid=await request(2,'Tune my image safely.');
  emit(invalid,'```json\n{"answer":"Checking.","settings":[{"id":"psf","value":2}],');
  await delay(80);
  emit(invalid,'"actions":["HIDDEN_PLAN"]}\n```');finish(invalid);await idle();
  assert.equal(await page.inputValue('#psf'),original,'invalid action invalidates the whole plan');
  assert.match(await log(),/unsupported action/i);

  const truncated=await request(3,'Tune my sample from its raw data.');
  emit(truncated,'{"answer":"Measuring.","settings":[{"id":"psf","value":2}]}');
  truncated.res.end();await idle();
  assert.equal(await page.inputValue('#psf'),original,'a complete-looking plan requires a completed stream');
  assert.match(await log(),/stream ended|incomplete answer/i);

  const tools=await request(4,'Optimize my image using pixel measurements and tune the PSF.');
  emit(tools,'{"answer":"Measuring.","settings":[{"id":"psf","value":1.4}],');
  await delay(80);
  assert.equal(await page.inputValue('#psf'),original,'partial plan must not execute');
  emit(tools,'"actions":[{"id":"frameData","frame":1,"roi":[0,0,2,2]},"raw"]}');
  await delay(80);
  assert.equal(await page.inputValue('#psf'),original,'no execution before [DONE]');
  finish(tools);
  const final=await request(5);
  assert.equal(await page.inputValue('#psf'),'1.4');
  assert.match(final.body.messages[0].content,/"rowMajor":\[100,101,104,105\]/);
  const summaries=await page.locator('#aiLog .ai-step[data-state=done] summary').allInnerTexts();
  const labels=await page.evaluate(()=>[AI_ACTIONS.frameData,AI_ACTIONS.raw]);
  const steps=labels.map(label=>summaries.findIndex(s=>s.includes(label)));
  assert(steps[0]>=0&&steps[1]>steps[0],JSON.stringify(summaries));
  assert(steps.every(i=>summaries[i].length<120),'tool summaries should fit on a short line');
  emit(final,'Measurement finished.');await visible('Measurement finished.');
  finish(final);await idle();
  assert(await auto.isChecked());
  assert.doesNotMatch(JSON.stringify(requests.slice(1).map(r=>r.body.messages.slice(1))),
    /PRIVATE_TRACE|HIDDEN_PLAN|Halfway through this reply|Checking the displayed frame/);

  await page.click('#aiSetup');assert(await auto.isChecked());
  await auto.uncheck();await page.click('#aiDone');
  const review=await request(6,'Tune the PSF for this sample.');
  emit(review,'{"answer":"Proposed adjustment.","settings":[{"id":"psf","value":1.6}]}');
  finish(review);await idle();
  assert.equal(await page.inputValue('#psf'),'1.4');
  assert(await page.getByRole('button',{name:'Run plan',exact:true}).isVisible());
  await page.click('#aiSetup');assert(!await auto.isChecked());
  await page.reload();await page.click('#assistantBtn');await page.click('#aiSetup');await page.click('#aiUseLocal');
  assert(!await auto.isChecked(),'review preference remains off across reloads');
  await auto.check();await page.click('#aiBack');await page.click('#aiSetup');await page.click('#aiUseLocal');
  assert(!await auto.isChecked(),'Back discards unsaved preference changes');
  assert.equal(requests.length,7);
  assert.deepEqual(errors,[]);
  console.log('SSE partial text, same-button cancellation, hidden reasoning, validated tools, feedback and persistent review preference passed.');
}finally{
  server.closeAllConnections();
  server.close();
  await browser.close();
}
