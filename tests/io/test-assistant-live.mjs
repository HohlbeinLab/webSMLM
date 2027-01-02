// Real TIFF chunks, localization and simulation. No microscope, remote service or model.
import assert from 'node:assert/strict';
import {launchPage} from '../lib/launch.mjs';
import {encodeMultiFrameTiff16} from '../lib/mini-tiff.mjs';

const {page,browser}=await launchPage({headless:true});
const errors=[],requests=[];
page.on('pageerror',err=>errors.push(err.message));
page.on('request',req=>requests.push(req.url()));
page.on('dialog',d=>d.accept());
page.setDefaultTimeout(15000);
const ask=async text=>{
  await page.fill('#aiQuestion',text);
  await page.click('#aiSend');
  await page.waitForFunction(()=>!aiJob);
  return page.innerText('#aiLog');
};
const frame=f=>Uint16Array.from({length:96*96},(_,i)=>{
  const x=i%24-12-Math.sin(f)*0.12,y=(i/96|0)%24-12-Math.cos(f)*0.08;
  const signal=350*Math.exp(-(x*x+y*y)/2);
  return Math.round(100+signal+(i*11+f*7)%13);
});
const push=async (first,count)=>{
  const frames=Array.from({length:count},(_,i)=>frame(first+i));
  await page.setInputFiles('#liveStreamChunkInput',{name:'chunk.tif',mimeType:'image/tiff',buffer:encodeMultiFrameTiff16(frames,96,96)});
  return page.evaluate(()=>window.webSMLM.liveStream.pushChunk());
};
try{
  await page.click('#assistantBtn');
  await page.evaluate(()=>{
    $('useGpu').checked=false;
    $('shapeTest').checked=false;
    $('frames').value='50';
    $('simulation_seed').value='2512';
    $('simulation_fov').value='48';
    $('simulation_structureType').value='uniform3D';
    $('simulation_psfModel').value='gaussian';
    paramOverrides.simulation_3d=false;
    $('memgb').value='1';
    startLiveStreamingSession();
    window.before={session:liveStreamState,cfg:JSON.stringify(liveStreamState.cfg),epoch:_sessionEpoch,
      stack,groundTruth,groundTruthEvents,groundTruthLocs,simTrueDrift,camera:[paramValue('gain'),paramValue('camoffset')]};
  });
  assert.match(await ask('Summarize this movie'),/Waiting for the first frame/);
  const initial=await ask('simulate a movie');
  assert.match(initial,/Simulated 50 frames/);
  assert.doesNotMatch(initial,/0 × 0 px|Stop the live stream|Interrupted/);
  assert(await page.evaluate(()=>simMovie.stack.n===50&&simMovie.stack.w===48&&simSaved.gt.length>0&&
    !$('simSaveBtn').disabled&&$('simShowBtn').disabled&&liveStreamState.active&&!liveStreamState.frameOffset));
  const chunk=await push(0,20);
  assert.equal(chunk.totalFrames,20);
  assert(chunk.totalLocs>=200,'generated spots must be localized');
  assert(await page.evaluate(()=>!aiWatching&&aiLiveFrame().n===20&&liveStreamState.aiLastChunk.frames===20));
  assert.match(await ask('Show raw frame 9'),/Stream frame 9/);
  assert.match(await ask('Show projection'),/Stream projection · average of 20 frames from 1–20/);
  assert.match(await ask('Check detection'),/Live frames 1–20/);
  assert.match(await ask('Estimate readout noise'),/frame pairs from stream frames 1–20/);
  assert.match(await ask('Compute NeNA'),/NeNA σ =/);
  assert.match(await ask('Compute FRC'),/FRC (resolution|did not cross)/);
  assert.match(await ask('Compare drift'),/Live AIM · through frame 20/);
  assert(await page.evaluate(()=>liveStreamState.aiResults.precision.through===20&&
    liveStreamState.aiResults.quality.through===20&&liveStreamState.aiResults.noise.pairs===8));
  // Hold a real simulation just before publication while another real chunk arrives.
  await page.evaluate(()=>{
    liveStreamState.followLive=false;
    liveStreamShowRawFrame(4);
    window.previous=simMovie;
    window.started=false;
    const generate=generateSynthetic;
    generateSynthetic=async options=>{
      const st=await generate(options);
      window.started=true;
      await new Promise(resolve=>window.release=resolve);
      generateSynthetic=generate;
      return st;
    };
  });
  await page.fill('#aiQuestion','Simulate 100 frames with fov 64 seed 123');
  await page.click('#aiSend');
  await page.waitForFunction(()=>window.started||!aiJob);
  assert(await page.evaluate(()=>window.started),await page.innerText('#aiLog'));
  const next=await push(20,2);
  assert.equal(next.totalFrames,22);
  assert(await page.evaluate(()=>previous===simMovie&&aiLiveFrame().n===5&&aiLiveFrame().latest===22&&
    aiLiveFrame(22).frame===liveStreamState.rawFrames.at(-1)));
  await page.evaluate(()=>window.release());
  await page.waitForFunction(()=>!aiJob);
  assert(await page.evaluate(()=>simMovie!==previous&&simMovie.stack.n===100&&simMovie.stack.w===64&&
    simSaved.gt===simMovie.groundTruthEvents&&simMovie.stack===simSaved.stack&&simSaved.gt.length>0&&
    before.session===liveStreamState&&liveStreamState.active&&before.cfg===JSON.stringify(liveStreamState.cfg)&&
    before.epoch===_sessionEpoch&&before.stack===stack&&before.groundTruth===groundTruth&&
    before.groundTruthEvents===groundTruthEvents&&before.groundTruthLocs===groundTruthLocs&&
    before.simTrueDrift===simTrueDrift&&lastResult.locs===liveStreamState.allLocs&&
    before.camera[0]===paramValue('gain')&&before.camera[1]===paramValue('camoffset')),await page.innerText('#aiLog'));
  assert.deepEqual(await page.evaluate(()=>[paramValue('frames'),paramValue('simulation_fov'),paramValue('simulation_seed')]),[50,48,2512]);
  // Shrink the history to the minimum to exercise eviction and global numbering.
  await page.evaluate(()=>{
    const s=liveStreamState;
    s.rawFrameCap=1;
    s.rawFrameBaseIdx+=s.rawFrames.splice(0,s.rawFrames.length-1).length;
  });
  await push(22,1);
  assert.match(await ask('Show raw frame 1'),/Retained frames run from 23 to 23/);
  assert.match(await ask('Show raw frame 23'),/Stream frame 23/);
  await page.evaluate(()=>endLiveStreamingSession());
  await page.evaluate(()=>showSimulatedMovie());
  assert(await page.evaluate(()=>stack.n===100&&stack.w===64&&groundTruthEvents===simSaved.gt));
  // PCFO on an independent synthetic photon-transfer series. Variance in ADU² is
  // (mean ADU - 100) / 0.5, with no read noise. Leave camera and ground truth alone.
  await page.evaluate(()=>{
    $('pcfoRnstd').value='0';
    $('cameraExcessNoise').value='1';
    startLiveStreamingSession();
  });
  let seed=127;
  const u=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)+1)/4294967297;
  const series=Array.from({length:32},(_,i)=>{
    const mean=140+12*i,sd=Math.sqrt(2*(mean-100));
    return Uint16Array.from({length:96*96},()=>Math.round(mean+sd*Math.sqrt(-2*Math.log(u()))*Math.cos(2*Math.PI*u())));
  });
  await page.setInputFiles('#liveStreamChunkInput',{name:'gain.tif',mimeType:'image/tiff',buffer:encodeMultiFrameTiff16(series,96,96)});
  await page.evaluate(()=>window.webSMLM.liveStream.pushChunk());
  const estimateLog=await ask('Estimate gain and offset');
  const estimate=await page.evaluate(()=>liveStreamState.aiResults?.estimate);
  assert(estimate&&estimate.through===32&&Math.abs(estimate.gain-0.5)<0.04&&Math.abs(estimate.offset-100)<8,estimateLog);
  assert(await page.evaluate(()=>liveStreamState.active&&groundTruthEvents===simSaved.gt&&
    paramValue('gain')===simMovie.camera.gain&&paramValue('camoffset')===simMovie.camera.camoffset));
  // The model tool uses the same scoped presets as the UI. Its result has numbers
  // for a follow-up turn without returning an image stack or changing the sidebar.
  const result=await page.evaluate(async()=>{
    const plan=aiParsePlan({actions:['demo'],settings:[
      {id:'simulation_densityPreset',value:'low'},{id:'simulation_realism',value:'min'},
      {id:'simulation_structureType',value:'shell'},{id:'simulation_3d',value:true}
    ]});
    const original=buildConfigFromParams();
    await aiRunPlan(plan,new AbortController().signal);
    return {...plan[0].result,same:JSON.stringify(buildConfigFromParams())===JSON.stringify(original),
      depthContext:aiAnalysisContext().simulation.savedMovie.depth,
      bg:simSaved.gt._theory.bg.flat,stillLive:liveStreamState.active&&liveStreamState.frameOffset===32};
  });
  assert(result.same&&result.stillLive&&result.separate&&result.threeD&&result.structure==='shell'&&
    result.density===0.05&&result.bg===0&&result.frames===50,JSON.stringify(result));
  assert.deepEqual(result.depthContext,result.depth);
  assert(result.depth.structureHalfRangeNm>0&&result.depth.psfModel==='gaussian'&&result.depth.widthFitHalfRangeNm===null);
  // A cancelled analysis must not publish the pending movie or stop the stream.
  assert(await page.evaluate(async()=>{
    const keep=simMovie;
    const controller=new AbortController();
    const pending=aiLiveSimulation(controller.signal,{});
    controller.abort();
    try{await pending;return false;}catch{
      return simMovie===keep&&simSaved===keep.saved&&liveStreamState.active&&liveStreamState.frameOffset===32;
    }
  }));
  assert.match(await ask('Simulate 100000000 frames'),/memory budget/);
  assert(await page.evaluate(()=>liveStreamState.active&&simMovie.stack.n===50&&liveStreamState.frameOffset===32));
  assert.deepEqual(errors,[]);
  assert.deepEqual(requests.filter(url=>/^https?:/.test(url)),[]);
  console.log('Live simulation, concurrent ingestion, stream diagnostics, raw frame positions and post-stream restoration passed.');
}finally{
  await browser.close();
}
