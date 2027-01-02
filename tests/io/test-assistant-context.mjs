// Real TIFF pixels and real analysis functions. No provider, account or camera required.
import assert from 'node:assert/strict';
import {launchPage} from '../lib/launch.mjs';
import {encodeMultiFrameTiff16} from '../lib/mini-tiff.mjs';
const {page,browser}=await launchPage({headless:true});
const errors=[];
page.on('pageerror',e=>errors.push(e.message));
page.on('dialog',d=>d.accept());
const context=()=>page.evaluate(()=>JSON.parse(JSON.stringify(aiAnalysisContext())));
const movie=n=>({
  name:'personal-DO-NOT-SEND.tif',mimeType:'image/tiff',
  buffer:encodeMultiFrameTiff16(Array.from({length:n},(_,f)=>Uint16Array.from({length:96*96},(_,i)=>{
    const x=i%24-12-0.09*Math.sin(f+i%2), y=(i/96|0)%24-12-0.09*Math.cos(3*f);
    return 100+(7*i+11*f)%13+Math.round(400*Math.exp(-(x*x+y*y)/3));
  })),96,96)
});
const load=async n=>{
  await page.setInputFiles('#file',movie(n));
  await page.waitForFunction(n=>stack?.n===n&&!_busy.length,n);
};
try{
  const baseline=await context(), keys=await page.evaluate(()=>Object.keys(PARAMS));
  assert.deepEqual(Object.keys(baseline.settings),keys);
  assert.equal(baseline.movie,null); assert.equal(baseline.frc,null);
  await page.evaluate(()=>{
    $('useGpu').checked=false; $('shapeTest').checked=false;
    $('frametime').value='0.012'; $('memBudgetGB').value='1.5';
    $('simulation_psfZernikeCustom').value=Array.from({length:15},(_,i)=>i).join(',');
    $('segOpacity').value='42'; $('sptMemory').value='2'; $('alexEnabled').checked=true;
    $('calFirst').value='2'; $('calLast').value='9'; $('zmin').value='-120';
    $('detection_DoG_thr').disabled=true; $('detection_DoG_thr').value='5.5';
    paramOverrides.workerBatchMax=18;
  });
  const configured=await context();
  assert.equal(configured.settings.detection_DoG_thr,5.5); assert(configured.disabled.includes('detection_DoG_thr'));
  assert.equal(configured.settings.frametime,0.012); assert.equal(configured.settings.workerBatchMax,18);
  assert.equal(configured.settings.simulation_psfZernikeCustom,'0,1,2,3,4,5,6,7,8,9,10,11,12,13,14');
  assert.equal(configured.settings.segOpacity,42); assert.equal(configured.settings.sptMemory,2);
  assert.equal(configured.settings.alexEnabled,true); assert.equal(configured.controls.calFirst,2);
  assert.equal(configured.controls.calLast,9); assert.equal(configured.controls.zmin,-120);
  assert.equal(configured.compute.ceilingBytes,1.5*1073741824);
  await page.evaluate(()=>{$('alexEnabled').checked=false;});
  await load(24);
  const preview=await page.evaluate(async()=>{
    $('frcLink').checked=false; $('frcSplit').value='random';
    await run();
    const observed=aiAnalysisContext().movie.displayedFrame;
    await showFrame(5);
    return observed;
  });
  assert(preview>=1&&preview<=24);
  const loaded=await context();
  assert.equal(loaded.movie.frames,24); assert.equal(loaded.movie.displayedFrame,6);
  assert.equal(loaded.localization.count,24*16); assert.equal(loaded.localization.run.stages.fit.path,'cpu');
  assert.equal(loaded.localization.run.fitInputs.detection_wavelet_thr,4);
  assert(loaded.compute.components.localizations>0);
  const measured=await page.evaluate(async()=>{
    $('detection_wavelet_thr').value='5';
    await computeNeNA();
    const frc=await computeFRC();
    return {sigma:lastNena?.sigma,res:Number.isFinite(frc?.res)?frc.res:null,block:frc?.blockFrames};
  });
  const quality=await context();
  assert.equal(quality.localization.run.fitInputs.detection_wavelet_thr,4);
  assert.equal(quality.settings.detection_wavelet_thr,5);
  assert(measured.sigma>0); assert.equal(quality.nena.sigma,measured.sigma);
  assert.equal(quality.frc.res??null,measured.res); assert.equal(quality.frc.split,'random');
  assert.equal(quality.frc.blockFrames,measured.block);
  await page.evaluate(async()=>{
    $('driftSeg').value='5'; $('driftMethod').value='aim';
    await correctDrift(); await runSptTrack();
  });
  const changed=await context();
  assert.equal(changed.drift.applied,true); assert.equal(changed.drift.driftMethod,'aim');
  assert.equal(changed.nena,null); assert.equal(changed.frc,null); // stale after moving points
  assert(changed.tracking.nTracks>0); assert.equal(changed.tracking.linkedWith.memory,2);
  await page.evaluate(async()=>{
    await estimateGainOffset();
    $('simulation_psfZernikeCustom').value='DO-NOT-SEND';
    $('aiToken').value='DO-NOT-SEND'; $('liveStreamWsUrl').value='ws://DO-NOT-SEND';
    $('rawTitle').textContent='DO-NOT-SEND'; $('srTitle').textContent='DO-NOT-SEND';
    log('!!! GPU failed: DO-NOT-SEND');
    logHistory.push({type:'term',text:'DO-NOT-SEND'});
  });
  const privateData=await context();
  assert(privateData.camera?.tiles>0);
  assert.equal(privateData.settings.simulation_psfZernikeCustom,null);
  assert(privateData.diagnostics.includes('GPU warning'));
  assert.doesNotMatch(JSON.stringify(privateData),/DO-NOT-SEND|\.tif|ws:\/\//);
  const imported=await page.evaluate(()=>{
    const method=$('segMethod'), old=method.value;
    const option=new Option('DO-NOT-SEND','model:DO-NOT-SEND',false,true);
    method.add(option);
    const cal=cal3d; cal3d={coef:['DO-NOT-SEND'],basis:'DO-NOT-SEND'};
    try {return JSON.stringify(aiAnalysisContext());}
    finally {cal3d=cal;option.remove();method.value=old;}
  });
  assert.doesNotMatch(imported,/DO-NOT-SEND/);
  assert.equal(JSON.parse(imported).settings.segMethod,'model');
  await load(3);
  const fresh=await context();
  assert.equal(fresh.camera,null); assert.equal(fresh.drift,null);
  await page.setInputFiles('#liveStreamChunkInput',movie(4));
  await page.evaluate(async()=>{ await window.webSMLM.liveStream.pushChunk(); });
  const live=await context();
  assert(live.live.active); assert.equal(live.movie.source,'stream');
  assert.equal(live.movie.displayedFrame,4); assert.equal(live.live.displayedDetection.method,live.live.fitInputs.method);
  assert.equal(live.live.frames,4); assert.equal(live.live.retained,4);
  assert.equal(live.live.lastChunk.stages.fit.path,'cpu'); assert(live.live.lastChunk.elapsedMs>0);
  assert(live.compute.components.liveFrames>0);
  assert.doesNotMatch(JSON.stringify(live),/DO-NOT-SEND|\.tif|ws:\/\//);
  const speed=await page.evaluate(()=>{
    const start=performance.now(); let size;
    for(let i=0;i<100;i++) size=JSON.stringify(aiAnalysisContext()).length;
    return {ms:(performance.now()-start)/100,chars:size};
  });
  const beforeReset=await page.evaluate(()=>{
    liveStreamState.aiResults={precision:{through:4,sigma:11,nPairs:52,moves:_posMoves},estimate:{gain:0.31,through:4}};
    const data=aiAnalysisContext();
    pcForgetIndex();data.stalePrecision=aiAnalysisContext().nena;
    clearLiveStreamingLocalizations();
    return data;
  });
  const reset=await context();
  assert.equal(beforeReset.nena.sigma,11); assert.equal(beforeReset.camera.gain,0.31);
  assert.equal(beforeReset.stalePrecision,null);
  assert.equal(reset.camera,null); assert.equal(reset.nena,null); assert.equal(reset.movie.displayedFrame,null);
  assert(speed.chars<24000); assert.deepEqual(errors,[]);
  console.log(keys.length+' parameters, private text isolation, loaded and live context passed. Snapshot + JSON mean '+speed.ms.toFixed(2)+' ms, '+speed.chars+' characters.');
}finally{ await browser.close(); }
