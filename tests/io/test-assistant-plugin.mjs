// Use a real downloaded JAR and an in-memory File System Access directory. Never touch an installation.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {launchPage,repoRoot} from '../lib/launch.mjs';

const {page,browser}=await launchPage({headless:true});
const expected=readFileSync(join(repoRoot,'tools/micromanager_plugin/webSMLM_Streaming/dist/webSMLM_Streaming.jar'));
const jar='webSMLM_Streaming.jar';
const status=pattern=>page.locator('#aiJarStatus').filter({hasText:pattern}).waitFor();
const install=async()=>{
  if(!await page.isVisible('#aiJarInstall'))await page.click('#aiPlanInstall > summary');
  await page.click('#aiJarInstall');
};
const errors=[],sockets=[];
try{
  page.setDefaultTimeout(10000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.routeWebSocket(/^wss?:/,ws=>{
    sockets.push(ws.url());
    ws.close({code:1011});
  });
  await page.addInitScript(()=>{
    window.saved=new Map();
    window.folder='mmplugins';
    window.showDirectoryPicker=async({mode})=>{
      if(mode!=='readwrite')throw Error('wrong mode');
      if(folder==='blocked')throw new DOMException('Denied','NotAllowedError');
      if(folder==='aborted')throw new DOMException('Aborted','AbortError');
      return {name:folder,keys:()=>saved.keys(),getDirectoryHandle:async()=>{throw Error('Wrong directory');},
        getFileHandle:async(name,options)=>{
          if(!saved.has(name)&&!options?.create)throw new DOMException('Missing','NotFoundError');
          return {
            getFile:async()=>new File([saved.get(name)],name),
            createWritable:async()=>({
              async write(bytes){this.value=bytes;},
              async close(){saved.set(name,this.value);},
              async abort(){}
            })
          };
        }
      };
    };
  });
  await page.reload();
  await page.click('#assistantBtn');
  await page.click('#aiSetup');
  await page.click('#aiUsePlan');
  const [file]=await Promise.all([page.waitForEvent('download'),page.click('#aiJarDownload')]);
  assert.equal(file.suggestedFilename(),jar);
  assert(expected.equals(readFileSync(await file.path())));
  await status(/Download requested/);
  for(const [system,where] of [['windows','Program Files'],['mac','Applications'],['linux','Micro-Manager folder']]){
    await page.selectOption('#aiSystem',system);
    assert((await page.innerText('#aiJarPath')).includes(where));
    assert.match(await page.innerText('#aiJarLaunch'),/ImageJ/);
  }
  for(const [folder,reason] of [['blocked',/could not save/],['aborted',/No folder/],['Downloads',/Choose the mmplugins/]]){
    await page.evaluate(f=>window.folder=f,folder);
    await install(); await status(reason);
    assert.equal(await page.evaluate(()=>saved.size),0);
  }
  await page.evaluate(()=>window.folder='mmplugins');
  await install(); await status(/saved and verified/);
  assert(!await page.isVisible('#aiJarDownload'));
  assert.match(await page.innerText('#aiPlanStart'),/Open Micro-Manager now/);
  assert.equal(await page.innerText('#aiPlanSignIn'),'Connect');
  assert.match(await page.innerText('#aiPlanSetup'),/Plugins → webSMLM Streaming.*Start.*Connect/);
  assert(!await page.isChecked('#liveStreamEnabled'));
  assert(!await page.evaluate(()=>!!liveStreamWs));
  await install(); await status(/already here/);
  await page.evaluate(name=>saved.set(name,new Uint8Array([5,6,7])),jar);
  page.once('dialog',d=>d.dismiss());
  await install(); await status(/cancelled/);
  assert.equal(await page.evaluate(()=>saved.size),1);
  page.once('dialog',d=>d.accept());
  await install(); await status(/saved and verified/);
  assert.equal(await page.evaluate(()=>saved.size),2);
  assert.deepEqual(await page.evaluate(()=>Array.from(new Uint8Array([...saved].find(([name])=>name.endsWith('.bak'))[1]))),[5,6,7]);
  await page.evaluate(()=>document.querySelector('#aiPluginPackage').dataset.sha256='mismatch');
  await install(); await status(/verification failed/);
  assert.deepEqual(sockets,[]);
  await page.click('#aiPlanSignIn');
  await page.locator('#aiPlanStatus[data-error]').waitFor();
  assert.match(await page.innerText('#aiPlanStatus'),/Start|blocked/i);
  assert.equal(sockets.length,1);
  assert(await page.isVisible('#aiJarDownload'));
  assert.deepEqual(errors,[]);
  console.log('Verified standalone JAR download, OS guide, install, update, backup, permissions, integrity and connection failure.');
}finally{await browser.close();}
