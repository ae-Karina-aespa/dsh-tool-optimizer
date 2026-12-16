import fs from 'node:fs'; import zlib from 'node:zlib';
import { estimateTokens } from '../local-plugins/dsh-tool-optimizer/lib/optimize.js';
const f='C:/Users/<user>/.dsh/sessions/--F-deepseek--/session-26b28b69-16de-4b54-a13b-4fd0af6b10ba/session.v4.jsonl.zstd';
const buf=fs.readFileSync(f); const offs=[]; for(let i=0;i<buf.length-4;i++) if(buf[i]===0x28&&buf[i+1]===0xB5&&buf[i+2]===0x2F&&buf[i+3]===0xFD) offs.push(i); offs.push(buf.length);
const since=new Date('2026-12-16T03:17:00+08:00').getTime(); let carry=''; let latest=null; const calls=[]; const results=[];
for(let k=0;k<offs.length-1;k++){ let chunk; try{chunk=zlib.zstdDecompressSync(buf.subarray(offs[k],offs[k+1])).toString('utf8')}catch{continue}
 const lines=(carry+chunk).split('\n'); carry=lines.pop()||'';
 for(const line of lines){ if(!line.trim())continue; let o; try{o=JSON.parse(line)}catch{continue}; if(!o.time||o.time<since) continue;
  if(o.type==='request/header') latest=o;
  else if(o.type==='tool/call') calls.push({ts:o.time,name:o.data.name,argsLen:(o.data.arguments||'').length});
  else if(o.type==='tool/result'){ const m=o.data.message||{}; const txt=Array.isArray(m.content)?m.content.filter(b=>b.type==='text').map(b=>b.text).join(''):''; results.push({ts:o.time,len:txt.length,opt:txt.includes('[tool-optimizer #'),err:!!m.isError}); }
 } }
const tools=latest?latest.data.header.tools||[]:[];
console.log(JSON.stringify({latestHeaderAt:latest?new Date(latest.time).toISOString():null, toolsCount:tools.length, toolsEstTokens:tools.reduce((a,t)=>a+estimateTokens(JSON.stringify(t)),0), hasBatch:tools.some(t=>t.name==='batch_tools'), chatcutCount:tools.filter(t=>t.name.startsWith('mcp__chatcut')).length, loadTool:tools.some(t=>t.name.includes('load_tools')), callsSinceRestart:calls.length, results:results.length, maxResultLen:Math.max(0,...results.map(r=>r.len)), anyOptimized:results.some(r=>r.opt), batchCalls:calls.filter(c=>c.name==='batch_tools').length},null,1));
