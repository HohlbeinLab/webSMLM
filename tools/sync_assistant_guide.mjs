// Bundle the authored reference for offline retrieval. Existing hints are indexed separately.
import {readFileSync, writeFileSync} from 'node:fs';
import {deflateRawSync, inflateRawSync} from 'node:zlib';
const file=new URL('../webSMLM.html',import.meta.url);
const source=readFileSync(new URL('../docs/DOCUMENTATION.md',import.meta.url),'utf8').replace(/\r/g,'');
const html=readFileSync(file,'utf8');
const marker=/const AI_REFERENCE='([a-zA-Z0-9+/=]*)';/;
const previous=html.match(marker);
if(!previous)throw Error('Missing assistant reference marker');
const reference=source.slice(source.indexOf('## 2 · Module reference'),source.indexOf('## 9 · References'))
  .replace(/<!-- HINT:[^>]*-->[\s\S]*?<!-- \/HINT:[^>]*-->/g,'')
  .replace(/<!--[^]*?-->/g,'').replace(/\n{3,}/g,'\n\n').trim();
if(!reference.includes('## 3 · Parameters') || !reference.includes('### Live streaming'))throw Error('Incomplete reference');
if(process.argv.includes('--check')){
  if(inflateRawSync(Buffer.from(previous[1],'base64')).toString()!==reference)
    throw Error('Run node tools/sync_assistant_guide.mjs to update the assistant manual');
}else{
  const data=deflateRawSync(reference,{level:9}).toString('base64');
  writeFileSync(file,html.replace(marker,"const AI_REFERENCE='"+data+"';"));
}
console.log('Assistant manual verified · '+reference.length+' characters');
