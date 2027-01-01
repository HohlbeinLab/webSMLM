// Simulated static web origin and OAuth server. No user keys, live network or billable requests.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {launchPage,repoRoot} from '../lib/launch.mjs';

const {page,browser}=await launchPage({headless:true});
const fileSite=page.url();
const site='https://websmlm.example/project/webSMLM.html',origin=new URL(site).origin;
const html=readFileSync(join(repoRoot,'webSMLM.html'));
const api='https://openrouter.ai/api/v1',key='test-key-only-never-persist',code='one-use-code';
const context=page.context(), calls=[],errors=[],logins=[];
const cors={'access-control-allow-origin':'*','access-control-allow-headers':'authorization,content-type',
  'access-control-allow-methods':'GET,POST,OPTIONS'};
let rejectExchange=false,expired=false;
try{
  context.setDefaultTimeout(10000);
  context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
  page.on('pageerror',e=>errors.push(e.message));
  await context.route(/^https?:/,async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin===origin&&url.pathname==='/project/webSMLM.html')
      return route.fulfill({contentType:'text/html',body:html});
    if(url.pathname==='/favicon.ico')return route.fulfill({status:204});
    if(url.origin==='https://openrouter.ai'&&url.pathname==='/auth'){
      logins.push({url,referer:request.headers().referer});
      return route.fulfill({contentType:'text/html',body:'<p>Authorization fixture</p>'});
    }
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    const headers=request.headers(),body=request.postDataJSON();
    calls.push({url:url.href,headers,body});
    const reply=(json,status=200)=>route.fulfill({headers:cors,status,json});
    if(url.href===api+'/auth/keys')return rejectExchange?reply({message:key},403):reply({key});
    if(url.href===api+'/models')return reply({data:[{id:'example/model',name:'Example',
      reasoning:{supported_efforts:['low','high']}}]});
    if(url.href===api+'/chat/completions')return expired?reply({message:key},401):
      reply({choices:[{message:{content:'**Hosted reply**'}}]});
    errors.push('Unexpected request to '+url.origin+url.pathname);
    return route.abort();
  });
  await page.goto(site+'?sample=private-fixture#private-fragment');
  await page.click('#assistantBtn');
  await page.fill('#aiQuestion','Explain localization precision');
  await page.click('#aiSetup');
  await page.click('#aiUseRouter');
  assert.match(await page.innerText('#aiSetupNote'),/credits|separately/i);
  assert.match(await page.innerText('#aiPrivacy'),/OpenRouter.*provider/s);
  assert(await page.isDisabled('#aiDone'));
  assert.deepEqual([calls,logins],[[],[]]);

  async function login(manual=false,button='#aiRouterSignIn'){
    const [popup]=await Promise.all([context.waitForEvent('page'),page.click(button)]);
    await popup.waitForURL('https://openrouter.ai/auth?**');
    assert.equal(await popup.evaluate(()=>window.opener),null);
    const params=new URL(popup.url()).searchParams;
    assert.equal(params.get('callback_url'),manual?null:site);
    assert.equal(params.has('state'),!manual);
    assert.equal(await page.isVisible('#aiRouterManual'),manual);
    assert.equal(params.get('expiration'),'1-hour');
    assert.equal(params.get('code_challenge_method'),'S256');
    assert.match(params.get('code_challenge'),/^[a-zA-Z0-9_-]{43}$/);
    assert(!params.has('code_verifier'));
    assert(!popup.url().includes('private'));
    assert.equal(logins.at(-1).referer,undefined);
    return {popup,state:params.get('state'),challenge:params.get('code_challenge')};
  }
  async function approve({popup,state}){
    const closed=popup.waitForEvent('close');
    await popup.evaluate(url=>location.replace(url),site+'?'+new URLSearchParams({state,code}));
    await closed;
  }
  const cancelled=await login();
  await page.click('#aiBack');
  if(!cancelled.popup.isClosed())await approve(cancelled);
  assert.equal(await page.inputValue('#aiQuestion'),'Explain localization precision');
  assert.equal(calls.length,0);
  await page.click('#aiSetup'); await page.click('#aiUseRouter');
  const failed=await login();
  assert.notEqual(failed.state,cancelled.state);
  await approve({...failed,state:cancelled.state});
  assert.equal(calls.length,0,'A stale callback cannot sign in');
  await page.click('#aiRouterSignIn'); // Cancel the unmatched transaction.
  rejectExchange=true;
  await approve(await login());
  await page.locator('#aiRouterStatus').filter({hasText:/failed/}).waitFor();
  assert.equal(calls.length,1);
  assert(!(await page.innerText('#assistant')).includes(key));
  rejectExchange=false;
  const accepted=await login();
  await approve(accepted);
  await page.waitForFunction(()=>document.querySelector('#aiModel').value==='example/model');
  assert.deepEqual(calls.map(c=>c.url),[api+'/auth/keys',api+'/auth/keys',api+'/models']);
  const exchange=calls[1].body;
  assert.equal(exchange.code,code);
  assert.equal(exchange.code_challenge_method,'S256');
  assert.equal(createHash('sha256').update(exchange.code_verifier).digest('base64url'),accepted.challenge);
  assert.equal(calls[1].headers.authorization,undefined);
  assert.equal(calls[2].headers.authorization,'Bearer '+key);
  assert.equal(await page.locator('#aiAllow').count(),0);
  assert.equal(await page.inputValue('#aiQuestion'),'Explain localization precision');
  assert.equal(calls.length,3,'Signing in does not send the draft');
  await page.selectOption('#aiEffort','low');
  await page.click('#aiDone');
  await page.locator('#aiLog strong').filter({hasText:'Hosted reply'}).waitFor();
  assert.equal(calls.length,4);
  assert.equal(calls[3].url,api+'/chat/completions');
  assert.equal(calls[3].headers.authorization,'Bearer '+key);
  assert.equal(calls[3].body.messages.at(-1).content,'Explain localization precision');
  assert.deepEqual(calls[3].body.reasoning,{effort:'low',exclude:true});
  assert(calls.every(c=>!c.headers.referer&&!c.headers.cookie));
  assert(!JSON.stringify(calls[3].body).includes('private-fixture'));
  const visible=await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage,history.state,
    document.documentElement.outerHTML,aiConfig,aiHistory,logHistory,location.href]));
  for(const secret of [key,exchange.code_verifier,accepted.state,code])assert(!visible.includes(secret));
  expired=true;
  await page.fill('#aiQuestion','Explain PSF measurements');
  await page.click('#aiSend');
  await page.locator('#aiLog').filter({hasText:'OpenRouter access expired'}).waitFor();
  assert.equal(await page.inputValue('#aiQuestion'),'Explain PSF measurements');
  assert(!(await page.innerText('#assistant')).includes(key));
  await page.click('#aiSetup'); await page.click('#aiRouterDisconnect');
  assert(await page.evaluate(()=>aiConfig===null));
  await page.click('#aiSetup'); await page.click('#aiUseRouter');
  assert(await page.isVisible('#aiRouterSignIn')&&await page.isDisabled('#aiDone'));
  assert.equal(calls.length,5,'No automatic retry after expiry or disconnect');
  // A file cannot receive a provider redirect. OpenRouter shows a code instead.
  await page.goto(fileSite);
  await page.click('#assistantBtn');
  await page.click('#aiSetup');
  await page.click('#aiUseRouter');
  assert.match(await page.innerText('#aiRouterStatus'),/one-time code/);
  const manual=await login(true);
  await manual.popup.close();
  await page.fill('#aiRouterCode','sk-or-v1-fake-api-key');
  await page.click('#aiRouterVerify');
  assert.match(await page.innerText('#aiRouterStatus'),/API key/);
  assert.equal(await page.inputValue('#aiRouterCode'),'');
  assert.equal(calls.length,5);
  await page.fill('#aiRouterCode','cancelled-code');
  await page.click('#aiRouterSignIn');
  assert(await page.isHidden('#aiRouterManual'));
  assert.equal(await page.inputValue('#aiRouterCode'),'');
  // A blocked pop-up offers a user-activated link with the same challenge.
  await page.evaluate(()=>window.open=()=>null);
  await page.click('#aiRouterSignIn');
  await page.locator('#aiRouterRetry').waitFor();
  assert.match(await page.innerText('#aiRouterStatus'),/blocked/);
  const fallback=await login(true,'#aiRouterRetry');
  assert.notEqual(fallback.challenge,manual.challenge);
  await fallback.popup.close();
  await page.fill('#aiRouterCode','  '+code+'  ');
  await page.press('#aiRouterCode','Enter');
  await page.waitForFunction(()=>document.querySelector('#aiModel').value==='example/model');
  assert.deepEqual(calls.slice(5).map(c=>c.url),[api+'/auth/keys',api+'/models']);
  const local=calls[5].body;
  assert.equal(local.code,code);
  assert.equal(createHash('sha256').update(local.code_verifier).digest('base64url'),fallback.challenge);
  assert.equal(calls[6].headers.authorization,'Bearer '+key);
  assert(await page.isHidden('#aiRouterManual')&&await page.isHidden('#aiRouterRetry'));
  assert.equal(await page.inputValue('#aiRouterCode'),'');
  assert.equal(await page.getAttribute('#aiRouterRetry','href'),null);
  const localVisible=await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage,history.state,
    document.documentElement.outerHTML,aiConfig,aiHistory,logHistory,location.href]));
  for(const secret of [key,local.code_verifier,code,'cancelled-code','sk-or-v1-fake-api-key'])
    assert(!localVisible.includes(secret));
  await page.click('#aiRouterDisconnect');
  assert(await page.isVisible('#aiRouterSignIn'));
  assert.deepEqual(errors,[]);
  console.log('OpenRouter hosted and file sign-in, popup fallback, PKCE, draft privacy and disconnect passed.');
}finally{await browser.close();}
