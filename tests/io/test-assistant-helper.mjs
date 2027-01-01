// Local-only provider integration. No developer credentials, sign-in or provider network requests.
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {generateKeyPairSync,sign,createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openAssistantPage,startAssistant} from '../../tools/assistant.mjs';
import {launchPage} from '../lib/launch.mjs';

// Exercise the browser handoff on every test host without launching a real browser with a secret.
{
  const url='http://127.0.0.1:12345/webSMLM.html?launch=test#assistant=private&setup=chatgpt';
  const system={SystemRoot:'C:\\Windows',DISPLAY:':0',PATH:'test'};
  const env={...system,OPENAI_API_KEY:'fake',ANTHROPIC_API_KEY:'fake',OPENROUTER_API_KEY:'fake',
    GEMINI_API_KEY:'fake',GROQ_API_KEY:'fake',deepseek_api_key:'fake'};
  for(const [platform,exe] of [['win32','C:\\Windows\\explorer.exe'],['darwin','/usr/bin/open'],['linux','xdg-open']]){
    const calls=[];
    function launch(program,args,options){
      const child=new EventEmitter();
      child.unref=()=>{};
      calls.push({program,args,options,child});
      return child;
    }
    openAssistantPage(url,{platform,env,launch});
    assert.equal(calls.length,1);
    assert.equal(calls[0].program,exe);
    assert.deepEqual(calls[0].args,[url]);
    assert.deepEqual(calls[0].options.env,system);
    assert(!calls[0].options.shell);
    if(platform==='linux'){
      calls[0].child.emit('error',new Error('no xdg-open'));
      assert.equal(calls[1].program,'gio');
      assert.deepEqual(calls[1].args,['open',url]);
      assert.deepEqual(calls[1].options.env,system);
    }
    calls.at(-1).child.emit('exit',platform==='win32'?1:0);
    assert.equal(calls.length,platform==='linux'?2:1);
  }
  assert.equal(env.OPENAI_API_KEY,'fake');
  console.log('Windows, macOS and Linux browser arguments, fallback and provider key isolation passed.');
}

const folder=mkdtempSync(join(tmpdir(),'websmlm-assistant-'));
const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const issuer='https://auth.openai.com',api='https://api.openai.com/v1',grant='chatgpt.tokens.use.direct';
let auth,mode='',revoked=0,chatCalls=0,providerCalls=0;
const json=v=>Response.json(v);
const encode=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
const client='oaiapp_fixture',fake='test-only-credential';
const hosted={
  openrouter:'https://openrouter.ai/api/v1',
  gemini:'https://generativelanguage.googleapis.com/v1beta/openai',
  groq:'https://api.groq.com/openai/v1',
  deepseek:'https://api.deepseek.com'
};
const env={OPENAI_API_KEY:'test-openai',ANTHROPIC_API_KEY:'test-claude',GEMINI_API_KEY:'test-gemini',
  GROQ_API_KEY:'test-groq',DEEPSEEK_API_KEY:'test-deepseek'};
async function send(url,init){
  providerCalls++;
  url=String(url);
  assert.equal(init.redirect,'error');
  if(url===issuer+'/api/accounts/oauth/token'){
    const p=init.body;
    assert.equal(p.get('client_id'),client);
    assert.equal(p.get('resource'),api);
    assert.equal(p.get('redirect_uri'),auth.get('redirect_uri'));
    assert.equal(createHash('sha256').update(p.get('code_verifier')).digest('base64url'),auth.get('code_challenge'));
    const now=Date.now()/1000;
    const id={nonce:mode==='wrongNonce'?'no':auth.get('nonce'),aud:client,sub:'unique-sub',exp:now+3600,iat:now,iss:issuer,email:'example@example.test'};
    const unsigned=encode({alg:'RS256',kid:'test'})+'.'+encode(id);
    return json({scope:mode==='noPlan'?'openid':grant,expires_in:3600,refresh_token:fake,access_token:fake,
      id_token:unsigned+'.'+sign('RSA-SHA256',Buffer.from(unsigned),privateKey).toString('base64url')});
  }
  if(url===issuer+'/.well-known/jwks.json') return json({keys:[{...publicKey.export({format:'jwk'}),kid:'test'}]});
  if(url===issuer+'/.well-known/openid-configuration') return json({revocation_endpoint:issuer+'/revoke'});
  if(url===issuer+'/revoke'){
    assert.equal(init.body.get('token'),fake); revoked++;
    return new Response('');
  }
  for(const [name,base] of Object.entries(hosted)){
    if(!url.startsWith(base+'/')) continue;
    assert.deepEqual(init.headers.Authorization,'Bearer test-'+name);
    assert(!init.headers['x-api-key'] && !init.headers['X-WebSMLM-Session']);
    if(url===base+'/models'){
      if(name==='openrouter') return json({data:[
        {id:'vendor/model',name:'Example',reasoning:{supported_efforts:['high','low']}},
        {id:'no-effort'}, {id:'all-efforts',reasoning:{supported_efforts:null,mandatory:true}},
        {id:'image-only',architecture:{output_modalities:['image']}}
      ]});
      if(name==='deepseek') return json({data:[{id:'deepseek-test',effort:{supported_levels:['high','max']}}]});
      return json({data:[{id:name+'-test'}]});
    }
    assert.equal(url,base+'/chat/completions');
    const body=JSON.parse(init.body);
    assert.equal(body.model,name==='openrouter'?'vendor/model':name+'-test');
    assert.equal(body.messages.length,2);
    assert.equal(body.messages[1].content,'What is drift correction?');
    assert(!('store' in body));
    if(name==='openrouter'){
      assert.deepEqual(body.reasoning,{effort:'low'});
      assert(!('reasoning_effort' in body));
    }else{
      assert.equal(body.reasoning_effort,name==='deepseek'?'max':undefined);
      assert(!('reasoning' in body));
    }
    chatCalls++;
    return json({choices:[{message:{content:name+' reply'}}]});
  }
  if(url.startsWith('https://api.anthropic.com/v1/')) assert.equal(init.headers['x-api-key'],'test-claude');
  else assert(['Bearer test-openai','Bearer '+fake].includes(init.headers.Authorization));
  if(url.endsWith('/models')){
    if(init.headers.Authorization==='Bearer '+fake)
      return json({models:[{slug:'excluded',visibility:'hidden'},{slug:'example-plan',visibility:'list',display_name:'Example Plan'}]});
    return json({data:[{id:'example-api'}]});
  }
  const body=JSON.parse(init.body);
  if(url===api+'/responses'){
    assert.equal(body.model,'example-plan');
    assert.equal(body.stream,true); assert.equal(body.store,false); assert.equal(body.reasoning.effort,'low');
    assert.match(body.instructions,/webSMLM/);
    const line=type=>'data: '+JSON.stringify({type,delta:'Plan reply'})+'\n\n';
    return new Response(line('response.output_text.delta')+(mode==='cut'?'':line('response.completed')));
  }
  assert.equal(body.model,'example-api');
  chatCalls++;
  if(url===api+'/chat/completions'){
    assert.equal(body.store,false);
    return json({choices:[{message:{content:'API reply'}}]});
  }
  assert.equal(url,'https://api.anthropic.com/v1/messages');
  assert.equal(body.messages[0].role,'user'); assert.match(body.system,/webSMLM/);
  return json({content:[{type:'text',text:'Claude reply'}]});
}
let launches=0;
const {server,link}=await startAssistant({send,env,folder,launchMM:async()=>{launches++;}});
const {browser,page}=await launchPage({headless:true});
const {origin,hash}=new URL(link),session=hash.slice(11);
const plan=(path,body)=>fetch(origin+'/assistant/chatgpt/'+path,{
  method:body?'POST':'GET',headers:{'X-WebSMLM-Session':session,'Content-Type':'application/json'},
  body:body?JSON.stringify(body):undefined
});
const callbacks=async state=>{
  const u=new URL(auth.get('redirect_uri'));
  u.search=new URLSearchParams({client_id:client,code:'synthetic',state});
  return fetch(u);
};
try{
  assert.equal((await fetch(origin+'/assistant/openai/models')).status,403);
  assert.equal((await fetch(origin+'/assistant/openai/models',{headers:{'X-WebSMLM-Session':session,origin:'https://invalid.example'}})).status,403);
  assert.equal((await plan('models')).status,401);
  for(mode of ['wrongNonce','noPlan','']){
    const login=await (await plan('login',{})).json();
    auth=new URL(login.url).searchParams;
    assert.equal(auth.get('client_id'),'dynamic_agent_client');
    assert.equal(auth.get('code_challenge_method'),'S256');
    assert.equal((await callbacks('wrong-state')).status,400);
    const done=await callbacks(auth.get('state'));
    const text=await done.text();
    assert(text.includes('"ok":'+!mode)); assert(!text.includes(fake));
    assert.equal((await callbacks(auth.get('state'))).status,400);
    if(mode) assert.equal((await plan('models')).status,401);
  }
  assert(!readFileSync(join(folder,'accounts.json'),'utf8').includes(fake));
  assert.deepEqual((await (await plan('models')).json()).data,[{id:'example-plan',name:'Example Plan'}]);
  mode='cut';
  assert.equal((await plan('chat/completions',{model:'example-plan',messages:[{role:'system',content:'webSMLM'},{role:'user',content:'hello'}],reasoning_effort:'low'})).status,502);
  mode='';
  page.setDefaultTimeout(7500);
  const beforeLaunch=providerCalls;
  await page.goto(link+'&setup=chatgpt');
  await page.waitForFunction(()=>aiSignedIn);
  assert.equal(await page.inputValue('#aiProvider'),'chatgpt');
  assert(await page.isVisible('#aiAuth') && await page.isHidden('#aiDone'));
  assert(!page.url().includes(session));
  assert.equal(providerCalls,beforeLaunch,'opening the private link should only contact the loopback helper');
  await page.goto('about:blank');
  const fresh=await page.goto(link);
  assert.match(fresh.headers()['cache-control'],/no-store/);
  assert.match(page.url(),/\?launch=[a-f0-9-]+$/);
  await page.reload();
  assert(await page.evaluate(()=>!!aiHelper && aiConfig===null));
  assert(!page.url().includes(session));
  assert(!await page.evaluate(s=>JSON.stringify([localStorage,sessionStorage]).includes(s),session));
  assert.equal((await fetch(origin+'/assistant/micromanager/open',{method:'POST',headers:{origin,'Content-Type':'application/json'},body:'{"action":"open"}'})).status,403);
  assert.equal(launches,0);
  await page.click('#assistantBtn');
  for(let i=0;i<2;i++){
    await page.fill('#aiQuestion','Open Micro-Manager');
    await page.click('#aiSend'); await page.waitForFunction(()=>!aiJob);
    assert.equal(launches,1,await page.innerText('#aiLog'));
  }
  await page.click('#aiClear');
  assert.equal((await fetch(origin+'/assistant/groq/status')).status,403);
  assert.equal((await fetch(origin+'/assistant/constructor/status',{headers:{'X-WebSMLM-Session':session}})).status,404);
  await page.click('#aiSetup'); await page.selectOption('#aiProvider','openrouter');
  await page.waitForFunction(()=>$('aiSetupNote').textContent.includes('Missing OPENROUTER_API_KEY'));
  assert(await page.isHidden('#aiDone') && await page.isHidden('#aiModelFields'));
  assert.equal(providerCalls,beforeLaunch);
  await page.click('#aiReset'); env.OPENROUTER_API_KEY='test-openrouter';
  const cases=[
    ['openai','API reply',/OpenAI/], ['claude','Claude reply',/Anthropic/],
    ['openrouter','openrouter reply',/OpenRouter/], ['gemini','gemini reply',/Google/],
    ['groq','groq reply',/Groq/], ['deepseek','deepseek reply',/DeepSeek/],
    ['chatgpt','Plan reply',/OpenAI/]
  ];
  for(const [provider,reply,recipient] of cases){
    const beforeSetup=providerCalls;
    await page.click('#aiSetup'); await page.selectOption('#aiProvider',provider);
    if(provider==='chatgpt'){
      await page.waitForFunction(()=>aiSignedIn);
      await page.selectOption('#aiEffort','low');
    }
    await page.waitForSelector('#aiAllow');
    assert(!await page.isChecked('#aiAllow') && !await page.isChecked('#aiContext'));
    assert.equal(providerCalls,beforeSetup);
    await page.check('#aiAllow'); await page.click('#aiList');
    await page.waitForFunction(n=>$('aiListStatus').textContent.startsWith(n+' model'),provider==='openrouter'?3:1);
    if(provider==='openrouter'){
      await page.fill('#aiModel','no-effort'); assert(await page.isDisabled('#aiEffort'));
      await page.fill('#aiModel','all-efforts');
      assert(await page.locator('#aiEffort option').filter({hasText:/^none$/}).isDisabled());
      await page.selectOption('#aiEffort','max');
      await page.fill('#aiModel','vendor/model');
      assert.equal(await page.inputValue('#aiEffort'),'');
      assert.deepEqual(await page.locator('#aiEffort option:enabled').allTextContents(),['Model default','low','high']);
      await page.selectOption('#aiEffort','low');
    }
    if(provider==='deepseek') await page.selectOption('#aiEffort','max');
    if(provider==='claude') assert(await page.isDisabled('#aiEffort'));
    assert.equal(providerCalls,beforeSetup+1);
    await page.click('#aiDone');
    assert.match(await page.innerText('#aiPromptInfo'),recipient);
    await page.fill('#aiQuestion','What is drift correction?'); await page.click('#aiSend');
    await page.waitForFunction(()=>!aiJob);
    assert.equal(providerCalls,beforeSetup+2);
    assert((await page.innerText('#aiLog')).includes(reply),await page.innerText('#aiLog'));
    assert(!await page.evaluate(secret=>[document.body.textContent,JSON.stringify(localStorage),JSON.stringify(logHistory)].join('').includes(secret),fake));
  }
  assert.equal(chatCalls,6);
  await page.click('#aiSetup'); await page.click('#aiSignOut'); await page.waitForFunction(()=>!aiSignedIn);
  assert.equal(revoked,1); assert.equal((await plan('models')).status,401);
  const old=auth;
  await page.context().route(issuer+'/**',async route=>{
    auth=new URL(route.request().url()).searchParams;
    const callback=new URL(auth.get('redirect_uri'));
    callback.search=new URLSearchParams({state:auth.get('state'),code:'synthetic'});
    await route.fulfill({status:302,headers:{location:callback.href}});
  });
  await page.click('#aiSetup'); await page.selectOption('#aiProvider','chatgpt');
  await page.waitForFunction(()=>$('aiProfiles').options.length===2);
  assert(await page.isHidden('#aiSetup') && await page.isHidden('#aiDone'));
  assert(await page.isVisible('#aiSignIn') && await page.isHidden('#aiModelFields'));
  assert.match(await page.innerText('#aiPrivacy'),/OpenAI/);
  await page.click('#aiSignIn');
  await page.waitForFunction(()=>aiSignedIn,null,{timeout:8000});
  assert(await page.isHidden('#aiDone') && await page.isVisible('#aiAllow'));
  assert(!await page.isChecked('#aiAllow'));
  await page.click('#aiSignOut'); await page.waitForFunction(()=>!aiSignedIn);
  assert.equal(revoked,2);
  assert.equal(auth.get('client_id'),client);
  assert.equal(auth.get('ext_agent_host_id'),old.get('ext_agent_host_id'));
  assert.equal(auth.has('agent_name_hint'),false);
  console.log('Loopback isolation, simulated ChatGPT sign-in, OpenAI, Claude, OpenRouter, Gemini, Groq and DeepSeek adapters passed.');
}finally{
  await browser.close(); server.close();
  rmSync(join(folder,'accounts.json'),{force:true});
  // Only the freshly created, empty test folder.
  rmdirSync(folder);
}
