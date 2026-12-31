import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestModel, ModelService } from '../src/models';
import { Store } from '../src/db';
import { createApp } from '../src/server';
import { DownloadManager } from '../src/downloads';
import { EventBus } from '../src/events';
import type { ResolvedModel, TaskRecord } from '../src/types';

function model(url:string, concurrency:number):ResolvedModel {return {id:crypto.randomUUID(),name:'concurrency fixture',protocol:'openai-chat',baseUrl:url,modelId:'fixture',apiKey:'',apiKeyConfigured:false,enabled:true,timeoutMs:5000,concurrency,contextWindow:4096,maxOutputTokens:128,supportsTools:true,supportsVision:false,tags:[],createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};}

describe('direct model concurrency and cancellation',()=>{
  test('limits concurrent HTTP requests per configured model',async()=>{
    let active=0,peak=0;const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(){active++;peak=Math.max(peak,active);await Bun.sleep(40);active--;return Response.json({choices:[{message:{content:'OK'}}]});}});
    try{const fixture=model(`http://127.0.0.1:${server.port}`,2);const results=await Promise.all(Array.from({length:6},()=>requestModel(fixture,{system:'test',prompt:'test'})));expect(results.every(result=>result.text==='OK')).toBe(true);expect(peak).toBe(2);}finally{server.stop(true);}
  });
  test('cancels a queued request without sending it or blocking later work',async()=>{
    let requests=0;const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(){requests++;await Bun.sleep(90);return Response.json({choices:[{message:{content:'OK'}}]});}});
    try{const fixture=model(`http://127.0.0.1:${server.port}`,1);const first=requestModel(fixture,{system:'test',prompt:'first'});const controller=new AbortController();const second=requestModel(fixture,{system:'test',prompt:'cancelled',signal:controller.signal});const third=requestModel(fixture,{system:'test',prompt:'third'});controller.abort();await expect(second).rejects.toThrow('取消');expect((await first).text).toBe('OK');expect((await third).text).toBe('OK');expect(requests).toBe(2);}finally{server.stop(true);}
  });
});

describe('download write boundaries',()=>{
  for(const target of ['attachments','.downloads'])test(`does not write through an external ${target} directory junction`,async()=>{
    const directory=await mkdtemp(join(tmpdir(),'ctf-download-junction-'));const store=new Store(join(directory,'db'));const workspacePath=join(directory,'task');const outside=join(directory,'outside');const id=crypto.randomUUID();let manager:DownloadManager|undefined;
    try{await mkdir(workspacePath,{recursive:true});await mkdir(outside,{recursive:true});await symlink(outside,join(workspacePath,target),process.platform==='win32'?'junction':'dir');const task:TaskRecord={id,title:'write boundary',description:'',sourceUrl:'',category:'misc',difficulty:'unknown',difficultyReason:'',status:'queued',stage:'',attachments:[{id:'fixture',url:'http://127.0.0.1:9/file',fileName:'file.bin',status:'queued',totalBytes:0,downloadedBytes:0,speedBps:0,connections:1}],targetUrls:[],targetChecks:[],workspacePath,modelId:null,allowShell:false,autoRun:false,resultSummary:'',createdAt:'',updatedAt:''};store.saveTask(task);store.saveAttachmentRequest(id,'fixture',{url:'http://127.0.0.1:9/file',fileName:'file.bin'});manager=new DownloadManager(store,new EventBus(),{updateTask:(id,patch)=>store.saveTask({...store.getTask(id)!,...patch}),onReady:()=>{}});manager.enqueue(id);for(let attempt=0;attempt<100&&store.getTask(id)?.status!=='failed';attempt++)await Bun.sleep(10);expect(store.getTask(id)?.status).toBe('failed');expect(await readdir(outside)).toEqual([]);}finally{await manager?.close();store.close();await rm(directory,{recursive:true,force:true});}
  });
  test('rejects attacker-controlled segment paths from a resume manifest',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'ctf-download-manifest-'));const store=new Store(join(directory,'db'));const workspacePath=join(directory,'task');const id=crypto.randomUUID();let manager:DownloadManager|undefined;const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){return new Response(request.method==='HEAD'?null:'fixture-download',{headers:{'Content-Length':'16','Accept-Ranges':'bytes',ETag:'"stable"'}});}});
    try{const url=`http://127.0.0.1:${server.port}/file`;const partial=join(workspacePath,'.downloads','fixture');await mkdir(partial,{recursive:true});await writeFile(join(directory,'outside.txt'),'must-stay');await writeFile(join(partial,'manifest.json'),JSON.stringify({url,total:16,validator:'"stable"',segments:[{start:0,end:15,file:'../../../outside.txt'}]}));const task:TaskRecord={id,title:'manifest boundary',description:'',sourceUrl:'',category:'misc',difficulty:'unknown',difficultyReason:'',status:'queued',stage:'',attachments:[{id:'fixture',url,fileName:'file.bin',status:'queued',totalBytes:0,downloadedBytes:0,speedBps:0,connections:1}],targetUrls:[],targetChecks:[],workspacePath,modelId:null,allowShell:false,autoRun:false,resultSummary:'',createdAt:'',updatedAt:''};store.saveTask(task);store.saveAttachmentRequest(id,'fixture',{url,fileName:'file.bin'});manager=new DownloadManager(store,new EventBus(),{updateTask:(id,patch)=>store.saveTask({...store.getTask(id)!,...patch}),onReady:()=>{}});manager.enqueue(id);for(let attempt=0;attempt<100&&!['ready','failed'].includes(store.getTask(id)!.status);attempt++)await Bun.sleep(10);expect(store.getTask(id)?.status).toBe('ready');expect(await readFile(join(directory,'outside.txt'),'utf8')).toBe('must-stay');expect(await readFile(join(workspacePath,'attachments','file.bin'),'utf8')).toBe('fixture-download');}finally{await manager?.close();server.stop(true);store.close();await rm(directory,{recursive:true,force:true});}
  });
});

describe('backend persistence and artifact boundaries',()=>{
  let directory:string;let app:Awaited<ReturnType<typeof createApp>>;let base:string;
  beforeAll(async()=>{directory=await mkdtemp(join(tmpdir(),'ctf-backend-boundaries-'));app=await createApp({dataDir:join(directory,'data'),port:0});base=`http://127.0.0.1:${app.server.port}`;},30000);
  afterAll(async()=>{await app?.close();if(directory)await rm(directory,{recursive:true,force:true});});
  const api=(path:string,body?:unknown)=>fetch(base+path,{method:body===undefined?'GET':'POST',headers:{Origin:base,...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
  test('clears prices when explicitly set to null and persists the omission',async()=>{
    const dataDir=join(directory,'prices');const store=new Store(dataDir);let id='';try{const service=new ModelService(store);const saved=await service.save({name:'price fixture',protocol:'openai-chat',baseUrl:'http://127.0.0.1:12345',modelId:'fixture',inputPricePerMillion:1,outputPricePerMillion:2});id=saved.id;const changed=await service.save({inputPricePerMillion:null,outputPricePerMillion:null} as any,id);expect(changed.inputPricePerMillion).toBeUndefined();expect(changed.outputPricePerMillion).toBeUndefined();}finally{store.close();}const reopened=new Store(dataDir);try{expect(reopened.getModel(id)?.inputPricePerMillion).toBeUndefined();expect(reopened.getModel(id)?.outputPricePerMillion).toBeUndefined();}finally{reopened.close();}
  });
  test('rejects an attachments directory junction outside the task',async()=>{
    const response=await api('/api/tasks',{title:'junction boundary'});const task=await response.json() as any;const outside=join(directory,'outside');await mkdir(outside,{recursive:true});await writeFile(join(outside,'private.txt'),'private');await rm(join(task.workspacePath,'attachments'),{recursive:true,force:true});await symlink(outside,join(task.workspacePath,'attachments'),process.platform==='win32'?'junction':'dir');const check=await api(`/api/tasks/${task.id}/check-files`,{});expect(check.status).toBe(403);
  });
  test('uses the artifact allowlist for direct file reads as well as listings',async()=>{
    const response=await api('/api/tasks',{title:'protected artifact filenames'});const task=await response.json() as any;for(const name of ['auth.json','models.yml','secrets.json','workbench.sqlite']){await writeFile(join(task.workspacePath,name),'not-public');const file=await api(`/api/tasks/${task.id}/file?path=${encodeURIComponent(name)}`);expect(file.status).toBe(403);}await writeFile(join(task.workspacePath,'artifacts','public.txt'),'public');const allowed=await api(`/api/tasks/${task.id}/file?path=artifacts%2Fpublic.txt`);expect(allowed.status).toBe(200);expect(await allowed.text()).toBe('public');
  });
  test('serves database challenge files in task content while excluding internal state', async () => {
    const response = await api('/api/tasks', { title: 'database attachment' });
    const task = await response.json() as any;
    const publicPaths = ['attachments/challenge.sqlite', 'work/analysis.db', 'artifacts/recovered.db', 'attachments/challenge.sqlite-wal'];
    const privatePaths = ['internal.db', 'workbench.sqlite-shm', '.agent/private.sqlite', 'work/.state/secret.db'];
    for (const path of [...publicPaths, ...privatePaths]) {
      const target = join(task.workspacePath, path);
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, path);
    }
    const listing = await (await api(`/api/tasks/${task.id}/files`)).json() as any[];
    for (const path of publicPaths) {
      expect(listing.some(file => file.path === path)).toBe(true);
      const file = await api(`/api/tasks/${task.id}/file?path=${encodeURIComponent(path)}`);
      expect(file.status).toBe(200);
      expect(await file.text()).toBe(path);
    }
    for (const path of privatePaths) {
      expect(listing.some(file => file.path === path)).toBe(false);
      const file = await api(`/api/tasks/${task.id}/file?path=${encodeURIComponent(path)}`);
      expect([400, 403, 404]).toContain(file.status);
    }
  });
});
