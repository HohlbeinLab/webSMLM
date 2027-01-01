#!/usr/bin/env node
// Optional single-user loopback companion for webSMLM. No npm dependencies.
// Never serve arbitrary files, forward arbitrary requests or expose provider credentials to HTML.
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {createHash, createPublicKey, randomBytes, randomUUID, verify} from 'node:crypto';
import {readFileSync, writeFileSync, renameSync, mkdirSync, realpathSync, existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, isAbsolute, join, win32} from 'node:path';
import {fileURLToPath} from 'node:url';

const issuer='https://auth.openai.com', resource='https://api.openai.com/v1';
// Fixed destinations and key names. A page may select a service, never a URL for a helper key.
const services={
  openai:{base:resource,key:'OPENAI_API_KEY'},
  claude:{base:'https://api.anthropic.com/v1',key:'ANTHROPIC_API_KEY'},
  openrouter:{base:'https://openrouter.ai/api/v1',key:'OPENROUTER_API_KEY'},
  gemini:{base:'https://generativelanguage.googleapis.com/v1beta/openai',key:'GEMINI_API_KEY'},
  groq:{base:'https://api.groq.com/openai/v1',key:'GROQ_API_KEY'},
  deepseek:{base:'https://api.deepseek.com',key:'DEEPSEEK_API_KEY'}
};
const efforts=['none','minimal','low','medium','high','xhigh','max'];
const grant='chatgpt.tokens.use.direct', dynamic='dynamic_agent_client';
const random=()=>randomBytes(32).toString('base64url');
const hash=value=>createHash('sha256').update(value).digest('base64url');
const html=fileURLToPath(new URL('../webSMLM.html',import.meta.url));
function check(ok,status=400){ if(!ok) throw Object.assign(new Error('Request refused'),{status}); }
async function provider(send,url,init={}){
  const res=await send(url,{signal:AbortSignal.timeout(20000),...init,redirect:'error'});
  check(res.ok,res.status);
  return res;
}
function form(fields){ return {method:'POST',body:new URLSearchParams(fields)}; }
async function identity(send,jwt,client,nonce){
  check(typeof jwt==='string' && jwt.length<65536);
  const parts=jwt.split('.');
  check(parts.length===3);
  const decode=part=>JSON.parse(Buffer.from(part,'base64url').toString('utf8'));
  const header=decode(parts[0]);
  check(header.alg==='RS256' && typeof header.kid==='string' && header.kid && !header.crit);
  const jwks=await (await provider(send,issuer+'/.well-known/jwks.json')).json();
  const keys=jwks.keys.filter(k=>k.kid===header.kid && k.kty==='RSA' && (!k.use||k.use==='sig') && (!k.alg||k.alg==='RS256'));
  check(keys.length===1);
  const key=createPublicKey({key:keys[0],format:'jwk'});
  check(key.asymmetricKeyDetails.modulusLength>=2048 && verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),key,Buffer.from(parts[2],'base64url')));
  const id=decode(parts[1]), now=Date.now()/1000;
  check(id.iss===issuer && id.nonce===nonce && typeof id.sub==='string' && id.sub.trim());
  check((id.aud===client || (Array.isArray(id.aud) && id.aud.includes(client) && (id.aud.length===1||id.azp===client))) && (!id.azp||id.azp===client));
  check(Number.isFinite(id.exp) && id.exp>now && Number.isFinite(id.iat) && id.iat<=now+5 && (id.nbf==null||id.nbf<=now+5));
  return id;
}
function planAccess(send,folder){
  // Persist only non-secret registration metadata. A restart needs sign-in again.
  const path=join(folder,'accounts.json');
  let registry, pending, active, renewing;
  function save(){
    mkdirSync(folder,{recursive:true,mode:0o700});
    const tmp=path+'.'+randomUUID();
    writeFileSync(tmp,JSON.stringify(registry),{mode:0o600,flag:'wx'});
    renameSync(tmp,path);
  }
  function accounts(){
    if(!registry){
      try{ registry=JSON.parse(readFileSync(path,'utf8')); }
      catch(e){
        if(e.code!=='ENOENT') throw e;
        registry={host:'urn:uuid:'+randomUUID(),accounts:[]};
        save();
      }
    }
    return {accounts:registry.accounts.map(({client,label})=>({client,label})),active:active?.account.label||''};
  }
  function start(redirect,client){
    check(!active,409);
    accounts();
    const account=registry.accounts.find(a=>a.client===client);
    check(!client || account);
    const state=random(), nonce=random(), verifier=random(), channel=random();
    pending={redirect,state,nonce,verifier,channel,account,expires:Date.now()+600000};
    const params=new URLSearchParams({
      response_type:'code',redirect_uri:redirect,resource,state,nonce,
      scope:'openid profile email offline_access resource.invoke '+grant,
      client_id:account?.client||dynamic,ext_agent_host_id:registry.host,
      code_challenge_method:'S256',code_challenge:hash(verifier)
    });
    if(!account) params.set('agent_name_hint','webSMLM');
    return {url:issuer+'/api/accounts/authorize?'+params,channel};
  }
  async function exchange(fields){
    const res=await provider(send,issuer+'/api/accounts/oauth/token',form({...fields,resource}));
    const tokens=await res.json();
    check(typeof tokens.access_token==='string' && tokens.access_token && tokens.expires_in>0);
    if(tokens.scope || fields.grant_type==='authorization_code') check(tokens.scope?.split(' ').includes(grant),403);
    return {access:tokens.access_token,refresh:tokens.refresh_token,expires:Date.now()+tokens.expires_in*1000,id:tokens.id_token};
  }
  async function callback(q){
    const attempt=pending;
    check(attempt && attempt.state===q.get('state') && Date.now()<attempt.expires);
    pending=null;
    const {channel,account,nonce,verifier,redirect}=attempt;
    try{
      check(!q.has('error') && q.get('code'));
      const client=q.get('client_id')||account?.client;
      check(client && client!==dynamic && (!account||client===account.client));
      const tokens=await exchange({grant_type:'authorization_code',client_id:client,code:q.get('code'),code_verifier:verifier,redirect_uri:redirect});
      const id=await identity(send,tokens.id,client,nonce);
      const old=registry.accounts.find(a=>a.client===client);
      check(!old||old.subject===hash(id.sub));
      const entry=old||{client,subject:hash(id.sub),label:'Account '+(registry.accounts.length+1)+' · '+(id.email||client.slice(-6))};
      if(!old){ registry.accounts.push(entry); save(); }
      active={account:entry,tokens};
      return {channel,ok:true,message:entry.label+' · Using ChatGPT plan. List models to continue.'};
    }catch{
      return {channel,ok:false,message:'Sign-in cancelled or unverified. Check plan access and try again.'};
    }
  }
  async function access(){
    const session=active;
    check(session,401);
    if(session.tokens.expires<Date.now()+30000){
      check(session.tokens.refresh,401);
      if(!renewing) renewing=exchange({grant_type:'refresh_token',client_id:session.account.client,refresh_token:session.tokens.refresh})
        .then(tokens=>{ tokens.refresh ||= session.tokens.refresh; session.tokens=tokens; })
        .finally(()=>{ renewing=null; });
      await renewing;
      check(active===session,401);
    }
    return session.tokens.access;
  }
  async function logout(){
    const session=active;
    active=null; pending=null;
    try{
      await renewing;
      if(session?.tokens.refresh){
        const discovery=await (await provider(send,issuer+'/.well-known/openid-configuration')).json();
        const url=new URL(discovery.revocation_endpoint);
        check(url.origin===issuer);
        await provider(send,url,form({client_id:session.account.client,token:session.tokens.refresh,token_type_hint:'refresh_token'}));
      }
      return {message:'Signed out of ChatGPT.'};
    }catch{ return {message:'Cleared the local session. Revocation was not confirmed. Review connected apps in ChatGPT.'}; }
  }
  return {accounts,start,callback,access,logout};
}

async function planText(response){
  const decoder=new TextDecoder();
  let buf='', answer='', completed=false;
  for await(const bytes of response.body){
    buf+=decoder.decode(bytes,{stream:true});
    const lines=buf.split('\n');
    buf=lines.pop();
    for(const line of lines){
      if(!line.startsWith('data:')) continue;
      const data=line.slice(5).trim();
      if(data==='[DONE]') continue;
      const event=JSON.parse(data);
      check(!['response.failed','response.incomplete','error'].includes(event.type),502);
      if(event.type==='response.output_text.delta') answer+=event.delta;
      if(event.type==='response.completed') completed=true;
    }
    check(answer.length<100000 && buf.length<2000000,502);
  }
  check(completed && answer,502);
  return answer;
}
async function requestBody(req){
  check(req.headers['content-type']==='application/json');
  let size=0; const chunks=[];
  for await(const c of req){ size+=c.length; check(size<=128*1024,413); chunks.push(c); }
  try{ return JSON.parse(Buffer.concat(chunks).toString('utf8')); }catch{ check(false); }
}
function modelEntry(service,m){
  const entry={id:m.id,name:m.display_name||m.name||m.id};
  if(service==='openrouter'){
    const levels=m.reasoning?.supported_efforts;
    // OpenRouter distinguishes unrestricted levels (null) from no effort selection (omitted).
    entry.efforts=efforts.filter(level=>(levels===null || (Array.isArray(levels)&&levels.includes(level))) &&
      !(level==='none'&&m.reasoning?.mandatory));
  }else if(service==='deepseek' && Array.isArray(m.effort?.supported_levels)){
    entry.efforts=['none',...m.effort.supported_levels.filter(level=>efforts.includes(level))];
  }
  return entry;
}
async function inference(send,service,body,key,signal){
  const claude=service==='claude', plan=service==='chatgpt';
  const base=plan?resource:services[service].base;
  const headers=claude?{'x-api-key':key,'anthropic-version':'2023-06-01'}:{Authorization:'Bearer '+key};
  if(!body){
    const r=await (await provider(send,base+'/models',{headers,signal})).json();
    if(plan) return {data:r.models.filter(m=>m.visibility==='list').map(m=>({id:m.slug,name:m.display_name}))};
    return {data:r.data.filter(m=>!m.architecture?.output_modalities || m.architecture.output_modalities.includes('text'))
      .map(m=>modelEntry(service,m))};
  }
  const {model,reasoning_effort:effort}=body;
  check(typeof model==='string' && model.length>0 && model.length<=200 && Array.isArray(body.messages) && body.messages.length<=8);
  const messages=body.messages.map(({role,content},i)=>{
    check(role===(i===0?'system':i%2?'user':'assistant') && typeof content==='string');
    return {role,content};
  });
  check(messages.length>=2 && messages.length%2===0);
  check(!effort||(!claude&&efforts.includes(effort)&&
    (effort!=='max'||service==='openrouter'||service==='deepseek')));
  const payload=claude?{model,system:messages[0].content,messages:messages.slice(1),max_tokens:2048}:
    plan?{model,input:messages.slice(1),instructions:messages[0].content,store:false,stream:true,reasoning:effort?{effort}:undefined}:
    service==='openrouter'?{model,messages,reasoning:effort?{effort}:undefined}:
    {model,messages,store:service==='openai'?false:undefined,reasoning_effort:effort};
  const url=base+(claude?'/messages':plan?'/responses':'/chat/completions');
  const res=await provider(send,url,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(payload),signal});
  const text=plan?await planText(res):claude?(await res.json()).content.filter(p=>p.type==='text').map(p=>p.text).join('\n'):
    (await res.json()).choices?.[0]?.message?.content;
  check(typeof text==='string'&&text.trim(),502);
  return {choices:[{message:{content:text}}]};
}

// No paths, arguments or environment variables come from the browser.
async function openMicroscope(env){
  const exe=env.WEBSMLM_MM_EXE || (process.platform==='win32'?'C:\\Program Files\\Micro-Manager-2.0\\ImageJ.exe':'');
  check(isAbsolute(exe) && /^(?:ImageJ|Micro-Manager)(?:\.exe)?$/i.test(basename(exe)),503);
  const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:SystemRoot|PATH|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|HOME|DISPLAY|LANG|ProgramFiles|ProgramData|WINDIR)$/i.test(k)));
  return new Promise((ok,fail)=>{
    const proc=spawn(exe,[],{cwd:dirname(exe),env:clean,stdio:'ignore',detached:true});
    proc.once('error',fail).once('spawn',()=>{ proc.unref(); ok(); });
  });
}
export async function startAssistant({send=fetch,env=process.env,folder=join(homedir(),'.websmlm'),launchMM=openMicroscope}={}){
  const session=random(), plan=planAccess(send,folder);
  const pagePath='/webSMLM.html?launch='+randomUUID();
  let host,origin,opened=false;
  const server=createServer(async (req,res)=>{
    res.setHeader('Cache-Control','private, no-store, no-cache, max-age=0, must-revalidate');
    res.setHeader('Pragma','no-cache');
    res.setHeader('Expires','0');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"frame-ancestors 'none'; base-uri 'none'");
    const reply=(value,type='application/json')=>{
      res.setHeader('Content-Type',type+'; charset=utf-8');
      res.end(type==='application/json'?JSON.stringify(value):value);
    };
    try{
      check(req.headers.host===host && (!req.headers.origin || req.headers.origin===origin),403);
      const url=new URL(req.url,origin), get=req.method==='GET';
      if(get&&req.url==='/favicon.ico'){ res.writeHead(204); return res.end(); }
      if(get&&(req.url===pagePath||req.url==='/webSMLM.html')) return reply(readFileSync(html),'text/html');
      if(get&&req.url==='/models/segmentation/rod-bf-unet16-2.0.0.safetensors'){
        res.setHeader('Content-Type','application/octet-stream');
        return res.end(readFileSync(new URL('../models/segmentation/rod-bf-unet16-2.0.0.safetensors',import.meta.url)));
      }
      if(get&&url.pathname==='/auth/callback'){
        const result=await plan.callback(url.searchParams);
        const info=JSON.stringify(result).replaceAll('<','\\u003c');
        return reply('<!doctype html><meta charset="utf-8"><title>webSMLM</title><p>Return to webSMLM to continue. You can close this tab.</p>'+
          '<script>const r='+info+';new BroadcastChannel(r.channel).postMessage(r);history.replaceState(null,"","/auth/complete");window.close()</script>','text/html');
      }
      check(req.headers['x-websmlm-session']===session && (get||req.method==='POST'),403);
      if(!get && req.url==='/assistant/micromanager/open'){
        check(req.headers.origin===origin,403);
        const request=await requestBody(req);
        check(request?.action==='open' && Object.keys(request).length===1);
        check(!opened,409);
        opened=true;
        try{ await launchMM(env); }catch{ opened=false; check(false,503); }
        return reply({launched:true});
      }
      const match=req.url.match(/^\/assistant\/([a-z]+)\/(models|chat\/completions|login|logout|accounts|status)$/);
      check(match,404);
      const [,service,action]=match;
      check(service==='chatgpt'||Object.hasOwn(services,service),404);
      check(get===['models','accounts','status'].includes(action),405);
      const apiKey=service==='chatgpt'?'':env[services[service].key]?.trim();
      if(action==='status' && service!=='chatgpt') return reply({ready:!!apiKey});
      const body=get?null:await requestBody(req);
      check(get||body && typeof body==='object');
      if(service==='chatgpt'){
        if(action==='accounts') return reply(plan.accounts());
        if(action==='login') return reply(plan.start(origin+'/auth/callback',body.client));
        if(action==='logout') return reply(await plan.logout());
      }
      check(action==='models'||action==='chat/completions',404);
      const key=service==='chatgpt'?await plan.access():apiKey;
      check(key,503);
      const controller=new AbortController();
      res.once('close',()=>controller.abort());
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(90000)]);
      reply(await inference(send,service,body,key,signal));
    }catch(error){
      res.statusCode=Number.isInteger(error?.status) && error.status>=400 && error.status<=599?error.status:502;
      reply({error:'Request not completed.'});
    }
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  host='127.0.0.1:'+server.address().port; origin='http://'+host;
  return {server,link:origin+pagePath+'#assistant='+session};
}
// Pass the entire private URL as one argument. Never parse its fragment in a shell.
export function openAssistantPage(url,{platform=process.platform,env=process.env,launch=spawn}={}){
  const keys=new Set(Object.values(services).map(service=>service.key));
  const clean=Object.fromEntries(Object.entries(env).filter(([name])=>!keys.has(name.toUpperCase())));
  const commands=platform==='win32'?[[win32.join(env.SystemRoot||'C:\\Windows','explorer.exe')]]:
    platform==='darwin'?[['/usr/bin/open']]:[['xdg-open'],['gio','open']];
  function attempt(){
    if(!commands.length){
      console.error('Open the private link above in your browser.');
      return;
    }
    const [exe,...args]=commands.shift();
    try{
      const child=launch(exe,[...args,url],{env:clean,windowsHide:true,stdio:'ignore'});
      child.once('error',attempt);
      // Explorer can report a nonzero status after handing off to an existing window.
      child.once('exit',code=>{ if(code!==0 && platform!=='win32')attempt(); });
      child.unref();
    }catch{ attempt(); }
  }
  attempt();
}

// Earlier Node 22 releases lack import.meta.main. Compare physical paths there.
if(import.meta.main ?? (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1])===fileURLToPath(import.meta.url))){
  const {link}=await startAssistant();
  const launch=process.argv.includes('--open');
  const url=launch?link+'&setup=chatgpt':link;
  console.log('Keep this window open while using the assistant. Ctrl+C stops the helper.');
  console.log('Private link for this session only. Do not share it.\n'+url);
  if(launch){
    console.log('Opening webSMLM. If the browser does not open, use the private link above.');
    openAssistantPage(url);
  }
}
