import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib'
const ROOT='C:/Users/<user>/.dsh/sessions'
function list(){const out=[];for(const d of fs.readdirSync(ROOT,{withFileTypes:true})){if(!d.isDirectory())continue;const b=path.join(ROOT,d.name);for(const s of fs.readdirSync(b,{withFileTypes:true})){if(!s.isDirectory())continue;const f=path.join(b,s.name,'session.v4.jsonl.zstd');if(fs.existsSync(f))out.push({id:s.name,file:f,size:fs.statSync(f).size})}}return out}
function* frames(buf){const offs=[];for(let i=0;i<buf.length-4;i++)if(buf[i]===0x28&&buf[i+1]===0xB5&&buf[i+2]===0x2F&&buf[i+3]===0xFD)offs.push(i);offs.push(buf.length);for(let k=0;k<offs.length-1;k++){try{yield zlib.zstdDecompressSync(buf.subarray(offs[k],offs[k+1])).toString('utf8')}catch{}}}
let calls=0,stepsWithCalls=0,turns=0; const dist={}; const toolNames={}; let toolSteps=0; let multiCallSteps=0; let maxPerStep=0; let soloToolSteps=0; const sequences={};
for(const s of list()){ if(s.size>25_000_000) continue; const buf=fs.readFileSync(s.file); let carry=''; const stepCalls=new Map(); const callOrder=[]; const steps=new Set();
 for(const chunk of frames(buf)){const lines=(carry+chunk).split('\n');carry=lines.pop()||'';
  for(const line of lines){if(!line.trim())continue;let o;try{o=JSON.parse(line)}catch{continue}
   if(o.type==='tool/call'){calls++;const key=o.data.turn+':'+o.data.step;const n=(stepCalls.get(key)||0)+1;stepCalls.set(key,n);callOrder.push(o.data.name);toolNames[o.data.name]=(toolNames[o.data.name]||0)+1;steps.add(key)}
  }}
 for(const [key,n] of stepCalls){toolSteps++;if(n>1)multiCallSteps++;if(n===1)soloToolSteps++;dist[n]=(dist[n]||0)+1;if(n>maxPerStep)maxPerStep=n}
 // consecutive duplicate names rough
 for(let i=1;i<callOrder.length;i++) if(callOrder[i]===callOrder[i-1]){const k=callOrder[i];sequences[k]=(sequences[k]||0)+1}
}
console.log(JSON.stringify({sessions:list().length,calls,toolSteps,multiCallSteps,soloToolSteps,maxPerStep,dist,topTools:Object.entries(toolNames).sort((a,b)=>b[1]-a[1]).slice(0,10),consecutiveSameTool:Object.entries(sequences).sort((a,b)=>b[1]-a[1]).slice(0,10)},null,2))
