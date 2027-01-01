// Release maintenance only. No plugin install or network requests on page load.
// After rebuilding the JAR, review its digest in setup-manifest.json before running this.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

const source=new URL('./micromanager_plugin/webSMLM_Streaming/dist/webSMLM_Streaming.jar',import.meta.url);
const manifest=JSON.parse(readFileSync(new URL('./setup-manifest.json',import.meta.url),'utf8')).plugin;
const app=new URL('../webSMLM.html',import.meta.url);
const bytes=readFileSync(source), hash=createHash('sha256').update(bytes).digest('hex');
if(manifest.sha256!==hash||manifest.bytes!==bytes.length)
  throw Error('Plugin package differs from the reviewed setup manifest.');
const html=readFileSync(app,'utf8');
const pattern=/<script type="application\/octet-stream" id="aiPluginPackage" [^>]+>[\w+/=]*<\/script>/g;
if(html.match(pattern)?.length!==1)throw Error('Missing or duplicate embedded plugin.');
const start='<script type="application/octet-stream" id="aiPluginPackage" data-bytes="'+bytes.length+'" data-sha256="'+hash+'">';
const updated=html.replace(pattern,()=>start+bytes.toString('base64')+'</script>');
if(updated!==html){
  if(process.argv.includes('--check'))throw Error('Run node tools/sync_mm_plugin.mjs to update the embedded plugin.');
  writeFileSync(app,updated);
}
console.log('Verified Micro-Manager plugin '+manifest.version+' · '+bytes.length+' bytes · '+hash);
