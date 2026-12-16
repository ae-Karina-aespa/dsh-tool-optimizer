import fs from 'node:fs'; import zlib from 'node:zlib'; import path from 'node:path';
import { estimateTokens } from '../local-plugins/dsh-tool-optimizer/lib/optimize.js';
const ROOT='C:/Users/<user>/.dsh/sessions';
function list(){const out=[];for(const d of fs.readdirSync(ROOT,{withFileTypes:true})){if(!d.isDirectory())continue;const b=path.join(ROOT,d.name);for(const s of fs.readdirSync(b,{withFileTypes:true})){if(!s.isDirectory())continue;const f=path.join(b,s.name,'session.v4.jsonl.zstd');if(fs.existsSync(f))out.push({id:s.name,file:f,size:fs.statSync(f).size})}}return out}
function headerOf(file){const buf=fs.readFileSync(file);let carry='';const offs=[];for(let i=0;i<buf.length-4;i++)if(buf[i]===0x28&&buf[i+1]===0xB5&&buf[i+2]===0x2F&&buf[i+3]===0xFD)offs.push(i);offs.push(buf.length);
 let preset=null;
 for(let k=0;k<offs.length-1;k++){let txt;try{txt=zlib.zstdDecompressSync(buf.subarray(offs[k],offs[k+1])).toString('utf8')}catch{continue}const lines=(carry+txt).split('\n');carry=lines.pop()||'';
  for(const l of lines){if(!l.trim())continue;let o;try{o=JSON.parse(l)}catch{continue};if(o.type==='agent-preset/selected')preset=o.data&&o.data.agentPreset;if(o.type==='request/header')return{header:o.data.header,preset};}}
 return {header:null,preset};}
const rows=[];
for(const s of list().sort((a,b)=>b.size-a.size)){ if(s.size>25_000_000)continue; try{const {header,preset}=headerOf(s.file); if(!header){rows.push({id:s.id,preset,noHeader:true});continue}
 const tools=header.tools||[]; const total=tools.reduce((a,t)=>a+estimateTokens(JSON.stringify(t)),0); const chat=header.tools.filter(t=>t.name.startsWith('mcp__chatcut')).reduce((a,t)=>a+estimateTokens(JSON.stringify(t)),0);
 rows.push({id:s.id.slice(0,20),preset,model:header.config&&header.config.model,effort:header.config&&header.config.reasoningEffort,tools:tools.length,total,chatcut:chat,chatcutCount:tools.filter(t=>t.name.startsWith('mcp__chatcut')).length});
 }catch(e){rows.push({id:s.id,err:e.message})}}
for(const r of rows) console.log(JSON.stringify(r));
const withHeader=rows.filter(r=>r.total!==undefined); console.log('SUMMARY sessions',withHeader.length,'chatcutLoaded',withHeader.filter(r=>r.chatcut>1000).length,'medianTotal',withHeader.map(r=>r.total).sort((a,b)=>a-b)[Math.floor(withHeader.length/2)]);
