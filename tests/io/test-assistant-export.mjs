// Download a transcript and reopen the saved HTML in a different page.
import assert from 'node:assert/strict';
import {launchPage} from '../lib/launch.mjs';
const {page,browser}=await launchPage({headless:true});
const errors=[];
page.on('pageerror',error=>errors.push(error.message));
try{
  const attack='</title><script>window.pwned=1</script><img src="https://invalid.example/" onerror="window.pwned=1">';
  const [file]=await Promise.all([
    page.waitForEvent('download'),
    page.evaluate(async attack=>{
      const canvas=document.createElement('canvas');canvas.width=7;canvas.height=9;
      const image=await new Promise(resolve=>canvas.toBlob(resolve));
      const created=Date.now()-4000;
      await aiExportChat({title:attack,created,updated:Date.now()},[
        {kind:'user',text:attack,created},
        {kind:'message',source:'Model',model:'test',markdown:true,text:'## Results\n**Safe** $\\sqrt{x}$\nA | B\n--- | ---\n1 | 2\n[link](https://invalid.example/)\n'+attack,
          references:[{title:'Guide 1',body:'Full reference text '+attack}],analysis:{settings:{pxnm:130},value:attack}},
        {kind:'tool',source:'NeNA',state:'done',text:'Fitted 100 pairs'},
        {kind:'summary',text:'A public summary'},
        {kind:'figure',text:'Camera '+attack,image},
        {kind:'figure',text:'Invalid image',image:new Blob([attack],{type:'image/png'})}
      ]);
    },attack)
  ]);
  assert.match(file.suggestedFilename(),/^webSMLM-chat-\d{4}-\d\d-\d\d\.html$/);
  const chunks=[];
  for await(const b of await file.createReadStream())chunks.push(b);
  const html=Buffer.concat(chunks).toString('utf8');
  const viewer=await browser.newPage();
  viewer.on('pageerror',error=>errors.push(error.message));
  const outbound=[];
  await viewer.route(/^https?:/,route=>{outbound.push(route.request().url());route.abort();});
  await viewer.setContent(html);
  assert.equal(await viewer.title(),attack);
  assert.equal(await viewer.locator('article').count(),6);
  assert.equal(await viewer.locator('script,a,iframe,embed,object,[onerror],form,link').count(),0);
  assert.equal(await viewer.locator('img').count(),1);
  assert.deepEqual(await viewer.locator('img').evaluate(i=>[i.naturalWidth,i.naturalHeight]),[7,9]);
  assert.equal(await viewer.locator('math msqrt').count(),1);
  assert.equal(await viewer.locator('table td').count(),2);
  assert.match(await viewer.locator('details pre').textContent(),/"pxnm": 130/);
  assert.equal(await viewer.locator('details p.plain').textContent(),'Full reference text '+attack);
  assert.match(await viewer.locator('main').textContent(),/Referenced links.*https:\/\/invalid\.example\//s);
  assert.match(await viewer.locator('main').textContent(),/A public summary/);
  assert.equal(await viewer.evaluate(()=>window.pwned),undefined);
  assert.deepEqual(outbound,[]);
  assert.deepEqual(errors,[]);
  console.log('Offline HTML export preserved PNG, math, tables, references and settings with no active content or remote requests.');
}finally{await browser.close();}
