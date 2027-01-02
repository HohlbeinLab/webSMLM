// Real page, generated TIFFs, known spots and drift. Only the optional language service is simulated.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {launchPage} from '../lib/launch.mjs';
import {encodeMultiFrameTiff16} from '../lib/mini-tiff.mjs';
const {browser,page}=await launchPage({headless:true});
const errors=[],requests=[];
// Exercise file:// to loopback CORS and bearer authentication with a real, ephemeral HTTP listener.
const calls=[];
const local=createServer(async (req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','null');
  res.setHeader('Access-Control-Allow-Headers','authorization,content-type');
  if(req.method==='OPTIONS'){ res.writeHead(204); return res.end(); }
  if(req.headers.authorization!=='Bearer limited-token'){ res.writeHead(401); return res.end(); }
  let raw='';
  for await(const part of req) raw+=part;
  const body=raw?JSON.parse(raw):null;
  calls.push({url:req.url,body,auth:req.headers.authorization,referrer:req.headers.referer});
  res.setHeader('Content-Type','application/json');
  if(req.url==='/v1/models') return res.end(JSON.stringify({data:[{id:'test-model'}]}));
  if(req.url!=='/v1/chat/completions'){ res.writeHead(404); return res.end(); }
  const prompt=body.messages.at(-1).content;
  if((prompt[0]?.text??prompt)==='Unavailable'){ res.writeHead(429); return res.end('limited-token'); }
  const reply=JSON.stringify({answer:'<img src=x onerror=alert(1)>',actions:['eval','__proto__','segmentation','stage','localize','scope','mmLive','openMM'],setting:{id:'psf',value:1.6}});
  res.end(JSON.stringify({choices:[{message:{content:reply}}]}));
});
page.setDefaultTimeout(8000);
page.on('pageerror',e=>errors.push(e.message));
page.on('request',req=>{ if(/^https?:/.test(req.url())) requests.push(req.url()); });
page.on('dialog',d=>d.accept());
const ask=async q=>{ await page.fill('#aiQuestion',q); await page.click('#aiSend'); await idle(); };
const idle=()=>page.waitForFunction(()=>!aiJob,null,{timeout:25000});
const log=()=>page.innerText('#aiLog');
const button=name=>page.locator('#aiLog').getByRole('button',{name,exact:true}).last().click();
const tool=async id=>{ await page.click('#aiHome'); await page.click('#aiWelcome [data-ai="'+id+'"]'); await idle(); };
const number=()=>page.inputValue('#detection_wavelet_thr');
function image(s){
  return Uint16Array.from({length:96*96},(_,i)=>{
    const x=i%24-12,y=(i/96|0)%24-12;
    return 100+i%7+(s?Math.round(350*Math.exp(-(x*x+y*y)/(2*s*s))):0);
  });
}
const file=widths=>({name:'private-sample.tif',mimeType:'image/tiff',buffer:encodeMultiFrameTiff16(widths.map(image),96,96)});
const movie=async widths=>{
  await page.setInputFiles('#file',file(widths));
  await page.waitForFunction(n=>stack?.n===n && !_busy.length,widths.length);
};
const push=async widths=>{
  await page.setInputFiles('#liveStreamChunkInput',file(widths));
  return page.evaluate(()=>window.webSMLM.liveStream.pushChunk());
};
try{
  await page.click('#assistantBtn');
  await tool('tour'); await button('Next →'); await button('Show me');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'pxnm');
  for(const [q,expected] of [
    ['What is FRC?',/reports image resolution/],['PSF width',/width.*0\.8 to 5/],
    ['How to correct drift?',/Correct drift works on localizations/],['What is AIM?',/adaptive intersection maximization/],
    ['How do I segment cells?',/labelled cell mask/],['Which movie formats are supported?',/TIFF.*ND2/i],
    ['Can you move the stage?',/approval for device changes/],['nonsensexyz',/couldn’t find/],
    ['Does my data leave the browser?',/store or forward/],
    ['How do I use Unsloth Studio?',/OpenAI-compatible/],['What is OpenRouter?',/model provider|routes messages|OpenRouter account/i]
  ]){
    await page.click('#aiClear'); await ask(q); assert.match(await log(),expected);
  }
  await ask('Open segmentation');
  assert(await page.evaluate(()=>$('segBox').open));
  await ask('Set threshold to 99'); assert.match(await log(),/Nothing changed/);
  assert.equal(await page.locator('#aiLog .ai-step[data-state=error] summary').innerText(),'Update settings');
  await page.click('#aiClear');
  await ask('Set threshold to 3.5'); assert.equal(await number(),'3.5');
  await button('Undo'); assert.equal(await number(),'4');
  await ask('Set threshold to 5'); await ask('Set threshold to 4');
  await page.evaluate(()=>{ $('useGpu').checked=false; $('shapeTest').checked=false; });
  await movie([2.4,1.8,1,1.3,1.9]);
  await ask('Summarize this movie');
  assert(await page.locator('#aiLog figure canvas').count()>=2,await log());
  await page.locator('#aiLog figure button').last().click(); assert(await page.isVisible('#aiImageDialog canvas'));
  await page.click('#aiImageClose');
  await ask('Show raw frame 2 and the projection');
  assert.match(await log(),/Raw frame 2 \/ 5/);
  assert.match(await page.locator('#aiLog figcaption').last().textContent(),/Data projection/);
  await ask('Estimate readout noise');
  assert.match(await log(),/noise/i);
  await tool('inspect'); assert.match(await log(),/frame 3 \(/);
  await button('Show frame 3'); await idle(); assert.equal(await page.inputValue('#scrubNum'),'3');
  await tool('auto'); assert.match(await log(),/Found 80 localizations/);
  assert.equal(await number(),'3');
  const error=await page.evaluate(()=>Math.max(...lastResult.locs.map(l=>Math.hypot(l.x%24-12,l.y%24-12))));
  assert(error<0.2,'maximum localization error '+error+' px');
  await ask('Track particles'); assert(await page.evaluate(()=>lastSpt?.nTracks>0),await log());
  await ask('Show tracks'); await ask('segment cells');
  assert(await page.evaluate(()=>!!segmentedImageLabels));
  await ask('Show segmentation alone');
  const previews=await page.locator('#aiLog figure').count();
  await page.click('#aiViewsBtn');
  assert(await page.isEnabled('#aiViews [data-ai="mask"]'));
  await page.click('#aiViews [data-ai="panels"]'); await idle();
  assert(await page.isHidden('#aiViews'));assert.equal(await page.locator('#aiLog figure').count(),previews+2);
  assert(await page.locator('#aiLog figure canvas').count()>=5);
  assert.equal(await page.locator('#aiLog .ai-step[data-state=error]').count(),0,await log());
  console.log('Guide, reversible settings, 80/80 spots, tracking, segmentation, embedded images and zoom passed.');
  const study=await page.evaluate(async()=>{
    const locs=[];
    for(let frame=0;frame<100;frame++) for(let i=0;i<24;i++) locs.push({frame,x:20+8*(i%6),y:20+8*(i/6|0)});
    clearTrackState(); lastResult={locs,px:100,w:96,h:96,mag:10}; syncButtons();
    const stationary=await aiDriftStudy(new AbortController().signal);
    for(const p of locs){ p.x+=p.frame*.012; p.y+=p.frame*.006; }
    const before=JSON.stringify(locs);
    const result=await aiDriftStudy(new AbortController().signal);
    return {...result,stationary:stationary.window,unchanged:JSON.stringify(locs)===before};
  });
  assert.equal(study.stationary,null,'avoid proposing correction on stationary data');
  assert(study.window && study.unchanged);
  await tool('drift');
  assert.match(await log(),/held-out points/);
  assert(await page.locator('#aiLog figure').last().evaluate(fig=>fig.textContent.includes('30 nm bins')));
  await ask('Correct drift');
  assert.match(await log(),/AIM corrected x\/y/);
  const residual=await page.evaluate(()=>{
    const points=lastResult.locs.filter((_,i)=>!(i%24));
    return Math.max(...points.map(p=>Math.hypot(p.x-points[0].x,p.y-points[0].y)));
  });
  assert(residual<0.4,'remaining drift '+residual+' px');
  await movie([0,0]); await tool('auto'); assert.match(await log(),/No comparable structure/);
  assert.equal(await page.evaluate(()=>lastResult),null);
  const cancelled=await page.evaluate(async()=>{
    const pending=aiPerform('inspect');
    aiCancel(); await pending;
    return !aiJob && !$('aiSend').disabled;
  });
  assert(cancelled); assert.match(await log(),/Stopped\./);
  await page.evaluate(()=>{ $('detection_wavelet_thr').value='5'; });
  await tool('watch'); await page.check('#aiLiveTune');
  await push([1,1]); assert.match(await page.innerText('#aiMetrics'),/Auto selected k = 3/);
  await push([0]); assert.match(await page.innerText('#aiMetrics'),/Frame 3.*no comparable structure/);
  assert.equal(await number(),'5'); assert.equal(await page.evaluate(()=>liveStreamState.cfg.detection_wavelet_thr),3);
  await page.click('#stopBtn');
  assert.match(await page.innerText('#aiMetrics'),/Stream ended/);
  await page.check('#aiLiveTune'); await push([0]);
  assert.equal(await page.evaluate(()=>liveStreamState.cfg.detection_wavelet_thr),5);
  await page.click('#aiWatchStop'); await page.click('#stopBtn');
  // No real WebSocket is opened. Observe the protocol and the returned measurement, including stale replies.
  await page.evaluate(()=>{
    window.deviceCommands=[];
    const original=window.WebSocket;
    window.restoreSocket=()=>{window.WebSocket=original;};
    window.WebSocket=class extends EventTarget{
      static OPEN=1;
      constructor(url){
        super(); this.url=url; this.readyState=0;
        setTimeout(()=>{this.readyState=1; this.dispatchEvent(new Event('open'));},15);
      }
      send(s){
        if(!s.startsWith('control ')&&!s.startsWith('cancel '))return;
        window.deviceCommands.push(s);
        const [,id,op]=s.split(' ');
        const scope={info:'ok Camera Demo\nZ 10 µm\n\nFilter · Red → Green',z:'ok Z readback 9.5 µm.',zoom:'ok Display 2x',camera:'ok Binning 2',
          preset:'ok Filter green',exposure:'ok Exposure readback 12 ms',optimize:'ok Improved sampled sharpness.'};
        if(op==='optimize')for(let k=0;k<8;k++){
          this.dispatchEvent(new MessageEvent('message',{data:'sample '+id+' 2 2 10 12 0.4 0.8 '+btoa(String.fromCharCode(10,100,50,k))}));
        }
        const reply=scope[op]||(op==='on'?'on':op==='left'?'delta -0.5 0':op==='right'?'refused':null);
        this.dispatchEvent(new MessageEvent('message',{data:'result wrong-id on'}));
        if(reply)setTimeout(()=>this.dispatchEvent(new MessageEvent('message',{data:'result '+id+' '+reply})),25);
      }
      close(){this.readyState=3; this.dispatchEvent(new Event('close'));}
    };
  });
  await page.fill('#aiQuestion','Auto-tune live view'); await page.click('#aiSend'); await idle();
  assert(await page.evaluate(()=>liveStreamState?.active && aiWatching && $('aiLiveTune').checked),await log());
  await push([1,1]);
  assert(await page.isVisible('#aiLog .ai-stream canvas'));
  await ask('Start camera live'); assert.match(await log(),/Camera Live is on/);
  await ask('Move stage left 0.5 µm'); assert.match(await log(),/ΔX -0.5 µm/);
  await ask('Move stage right 1 µm'); assert.match(await log(),/refused/);
  await ask('Move stage left 10.1 µm'); assert.match(await log(),/0.001 to 10/);
  await ask('Do not move stage left 1 µm');
  await ask('Move stage up 2 µm then move stage down 2 µm');
  assert.equal(await page.evaluate(()=>deviceCommands.length),3);
  await page.fill('#aiQuestion','Move stage up 1 µm');await page.click('#aiSend');
  await page.waitForFunction(()=>deviceCommands.length===4);
  await page.click('#aiSend'); await idle();
  const commands=await page.evaluate(()=>deviceCommands);
  assert.match(commands[1],/^control [a-f0-9]{24} left 0\.5$/);
  assert.equal(commands[4],'cancel '+commands[3].split(' ')[1]);
  assert.match(await log(),/Check Micro-Manager for the device state/);
  await page.click('#aiWatchStop');await page.click('#stopBtn');
  // A Synapse-only connection must not replace the movie, begin streaming or send images to a model.
  await page.evaluate(()=>{window.deviceCommands.length=0;});
  await ask('Microscope status');
  assert.match(await log(),/Camera Demo/);
  assert(await page.evaluate(()=>!liveStreamState.active&&!liveStreamWs&&stack.n===2));
  await ask('Move Z -0.5 µm');assert.match(await log(),/Z readback 9.5/);
  await ask('Move X +1 µm');assert.match(await log(),/refused/);
  await ask('Move Z by 0 µm');
  await ask('Move Z -0.1 µm then move X +1 µm');
  await ask('Do not move Z -0.1 µm');
  assert.equal(await page.evaluate(()=>deviceCommands.length),3);
  await ask('Set exposure to 12 ms');
  await ask('Zoom in');
  await ask('Set camera Binning to 2');
  await ask('Use preset Filter = Green');
  await ask('Optimize microscope image');
  assert.match(await log(),/Improved sampled sharpness/);
  const scopeCommands=await page.evaluate(()=>deviceCommands.map(x=>x.slice(33)));
  assert.deepEqual(scopeCommands,['info 0','z -0.5','right 1','exposure 12','zoom in','camera binning=2','preset filter=green','optimize 0.1']);
  const montage=await page.locator('#aiLog figure canvas').last().evaluate(c=>[c.width,c.height]);
  assert.deepEqual(montage,[1200,584]);
  await page.getByText('Frame measurements · 8',{exact:true}).click();
  assert.equal(await page.locator('#aiLog details table tr').count(),9);
  assert.equal(await page.locator('#aiLog details table td').last().textContent(),'80');
  await page.click('#aiLog figure:last-of-type button');
  assert(await page.isVisible('#aiImageDialog canvas'));
  await page.click('#aiImageClose');
  console.log('Synapse status, signed XYZ routing, explicit actions, isolation and capture montage passed.');
  await page.evaluate(()=>{restoreSocket();});
  await page.click('#aiClear');
  await page.evaluate(async()=>{
    const frames=Array.from({length:50},(_,f)=>Uint16Array.from({length:96*96},(_,i)=>
      100+(mix32(i+f*111)%7)-3+Math.round(350*Math.exp(-(((i%96)%24-12)**2+(((i/96)|0)%24-12)**2)/2))));
    await loadFiles([new File(encodeTiff16(frames,96,96).parts,'private-sample.tif')]);
  });
  await ask('Find sites of interest then pair DD + DA then extract time traces');
  assert.match(await log(),/16 sites detected/);
  assert.match(await log(),/4 DD \+ DA pairs/);
  assert.equal(await page.evaluate(()=>smfretTraces?.length),4);
  assert(await page.locator('#aiLog figure canvas').count()>=4);
  await ask('Localize then compute precision');
  assert.match(await log(),/NeNA σ = .* nm/);
  assert.equal(await page.evaluate(()=>lastNena.nPairs),784);
  await ask('Compute FRC');
  assert.match(await log(),/too few for FRC/);
  await ask('Pair spectral localizations');
  assert.match(await log(),/200 spectral pairs/);
  await ask('Estimate gain and offset');
  assert.match(await log(),/photons\/ADU · offset/);
  await ask('Simulate 50 frames uniform3D with fov 64 brightness 500 and background 5');
  assert(await page.evaluate(()=>stack.n===50&&stack.w===64&&paramValue('simulation_structureType')==='uniform3D'&&paramValue('simbg')===5&&paramValue('phot')===500));
  assert.match(await log(),/Simulation ready/);
  await page.click('#aiClear');
  console.log('Simulated bridge, device cancellation, smFRET, NeNA, FRC fallback, spectral pairing, camera estimate and simulation passed.');
  const times=await page.evaluate(()=>{
    const a=Float32Array.from({length:192**2},(_,i)=>100+100*Math.sin(i/50)),cfg=aiDetectionConfig(),t=[];
    for(let i=0;i<110;i++){
      const start=performance.now(); aiFrameSample(a,192,192,cfg,false);
      if(i>=10) t.push(performance.now()-start);
    }
    t.sort((a,b)=>a-b); return [t[49],t[94]];
  });
  console.log('AIM holdout and residual, stream lock and no-signal fallback passed. 192x192 sample median/p95 (ms)',times);
  assert.deepEqual(requests,[]);
  await page.click('#aiSetup');
  assert.equal(await page.inputValue('#aiProvider'),'guide');
  assert.match(await page.innerText('#aiLocalTip'),/Running a local model/);
  const choices=await page.locator('#aiProvider option').evaluateAll(nodes=>nodes.map(el=>el.value));
  assert.deepEqual(choices,['guide','compatible','chatgpt','openrouter']);
  assert.equal(await page.locator('#aiTransfer,#aiCopy,#aiPaste,#aiHelperGuide,#aiStartHelper,#aiDownloadHelper,#aiCommand,#aiCopyCommand,#aiNoNode').count(),0);
  assert(await page.isVisible('#aiBack') && await page.isVisible('#aiUseLocal'));
  assert.equal(await page.locator('#aiUseSocket,#aiSocketURL,#aiSocketConnect').count(),0);
  await page.click('#aiUsePlan');
  assert.equal(await page.inputValue('#aiProvider'),'chatgpt');
  assert(await page.isVisible('#aiPlanSignIn') && await page.isDisabled('#aiDone'));
  await page.click('#aiBack');
  assert.equal(await page.inputValue('#aiQuestion'),'');
  assert.deepEqual(requests,[]);
  await page.click('#aiSetup');
  assert.equal(await page.inputValue('#aiProvider'),'guide');
  await page.click('#aiUseLocal');
  assert.equal(await page.inputValue('#aiProvider'),'compatible');
  for(const [preset,port] of Object.entries({ollama:11434,lmstudio:1234,unsloth:8888,llama:8080,vllm:8000})){
    await page.selectOption('#aiPreset',preset);
    assert.equal(await page.inputValue('#aiBase'),'http://127.0.0.1:'+port+'/v1');
    assert.equal((await page.innerText('#aiEndpointHint')).includes('OLLAMA_NO_CLOUD=1'),preset==='ollama');
    assert.match(await page.innerText('#aiPrivacy'),/Local connection.*127\.0\.0\.1/);
    assert.match(await page.innerText('#aiPrivacy'),/forward requests/);
    assert.equal(await page.inputValue('#aiToken'),'');
    assert(await page.isChecked('#aiContext')&&await page.isChecked('#aiVision'));
    await page.fill('#aiToken','previous'); await page.check('#aiContext');
  }
  await page.selectOption('#aiPreset','custom');
  assert.equal(await page.inputValue('#aiBase'),'');
  assert(await page.isDisabled('#aiList'));
  for(const base of ['http://example.invalid/v1','http://localhost.invalid/v1','file:///tmp/','https://user:pass@gateway.invalid/v1',
      'https://gateway.invalid/v1?q=secret','https://gateway.invalid/v1#token','https://gateway.invalid/v1/chat/completions',
      'https://api.openai.com/v1','https://openrouter.ai/api/v1','https://api.anthropic.com/v1','https://api.groq.com/openai/v1',
      'https://api.deepseek.com','https://generativelanguage.googleapis.com/v1beta/openai/']){
    await page.fill('#aiBase',base);
    assert(await page.isDisabled('#aiList') && await page.isDisabled('#aiToken'),base);
    assert.equal(await page.getAttribute('#aiBase','aria-invalid'),'true');
  }
  for(const host of ['localhost','[::1]','127.0.0.1']){
    await page.fill('#aiBase','http://'+host+':1234/v1');
    assert.match(await page.innerText('#aiPrivacyTitle'),/Local connection/);
  }
  // Opening file:// must not initiate an external sign-in or ask the user for a cloud key.
  await page.selectOption('#aiProvider','openrouter');
  assert(await page.isVisible('#aiDone') && await page.isDisabled('#aiDone'));
  assert(await page.isVisible('#aiBack') && await page.isHidden('#aiSetup'));
  assert(await page.isVisible('#aiRouterSignIn') && await page.isEnabled('#aiRouterSignIn'));
  assert.match(await page.innerText('#aiRouterStatus'),/one-time code/i);
  assert.match(await page.innerText('#aiPrivacy'),/OpenRouter/);
  assert(await page.isHidden('#aiToken') && await page.isHidden('#aiModelFields'));
  assert.equal(await page.locator('#aiAllow').count(),0);
  assert.deepEqual(requests,[]);
  console.log('Offline default, provider disclosures, loopback and HTTPS validation and no automatic requests passed.');
  await page.selectOption('#aiProvider','compatible');
  await new Promise((ok,fail)=>local.once('error',fail).listen(0,'127.0.0.1',ok));
  const host='127.0.0.1:'+local.address().port;
  await page.fill('#aiBase','http://'+host+'/v1'); await page.fill('#aiToken','limited-token');
  await page.uncheck('#aiContext');
  assert.deepEqual(requests,[]);
  await page.click('#aiList');
  await page.waitForFunction(()=>$('aiModel').value==='test-model');
  await page.selectOption('#aiEffort','low'); await page.click('#aiDone');
  assert((await page.innerText('#aiPromptInfo')).includes(host));
  assert.equal(await page.locator('#aiReview').count(),0);
  await ask('Show raw frame 2');
  assert(await page.isVisible('#aiLog figure canvas'));
  await page.fill('#aiQuestion','How to choose the PSF?');
  assert.equal(calls.length,1);
  await page.press('#aiQuestion','Enter'); await idle();
  assert.equal(calls.length,2);
  assert.deepEqual(calls.map(c=>c.url),['/v1/models','/v1/chat/completions']);
  assert(calls.every(c=>!c.referrer));
  assert.equal(calls[1].body.messages.at(-1).content,'How to choose the PSF?');
  assert.equal(calls[1].auth,'Bearer limited-token');
  assert.equal(calls[1].body.reasoning_effort,'low');
  assert.equal(calls[1].body.model,'test-model');
  assert.doesNotMatch(JSON.stringify(calls[1].body),/private-sample|limited-token|Current summary|localizations ·/);
  assert.equal(await page.locator('#aiLog img, #aiLog [data-ai="eval"], #aiLog [data-ai="stage"], #aiLog [data-ai="scope"]').count(),0);
  assert.match(await log(),/<img src=/); assert.equal(await page.inputValue('#psf'),'1.3');
  await button('Apply 1.6'); assert.equal(await page.inputValue('#psf'),'1.6');
  assert.equal(await page.locator('#aiLog [data-ai="localize"]').count(),0);
  // Browsing another provider must not send the draft or disturb the active model's state.
  const history=await page.evaluate(()=>aiHistory);
  assert.equal(history.length,2);
  const beforeEditing=requests.length;
  await page.fill('#aiQuestion','Tell me more');
  for(const exit of ['Back','Escape']){
    await page.click('#aiSetup');
    assert.equal(await page.inputValue('#aiProvider'),'compatible');
    assert.equal(await page.inputValue('#aiToken'),'limited-token');
    assert.equal(await page.inputValue('#aiModel'),'test-model');
    assert.equal(await page.inputValue('#aiEffort'),'low');
    assert(!await page.isChecked('#aiContext'));
    await page.check('#aiContext');
    await page.fill('#aiToken','temporary-token');
    if(exit==='Back'){
      await page.selectOption('#aiProvider','openrouter');
      assert(await page.isDisabled('#aiDone'));
      await page.click('#aiBack');
    }else{
      await page.fill('#aiBase','https://new.example/v1');
      await page.keyboard.press('Escape');
    }
    assert(await page.isVisible('#aiQuestion') && await page.isHidden('#aiSettings'));
    assert.equal(await page.inputValue('#aiQuestion'),'Tell me more');
    assert((await page.innerText('#aiPromptInfo')).includes(host));
    assert.deepEqual(await page.evaluate(()=>aiHistory),history);
    assert.equal(calls.length,2);
    assert.equal(requests.length,beforeEditing);
  }
  await page.click('#aiSend'); await idle();
  assert.equal(calls.at(-1).body.messages.length,4);
  assert.equal(calls.at(-1).auth,'Bearer limited-token');
  assert.equal(calls.at(-1).body.reasoning_effort,'low');
  assert.equal(calls.at(-1).body.model,'test-model');
  assert.doesNotMatch(JSON.stringify(calls.at(-1).body),/Current summary|temporary-token/);
  await page.click('#aiSetup');
  assert.match(await page.innerText('#aiTokenHint'),/issued by your server or gateway/);
  await page.click('#aiSummaryDetails summary');
  await page.waitForFunction(()=>document.querySelector('#aiSummary').textContent.includes('localizations'));
  const preview=await page.innerText('#aiSummary');
  assert(!await page.isChecked('#aiContext'));
  await page.check('#aiContext'); await page.click('#aiDone');
  await ask('Current settings');
  assert(calls.at(-1).body.messages[0].content.includes('Current summary: '+preview));
  assert(calls.at(-1).body.messages[0].content.includes('Analysis snapshot: '));
  assert(calls.at(-1).body.messages.at(-1).content.some(p=>p.type==='image_url'));
  assert.equal(calls.at(-1).body.messages.length,2);
  await ask('Unavailable'); assert.match(await log(),/HTTP 429/); assert.doesNotMatch(await log(),/limited-token/);
  assert.equal(await page.inputValue('#aiQuestion'),'Unavailable');
  await page.fill('#aiQuestion','Gateway test');
  await page.click('#aiSetup');
  await page.fill('#aiToken','changed-token');
  assert(await page.isChecked('#aiContext'));
  await page.uncheck('#aiContext');
  assert.equal(await page.inputValue('#aiModel'),'');
  await page.fill('#aiBase','http://localhost:1234/v1');
  assert.equal(await page.inputValue('#aiToken'),''); assert(await page.isEnabled('#aiList'));
  assert(!await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage,logHistory,buildSettingsJson(buildConfigFromParams())]).includes('limited-token')));
  const gateway=[];
  await page.route('https://gateway.example/**',async route=>{
    const req=route.request(),headers={'access-control-allow-origin':'*','access-control-allow-headers':'authorization,content-type'};
    if(req.method()==='OPTIONS') return route.fulfill({headers,status:204});
    gateway.push({url:req.url(),body:req.postDataJSON(),auth:req.headers().authorization});
    await route.fulfill({headers,json:req.method()==='GET'?{data:[{id:'another'},{id:'gateway-model'}]}:{choices:[{message:{content:'<think>internal</think>**Gateway response**\n\n| Method | Error |\n| --- | ---: |\n| AIM | 2 nm |\n\n$\\frac{\\sigma_x^2}{\\sqrt{N}}$'}}]}});
  });
  await page.fill('#aiBase','https://gateway.example/own/v1/');
  assert.equal(await page.inputValue('#aiPreset'),'custom');
  assert.match(await page.innerText('#aiPrivacyTitle'),/External gateway.*gateway\.example/);
  assert(!await page.isChecked('#aiContext'));
  assert.equal(await page.inputValue('#aiModel'),'');
  assert.equal(gateway.length,0);
  await page.click('#aiList');
  await page.locator('#aiCatalog').waitFor();
  assert.equal(await page.inputValue('#aiModel'),'');
  await page.selectOption('#aiCatalog',{label:'gateway-model'});
  assert.equal(await page.inputValue('#aiModel'),'gateway-model');
  await page.click('#aiDone');
  await idle();
  assert.match(await page.innerText('#aiPromptInfo'),/gateway\.example/);
  assert.equal(gateway[1].body.messages.at(-1).content,'Gateway test');
  assert.equal(await page.locator('#aiLog .ai-md strong').last().textContent(),'Gateway response');
  assert.equal(await page.locator('#aiLog .ai-md table td').last().textContent(),'2 nm');
  assert.equal(await page.locator('#aiLog math mfrac msqrt').count(),1);
  assert.doesNotMatch(await log(),/internal/);
  assert.deepEqual(gateway.map(g=>g.url),['https://gateway.example/own/v1/models','https://gateway.example/own/v1/chat/completions']);
  assert.equal(gateway[1].body.messages.length,2);
  assert.doesNotMatch(JSON.stringify(gateway),/limited-token|Current summary|private-sample|test-model/);
  assert(gateway.every(g=>!g.auth)); assert.match(await log(),/Gateway response/);
  await page.click('#aiSetup');
  await page.click('#aiReset'); await page.setViewportSize({width:375,height:720});
  await ask('Open segmentation'); assert(await page.isHidden('#assistant'));
  assert(await page.evaluate(()=>!document.body.classList.contains('side-hidden')));
  await page.click('#sideToggle'); await page.click('#assistantBtn');
  assert(await page.evaluate(()=>$('assistant').scrollWidth<innerWidth+1));
  await page.keyboard.press('Escape'); assert(await page.isHidden('#assistant'));
  assert.deepEqual(errors,[]);
  console.log('Consent, private settings, local transport, model isolation, direct send, Markdown, MathML and mobile layout passed.');
}finally{ await browser.close(); local.close(); }
