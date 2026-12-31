// Real page, generated TIFFs, known spots and drift. Only the optional language service is simulated.
import assert from 'node:assert/strict';
import {launchPage} from '../lib/launch.mjs';
import {encodeMultiFrameTiff16} from '../lib/mini-tiff.mjs';
const {browser,page}=await launchPage({headless:true});
const errors=[],requests=[];
page.setDefaultTimeout(8000);
page.on('pageerror',e=>errors.push(e.message));
page.on('request',req=>{ if(/^https?:/.test(req.url())) requests.push(req.url()); });
page.on('dialog',d=>d.accept());
const ask=async q=>{ await page.fill('#aiQuestion',q); await page.click('#aiSend'); await idle(); };
const idle=()=>page.waitForFunction(()=>!aiJob);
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
    ['Can you move the stage?',/no stage/],['nonsensexyz',/couldn’t find/]
  ]){
    await page.click('#aiClear'); await ask(q); assert.match(await log(),expected);
  }
  await ask('Open segmentation');
  assert(await page.evaluate(()=>$('segBox').open));
  await ask('Set threshold to 99'); assert.match(await log(),/Nothing changed/);
  await ask('Set threshold to 3.5'); assert.equal(await number(),'4');
  await button('Apply 3.5'); assert.equal(await number(),'3.5');
  await button('Undo'); assert.equal(await number(),'4');
  await ask('Set threshold to 5');
  await page.evaluate(()=>{ $('useGpu').checked=false; $('shapeTest').checked=false; });
  await movie([2.4,1.8,1,1.3,1.9]);
  await button('Apply 5'); assert.match(await log(),/settings changed/); assert.equal(await number(),'4');
  await tool('inspect'); assert.match(await log(),/frame 3 \(/);
  await button('Show frame 3'); await idle(); assert.equal(await page.inputValue('#scrubNum'),'3');
  await tool('auto'); assert.match(await log(),/Found 80 localizations/);
  assert.equal(await number(),'3');
  const error=await page.evaluate(()=>Math.max(...lastResult.locs.map(l=>Math.hypot(l.x%24-12,l.y%24-12))));
  assert(error<0.2,'maximum localization error '+error+' px');
  await ask('segment cells'); await button('Apply segmentation'); await idle();
  assert(await page.evaluate(()=>!!segmentedImageLabels));
  console.log('Offline guide, navigation, stale action refusal, reversible settings, 80/80 spots and segmentation passed.');
  const study=await page.evaluate(async()=>{
    const locs=[];
    for(let frame=0;frame<100;frame++) for(let i=0;i<24;i++) locs.push({frame,x:20+8*(i%6),y:20+8*(i/6|0)});
    lastResult={locs,px:100,w:96,h:96,mag:10}; syncButtons();
    const stationary=await aiDriftStudy(new AbortController().signal);
    for(const p of locs){ p.x+=p.frame*.012; p.y+=p.frame*.006; }
    const before=JSON.stringify(locs);
    const result=await aiDriftStudy(new AbortController().signal);
    return {...result,stationary:stationary.window,unchanged:JSON.stringify(locs)===before};
  });
  assert.equal(study.stationary,null,'avoid proposing correction on stationary data');
  assert(study.window && study.unchanged);
  await tool('drift'); await button('Correct x/y · '+study.window+' frames'); await idle();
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
  await page.click('#aiSetup'); await page.selectOption('#aiProvider','local');
  await page.fill('#aiBase','https://example.invalid/v1'); await page.click('#aiList');
  assert.match(await page.innerText('#aiListStatus'),/loopback/);
  await page.fill('#aiBase','http://127.0.0.1:11434/v1'); await page.fill('#aiToken','limited-token');
  await page.click('#aiList'); assert.match(await page.innerText('#aiListStatus'),/Allow requests/);
  assert.deepEqual(requests,[]);
  const calls=[];
  await page.route('http://127.0.0.1:11434/**',async route=>{
    const req=route.request(), headers={'access-control-allow-origin':'*','access-control-allow-headers':'authorization,content-type'};
    if(req.method()==='OPTIONS') return route.fulfill({headers,status:204});
    calls.push({url:req.url(),body:req.postDataJSON(),auth:req.headers().authorization});
    if(req.url().endsWith('/models')) return route.fulfill({headers,json:{data:[{id:'test-model'}]}});
    if(req.postDataJSON().messages.at(-1).content==='Unavailable') return route.fulfill({headers,status:429,body:'limited-token'});
    const reply=JSON.stringify({answer:'<img src=x onerror=alert(1)>',actions:['eval','__proto__','segmentation','stage','localize'],setting:{id:'psf',value:1.6}});
    await route.fulfill({headers,json:{choices:[{message:{content:reply}}]}});
  });
  await page.check('#aiAllow'); await page.click('#aiList');
  await page.waitForFunction(()=>$('aiModel').value==='test-model');
  await page.selectOption('#aiEffort','low'); await page.click('#aiDone');
  await ask('How to choose the PSF?');
  assert.equal(calls.length,2);
  assert.equal(calls[1].auth,'Bearer limited-token');
  assert.equal(calls[1].body.reasoning_effort,'low');
  assert.equal(calls[1].body.model,'test-model');
  assert.doesNotMatch(JSON.stringify(calls[1].body),/private-sample|limited-token|Current summary|localizations ·/);
  assert.equal(await page.locator('#aiLog img, #aiLog [data-ai="eval"], #aiLog [data-ai="stage"]').count(),0);
  assert.match(await log(),/<img src=/); assert.equal(await page.inputValue('#psf'),'1.3');
  await button('Apply 1.6'); assert.equal(await page.inputValue('#psf'),'1.6');
  await button('Localize'); assert.match(await log(),/Ask again for a current suggestion/);
  await ask('Tell me more'); assert.equal(calls.at(-1).body.messages.length,4);
  await page.click('#aiSetup'); await page.check('#aiContext'); await page.click('#aiDone');
  await ask('Current settings'); assert.match(calls.at(-1).body.messages[0].content,/Current summary/);
  assert.equal(calls.at(-1).body.messages.length,2);
  await ask('Unavailable'); assert.match(await log(),/HTTP 429/); assert.doesNotMatch(await log(),/limited-token/);
  assert.equal(await page.inputValue('#aiQuestion'),'Unavailable');
  await page.click('#aiSetup'); await page.fill('#aiBase','http://localhost:1234/v1');
  assert.equal(await page.inputValue('#aiToken'),''); assert.equal(await page.isChecked('#aiAllow'),false);
  assert(!await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage,logHistory,buildSettingsJson(buildConfigFromParams())]).includes('limited-token')));
  await page.click('#aiReset'); await page.setViewportSize({width:375,height:720});
  await ask('Open segmentation'); assert(await page.isHidden('#assistant'));
  assert(await page.evaluate(()=>!document.body.classList.contains('side-hidden')));
  await page.click('#sideToggle'); await page.click('#assistantBtn');
  assert(await page.evaluate(()=>$('assistant').scrollWidth<innerWidth+1));
  await page.keyboard.press('Escape'); assert(await page.isHidden('#assistant'));
  assert.deepEqual(errors,[]);
  console.log('Consent, private settings, local transport, model isolation, human approval and mobile layout passed.');
}finally{ await browser.close(); }
