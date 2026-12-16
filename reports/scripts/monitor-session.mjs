import fs from 'node:fs'; import zlib from 'node:zlib';
const f='C:/Users/<user>/.dsh/sessions/--F-deepseek--/session-26b28b69-16de-4b54-a13b-4fd0af6b10ba/session.v4.jsonl.zstd';
const buf=fs.readFileSync(f); const offs=[]; for(let i=0;i<buf.length-4;i++) if(buf[i]===0x28&&buf[i+1]===0xB5&&buf[i+2]===0x2F&&buf[i+3]===0xFD) offs.push(i); offs.push(buf.length);
const since=new Date('2026-12-16T03:17:00+08:00').getTime();
let carry=''; const recent=[]; const calls=new Map(); let types={}; let maxTs=0;
for(let k=0;k<offs.length-1;k++){
  let chunk; try{chunk=zlib.zstdDecompressSync(buf.subarray(offs[k],offs[k+1])).toString('utf8')}catch{continue}
  const lines=(carry+chunk).split('\n'); carry=lines.pop()||'';
  for(const line of lines){ if(!line.trim())continue; let o; try{o=JSON.parse(line)}catch{continue}
    if(o.time){ if(o.time>maxTs) maxTs=o.time; if(o.time<since) continue; }
    if(o.type==='tool/call'){ calls.set(o.data.callId,o.data.name); recent.push({ts:o.time,type:'call',name:o.data.name,argsLen:(o.data.arguments||'').length}); }
    else if(o.type==='tool/result'){ const m=o.data.message||{}; const txt=Array.isArray(m.content)?m.content.filter(b=>b.type==='text').map(b=>b.text).join(''):''; recent.push({ts:o.time,type:'result',name:calls.get(m.toolCallId||m.source?.callId)||'?',len:txt.length,opt:txt.includes('[tool-optimizer #'),err:!!m.isError}); }
    else if(['assistant/message','user/message','request/header','step/start','turn/start'].includes(o.type)){ recent.push({ts:o.time,type:o.type}); }
  }
}
console.log('maxTs',new Date(maxTs).toISOString(),'since',new Date(since).toISOString(),'recent events',recent.length);
const counts={}; for(const e of recent) counts[e.type]=(counts[e.type]||0)+1; console.log('counts',counts);
console.log('recent tool calls:',recent.filter(e=>e.type==='call').slice(-15));
console.log('recent results:',recent.filter(e=>e.type==='result').slice(-15));
console.log('batch_tools used?',recent.some(e=>e.type==='call'&&e.name==='batch_tools'),'opt marker seen?',recent.some(e=>e.opt));
