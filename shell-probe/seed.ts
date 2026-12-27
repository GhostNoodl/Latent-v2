import { StudioStore } from '../src/main/store';
import { createPaths } from '../src/main/paths';
import { DEFAULT_DRAFT, DEFAULT_SETTINGS } from '../src/shared/defaults';
import sharp from 'sharp'; import fs from 'node:fs'; import path from 'node:path'; import {randomBytes} from 'node:crypto';
(async()=>{
const p=createPaths(process.argv[2]); const N=+process.argv[3];
const s=new StudioStore(p.database);
s.setState('settings',{...DEFAULT_SETTINGS,backendAutoStart:false,createMode:'advanced'});
// 24 distinct noisy-ish PNGs, hard linked to N names
const base:string[]=[];
for(let i=0;i<24;i++){const f=path.join(p.temp,`b${i}.png`);const small=randomBytes(64*64*3);
 await sharp(small,{raw:{width:64,height:64,channels:3}}).resize(1024,1024,{kernel:'cubic'}).png({compressionLevel:3}).toFile(f);base.push(f);}
const wf:any={};for(let i=0;i<14;i++)wf[i]={class_type:'KSampler',inputs:{seed:123456789,steps:28,cfg:5,sampler_name:'euler',text:'masterpiece, best quality, a fox in a forest, golden hour, detailed fur, '.repeat(4),model:[String(i),0]}};
const id={sha256:'a'.repeat(64),data:{files:Array.from({length:60},(_,i)=>({f:`node_${i}.py`,h:randomBytes(32).toString('hex')}))}};
const jobs=(s as any).db;
jobs.exec('BEGIN');
for(let i=0;i<N;i++){const rid=randomBytes(16).toString('hex'),jid=randomBytes(16).toString('hex');
 const fn=`img_${i}.png`;fs.linkSync(base[i%24],path.join(p.outputs,fn));
 const t=new Date(Date.UTC(2026,9,1)+i*60000).toISOString();
 const draft={...DEFAULT_DRAFT,prompt:'a fox in a forest, golden hour, detailed fur '.repeat(3)+i};
 s.saveRecord({id:rid,jobId:jid,createdAt:t,filename:fn,imageUrl:`latent-asset://output/${rid}`,draft,actualSeed:String(i),resolvedPrompt:draft.prompt,width:1024,height:1024,loras:[],workflow:wf,workflowVersion:'x',backendVersion:'0.45.2',appVersion:'0.2.73',durationMs:11000,runtimeIdentity:id} as any);
 s.saveJob({id:jid,kind:'image',createdAt:t,status:'completed',draft,progress:1,outputs:[rid],recordIds:[rid],message:'Done'} as any);
}
jobs.exec('COMMIT');s.close();
const st=fs.statSync(p.database);console.log('db MB',st.size/1e6);
})();
