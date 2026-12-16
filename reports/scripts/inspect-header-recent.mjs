import fs from 'node:fs'; import zlib from 'node:zlib';
const f='C:/Users/<user>/.dsh/sessions/--F-deepseek--/session-26b28b69-16de-4b54-a13b-4fd0af6b10ba/session.v4.jsonl.zstd';
const buf=fs.readFileSync(f); const offs=[]; for(let i=0;i<buf.length-4;i++) if(buf[i]===0x28&&buf[i+1]===0xB5&&buf[i+2]===0x2F&&buf[i+3]===0xFD) offs.push(i); offs.push(buf.length);
const since=new Date('2026-12-16T03:17:00+08:00').getTime(); let carry=''; let latest=null;
for(let k=0;k<offs.length-1;k++){ let chunk; try{chunk=zlib.zstdDecompressSync(buf.subarray(offs[k],offs[k+1])).toString('utf8')}catch{continue}
 const lines=(carry+chunk).split('\n'); carry=lines.pop()||'';
 for(const line of lines){ if(!line.trim())continue; let o; try{o=JSON.parse(line)}catch{continue}; if(o.type==='request/header'&&o.time>=since) latest=o; } }
if(!latest){console.log('no recent request/header'); process.exit(0)}
const h=latest.data.header; const tools=h.tools||[]; const names=tools.map(t=>t.name);
console.log('time',new Date(latest.time).toISOString(),'model',h.config&&h.config.model,'effort',h.config&&h.config.reasoningEffort,'tools',tools.length);
console.log('has batch_tools?',names.includes('batch_tools'),'| chatcut tools?',names.filter(n=>n.startsWith('mcp__chatcut')).length,'| load_tools?',names.filter(n=>n.includes('load_tools')));
console.log('mcp tools:',names.filter(n=>n.startsWith('mcp__')).slice(0,10));
console.log('some tools:',names.slice(0,25));
