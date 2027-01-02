// Real fetch from the file:// app to one ephemeral CORS-enabled compatibility
// endpoint. The server withholds [DONE] until the first delta has reached JS.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {launchPage} from '../lib/launch.mjs';

const requests=[];
const event=(delta,finish=null)=>'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:finish}]})+'\r\n\r\n';
let resume;
const server=createServer(async(req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','null');
  res.setHeader('Access-Control-Allow-Headers','authorization,content-type');
  if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
  let input='';
  for await(const chunk of req)input+=chunk;
  const {model,stream}=JSON.parse(input);
  requests.push({model,stream});
  if(model==='json'){
    res.setHeader('Content-Type','application/json');
    return res.end(JSON.stringify({choices:[{message:{content:'One POST',reasoning:'PRIVATE'}}]}));
  }
  res.setHeader('Content-Type','text/event-stream; charset=utf-8');
  if(model==='stream'){
    res.write(': heartbeat\r\n\r\n'+event({role:'assistant'})+event({reasoning:'PRIVATE',thinking:'PRIVATE',reasoning_content:'PRIVATE'}));
    res.write(event({reasoning_details:[{type:'reasoning.text',text:'PRIVATE'},{type:'reasoning.summary',summary:'Public'}]}));
    const bytes=Buffer.from(event({content:'First 🧪'}));
    const cut=bytes.indexOf(Buffer.from('🧪'))+1;
    res.write(bytes.subarray(0,cut));
    await new Promise(resolve=>setTimeout(resolve,20));
    res.write(bytes.subarray(cut,bytes.length-1));
    await new Promise(resolve=>setTimeout(resolve,20));
    res.write('\n');
    await new Promise(resolve=>{resume=resolve;});
    res.write('data: {"choices":[\ndata: {"delta":{"content":[{"type":"text","text":" next"},{"type":"thinking","text":"PRIVATE"}]}}]}\n\n');
    res.write(event({},'stop')+'data: {"choices":[],"usage":{"completion_tokens":9}}\n\n');
    return res.end('data:[DONE]\n\n');
  }
  res.write(event({content:'{"answer":"Partial","actions":["localize"]}'}));
  if(model==='cancel')return;
  if(model==='broken')return res.end('data: {PRIVATE\n\n');
  if(model==='error')return res.end('event: error\ndata: {"error":"PRIVATE"}\n\n');
  if(model==='length')return res.end(event({},'length')+'data:[DONE]\n\n');
  res.end(event({},'stop')); // transport closed without [DONE]
});
const {page,browser}=await launchPage({headless:true});
const errors=[];
page.on('pageerror',error=>errors.push(error.message));
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  await page.evaluate(port=>{
    const cfg={provider:'compatible',base:'http://127.0.0.1:'+port+'/v1'};
    window.startTest=model=>{
      window.pieces=[];
      window.ctrl=new AbortController();
      window.pending=aiRequest(cfg,'chat/completions',{model,stream:true},ctrl.signal,
        (text,type='text')=>pieces.push({text,type})).then(value=>({value,pieces}),e=>({name:e.name,message:e.message}));
    };
  },server.address().port);
  const start=model=>page.evaluate(m=>startTest(m),model);
  const result=()=>page.evaluate(()=>pending);
  await start('stream');
  await page.waitForFunction(()=>pieces.some(p=>p.text==='First 🧪'));
  resume();
  const streamed=await result();
  assert.equal(streamed.value.choices[0].message.content,'First 🧪 next');
  assert.deepEqual(streamed.pieces,[{text:'',type:'thinking'},{text:'Public',type:'summary'},
    {text:'First 🧪',type:'text'},{text:' next',type:'text'}]);
  assert.doesNotMatch(JSON.stringify(streamed),/PRIVATE/);
  await start('json');
  const json=await result();
  assert.equal(json.value.choices[0].message.content,'One POST');
  assert.doesNotMatch(JSON.stringify(json.pieces),/PRIVATE/);
  for(const name of ['dropped','broken','error','length']){
    await start(name);
    const failed=await result();
    assert.equal(failed.value,undefined);
    assert.match(failed.message,/without a complete answer/);
    assert.doesNotMatch(failed.message,/PRIVATE|localize/);
  }
  await start('cancel');
  await page.waitForFunction(()=>pieces.length);
  await page.evaluate(()=>ctrl.abort());
  assert.equal((await result()).name,'AbortError');
  assert.deepEqual(requests.map(r=>r.model),['stream','json','dropped','broken','error','length','cancel']);
  assert(requests.every(r=>r.stream===true));
  assert.deepEqual(errors,[]);
  console.log('Incremental UTF-8 SSE, summary privacy, single-send JSON fallback, truncation and cancellation passed.');
}finally{
  resume?.();server.closeAllConnections();server.close();
  await browser.close();
}
