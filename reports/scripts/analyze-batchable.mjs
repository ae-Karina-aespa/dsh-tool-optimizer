import fs from 'node:fs'; import zlib from 'node:zlib'; import path from 'node:path';
const ROOT='C:/Users/<user>/.dsh/sessions';
function list(){const out=[];for(const d of fs.readdirSync(ROOT,{withFileTypes:true})){if(!d.isDirectory())continue;const b=path.join(ROOT,d.name);for(const s of fs.readdirSync(b,{withFileTypes:true})){if(!s.isDirectory())continue;const f=path.join(b,s.name,'session.v4.jsonl.zstd');if(fs.existsSync(f))out.push({id:s.name,file:f,size:fs.statSync(f).size})}}return out}
function* frames(buf){const offs=[];for(let i=0;i<buf.length-4;i++)if(buf[i]===0x28&&buf[i+1]===0xB5&&buf[i+2]===0x2F&&buf[i+3]===0xFD)offs.push(i);offs.push(buf.length);for(let k=0;k<offs.length-1;k++){try{yield zlib.zstdDecompressSync(buf.subarray(offs[k],offs[k+1])).toString('utf8')}catch{}}}
const SAFE=new Set(['read','grep','glob','ops_glob','ops_inspect_local_file','web_fetch','web_search','job_output','job_list','list_agents']);
let totalCalls=0,totalSteps=0,userMsgs=0,turns=0,safeCalls=0,safeRuns=0,safeStepsInRuns=0,savedRoundsSafe=0;
let savedRoundsAllReadOnly=0; const toolCounts={};
for(const s of list()){ if(s.size>25_000_000)continue; const buf=fs.readFileSync(s.file); let carry=''; const calls=[]; const steps=new Map();
 for(const chunk of frames(buf)){ const lines=(carry+chunk).split('\n'); carry=lines.pop()||'';
  for(const line of lines){ if(!line.trim())continue; let o; try{o=JSON.parse(line)}catch{continue};
   if(o.type==='user/message') userMsgs++;
   else if(o.type==='tool/call'){ const key=o.data.turn+':'+o.data.step; const arr=steps.get(key)||[]; arr.push(o.data.name); steps.set(key,arr); calls.push({key,name:o.data.name}); toolCounts[o.data.name]=(toolCounts[o.data.name]||0)+1; }
  }}
 totalCalls+=calls.length; totalSteps+=steps.size;
 // per turn, find runs of solo safe read-only steps
 const byTurn=new Map();
 for(const c of calls){ const [turn]=c.key.split(':'); if(!byTurn.has(turn)) byTurn.set(turn,[]); byTurn.get(turn).push(c); }
 for(const [turn,cs] of byTurn){ turns++; let run=0; const flush=()=>{ if(run>0){ safeRuns++; safeStepsInRuns+=run; savedRoundsSafe+=run-Math.ceil(run/8); run=0 } };
  // group by step to know solo/parallel; rebuild sequence of steps with names
  const stepSeq=[]; for(const c of cs){ const last=stepSeq[stepSeq.length-1]; if(last&&last.key===c.key) last.names.push(c.name); else stepSeq.push({key:c.key,names:[c.name]}); }
  for(const st of stepSeq){ if(st.names.length===1 && SAFE.has(st.names[0])) { run++; } else flush(); if(SAFE.has(st.names[0])&&st.names.length===1) safeCalls++; }
  flush();
 }
}
console.log(JSON.stringify({totalCalls,totalSteps,userMsgs,turns,safeCalls,safeRuns,safeStepsInRuns,savedRoundsSafe,unsafeTop:Object.entries(toolCounts).sort((a,b)=>b[1]-a[1]).slice(0,8)},null,1));
