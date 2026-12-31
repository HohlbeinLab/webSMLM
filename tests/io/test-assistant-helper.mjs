// Local-only provider integration. No developer credentials, sign-in or provider network requests.
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startAssistant} from '../../tools/assistant.mjs';
import {launchPage} from '../lib/launch.mjs';

const folder=mkdtempSync(join(tmpdir(),'websmlm-assistant-'));
const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const issuer='https://auth.openai.com',api='https://api.openai.com/v1',grant='chatgpt.tokens.use.direct';
let auth,mode='',revoked=0,chatCalls=0,providerCalls=0;
const json=v=>Response.json(v);
const encode=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
const client='oaiapp_fixture',fake='test-only-credential';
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
const {server,link}=await startAssistant({send,env:{OPENAI_API_KEY:'test-openai',ANTHROPIC_API_KEY:'test-claude'},folder});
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
  await page.goto(link); await page.click('#assistantBtn'); assert(!page.url().includes(session));
  for(const [provider,reply] of [['openai','API reply'],['claude','Claude reply'],['chatgpt','Plan reply']]){
    await page.click('#aiSetup'); await page.selectOption('#aiProvider',provider);
    if(provider==='chatgpt'){
      await page.waitForFunction(()=>aiSignedIn);
      await page.selectOption('#aiEffort','low');
    }
    await page.check('#aiAllow'); await page.click('#aiList');
    await page.waitForFunction(()=>$('aiListStatus').textContent.startsWith('1 model'));
    const callsBeforeReview=providerCalls;
    await page.click('#aiDone'); await page.fill('#aiQuestion','What is drift correction?'); await page.click('#aiSend');
    assert.match(await page.innerText('#aiRecipient'),provider==='claude'?/Anthropic/:/OpenAI/);
    assert.match(await page.innerText('#aiDisclosure'),/store or forward/);
    assert.doesNotMatch(await page.inputValue('#aiReviewText'),/test-only-credential|test-claude|test-openai|Current summary|API reply|Claude reply/);
    await page.click('#aiEdit');
    assert.equal(providerCalls,callsBeforeReview);
    await page.click('#aiSend'); await page.click('#aiConfirm');
    await page.waitForFunction(()=>!aiJob);
    assert.equal(providerCalls,callsBeforeReview+1);
    assert((await page.innerText('#aiLog')).includes(reply),await page.innerText('#aiLog'));
    assert(!await page.evaluate(secret=>[document.body.textContent,JSON.stringify(localStorage),JSON.stringify(logHistory)].join('').includes(secret),fake));
  }
  assert.equal(chatCalls,2);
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
  console.log('Loopback isolation, simulated OAuth and plan permission, streamed reply, OpenAI and Claude API adapters and sign-out passed.');
}finally{
  await browser.close(); server.close();
  rmSync(join(folder,'accounts.json'),{force:true});
  // Only the freshly created, empty test folder.
  rmdirSync(folder);
}
