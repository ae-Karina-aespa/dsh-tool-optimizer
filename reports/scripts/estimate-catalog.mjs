import fs from 'node:fs'; import zlib from 'node:zlib';
import { estimateTokens } from '../local-plugins/dsh-tool-optimizer/lib/optimize.js';
const f='C:/Users/<user>/.dsh/sessions/--F-deepseek--/c50c7d73-8385-4d0d-bd28-2d96b6e12680/session.v4.jsonl.zstd';
const buf=fs.readFileSync(f); const offs=[]; for(let i=0;i<buf.length-4;i++) if(buf[i]===0x28&&buf[i+1]===0xB5&&buf[i+2]===0x2F&&buf[i+3]===0xFD) offs.push(i); offs.push(buf.length); let carry=''; let header=null;
for(let k=0;k<offs.length-1&&!header;k++){ let txt; try{txt=zlib.zstdDecompressSync(buf.subarray(offs[k],offs[k+1])).toString('utf8')}catch{continue}; const lines=(carry+txt).split('\n'); carry=lines.pop()||''; for(const l of lines){ if(!l.trim())continue; let o; try{o=JSON.parse(l)}catch{continue}; if(o.type==='request/header'){header=o.data.header;break} } }
const chat=(header.tools||[]).filter(t=>t.name.startsWith('mcp__chatcut'));
const full=chat.reduce((a,t)=>a+estimateTokens(JSON.stringify(t)),0);
const catalog=chat.map(t=>{ const first=String(t.description||'').split('\n')[0].slice(0,160); return t.name+': '+first }).join('\n');
console.log('chatcut tools',chat.length,'full schema est tokens',full,'catalog text est tokens',estimateTokens(catalog),'catalog chars',catalog.length);
const other=(header.tools||[]).filter(t=>!t.name.startsWith('mcp__chatcut'));
console.log('other tools',other.length,'est tokens',other.reduce((a,t)=>a+estimateTokens(JSON.stringify(t)),0));
