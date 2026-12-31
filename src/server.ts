import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentHost, AttachmentInput, AttachmentRecord, Category, Difficulty, Health, ModelRole, RemoteTargetCheck, RoutingConfig, Settings, TaskInput, TaskRecord } from './types';
import { Store } from './db';
import { EventBus } from './events';
import { ModelService, requestModel, safeError, validateHttpUrl } from './models';
import { ModelCatalog } from './model-catalog';
import { DownloadManager, safeFileName } from './downloads';
import { AgentRunner, listArtifacts } from './agent';
import { buildTaskPrompt } from './prompts';
import { checkRemoteTargets, normalizeTargetUrls, saveRemoteChecks } from './remote-targets';
import { deletionInput, rememberTaskWorkspaceRoot, TaskDeletion, TaskDeletionError } from './task-deletion';

const projectRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
class HttpError extends Error {constructor(message:string,readonly status=400){super(message);}}
function json(value:unknown,status=200,headers:Record<string,string>={}){return Response.json(value,{status,headers});}
function boundedInteger(value:unknown,min:number,max:number,label:string):number {if(typeof value!=='number'||!Number.isInteger(value)||value<min||value>max)throw new HttpError(`${label} 必须在 ${min} 到 ${max} 之间。`);return value;}
function loopback(host:string){return ['127.0.0.1','localhost','[::1]','::1'].includes(host.toLowerCase());}
function within(root:string,path:string){const rel=relative(root,path);return rel===''||(!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel));}
async function bodyJson(request:Request):Promise<any>{if(!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))throw new HttpError('请求必须使用 application/json。',415);if(Number(request.headers.get('content-length')??0)>1048576)throw new HttpError('请求内容过大。',413);const text=await request.text();if(text.length>1048576)throw new HttpError('请求内容过大。',413);try{const value=JSON.parse(text||'{}');if(!value||typeof value!=='object'||Array.isArray(value))throw 0;return value;}catch{throw new HttpError('请求内容不是有效 JSON 对象。');}}
async function probeOmp(command:string):Promise<Health['omp']> {const path=Bun.which(command)??(isAbsolute(command)&&existsSync(command)?command:'');if(!path)return {available:false,version:'',path:command};try{const proc=Bun.spawn([path,'--version'],{stdout:'pipe',stderr:'pipe'});const timer=setTimeout(()=>proc.kill(),3000);const [output,code]=await Promise.all([new Response(proc.stdout).text(),proc.exited]);clearTimeout(timer);return {available:code===0,version:output.trim().slice(0,100),path};}catch{return {available:false,version:'',path:command};}}

export async function createApp(options:{dataDir?:string;port?:number;hostname?:string;modelCatalog?:ModelCatalog}={}) {
  const hostname=options.hostname??'127.0.0.1';if(!loopback(hostname))throw new Error('工作台只允许监听本机回环地址。');
  const dataDir=resolve(options.dataDir??join(projectRoot,'.data'));const store=new Store(dataDir);
  try {
  const bus=new EventBus();const models=new ModelService(store);
  const assignUniquePrimaryModel=()=>{
    const routing=store.getRouting();
    if(routing.primaryModelId)return;
    const candidates=store.listModels().filter(model=>model.enabled&&model.supportsTools);
    if(candidates.length!==1)return;
    store.setConfig('routing',{...routing,primaryModelId:candidates[0].id});
    bus.emit({type:'routing'});
  };
  const modelCatalog=options.modelCatalog??new ModelCatalog({cachePath:join(dataDir,'model-catalog.json')});
  if(!store.getConfig<Settings|null>('settings',null))store.setConfig('settings',{...store.getSettings(),workspaceRoot:options.dataDir?join(dataDir,'workspace'):join(projectRoot,'workspace')});
  await mkdir(store.getSettings().workspaceRoot,{recursive:true});
  await rememberTaskWorkspaceRoot(store,store.getSettings().workspaceRoot);
  let pairing=store.getConfig<string>('pairing','');if(!pairing){pairing=crypto.randomUUID()+crypto.randomUUID();store.setConfig('pairing',pairing);}
  const updateTask=(id:string,patch:Partial<TaskRecord>)=>{const task=store.getTask(id);if(!task)throw new HttpError('任务不存在。',404);const updated=store.saveTask({...task,...patch,id,updatedAt:new Date().toISOString()});bus.emit({type:'task',id});return updated;};
  const host:AgentHost={getTask:id=>store.getTask(id),updateTask,addEvent:(id,kind,message)=>{const event=store.addEvent(id,kind,message);bus.emit({type:'task',id});return event;},getEvents:id=>store.getEvents(id),getRouting:()=>store.getRouting(),getSettings:()=>store.getSettings(),resolveModel:id=>models.resolve(id),requestModel};
  const runner=new AgentRunner(host);const runs=new Map<string,Promise<void>>();
  const remoteProbes=new Map<string,{controller:AbortController;promise:Promise<RemoteTargetCheck[]>}>();
  const taskOperations=new Set<string>();
  const operationPromises=new Set<Promise<unknown>>();
  const deletion=new TaskDeletion(store,{projectRoot,isBusy:id=>runs.has(id)||remoteProbes.has(id)||runner.isBusy(id)||downloads.hasTask(id)||taskOperations.has(id),onDeleted:id=>bus.emit({type:'task',id})});
  const assertTaskUnlocked=(id:string)=>{if(deletion.hasTask(id))throw new HttpError('题目正在删除，请等待操作结束。',409);};
  const assertTaskIdle=(id:string)=>{assertTaskUnlocked(id);if(taskOperations.has(id)||runner.isBusy(id)||downloads.hasTask(id)||runs.has(id)||remoteProbes.has(id))throw new HttpError('题目操作尚未完全结束，请稍后重试。',409);};
  const taskOperation=<T>(id:string,operation:()=>Promise<T>):Promise<T>=>{assertTaskIdle(id);taskOperations.add(id);const promise=operation().finally(()=>{taskOperations.delete(id);operationPromises.delete(promise);});operationPromises.add(promise);return promise;};
  const startRun=(id:string,allowShell?:boolean)=>{assertTaskIdle(id);const task=store.getTask(id);if(!task)throw new HttpError('任务不存在。',404);if(remoteProbes.has(id))throw new HttpError('请等待远程连通性检查结束后再执行。',409);if(task.status==='running'||runs.has(id))throw new HttpError('任务已在运行。',409);if(task.attachments.some(a=>a.status!=='completed'))throw new HttpError('请先完成附件下载。',409);if(allowShell!==undefined&&typeof allowShell!=='boolean')throw new HttpError('本地命令授权必须是布尔值。');const run=runner.run(id,{allowShell:allowShell??task.allowShell}).catch(error=>{const current=store.getTask(id);if(current&&current.status!=='cancelled')updateTask(id,{status:'failed',stage:'执行失败',error:safeError(error)});host.addEvent(id,'error',safeError(error));}).finally(()=>runs.delete(id));runs.set(id,run);};
  const downloads=new DownloadManager(store,bus,{updateTask,onReady:id=>{const task=store.getTask(id);if(!task?.autoRun)return;try{startRun(id);}catch{/* stay ready for a manual run */}}});
  let ompProbe=await probeOmp(store.getSettings().ompPath);
  const health=():Health=>({status:'ok',version:'0.1.0',bunVersion:Bun.version,omp:ompProbe,aria2Available:!!Bun.which('aria2c'),workspaceRoot:store.getSettings().workspaceRoot});
  async function createTask(input:TaskInput):Promise<TaskRecord>{
    if(typeof input.title!=='string'||!input.title.trim()||input.title.length>240)throw new HttpError('请输入不超过 240 字的题目名称。');
    if(input.description!==undefined&&(typeof input.description!=='string'||input.description.length>200000))throw new HttpError('题面内容过长或格式不正确。');
    const categories:Category[]=['auto','web','pwn','reverse','forensics','misc','crypto'];const difficulties:Difficulty[]=['unknown','easy','medium','hard'];
    if(input.category&&!categories.includes(input.category))throw new HttpError('题目分类无效。');if(input.difficulty&&!difficulties.includes(input.difficulty))throw new HttpError('难度标记无效。');
    const sourceUrl=input.sourceUrl?.trim()??'';if(sourceUrl)validateHttpUrl(sourceUrl);
    const targetUrls=normalizeTargetUrls(input.targetUrls);
    if(input.attachments!==undefined&&!Array.isArray(input.attachments))throw new HttpError('附件格式不正确。');if((input.attachments?.length??0)>50)throw new HttpError('单个任务最多添加 50 个附件。');
    const inputs:AttachmentInput[]=[];const usedNames=new Set<string>();
    for(const raw of input.attachments??[]){if(!raw||typeof raw.url!=='string')throw new HttpError('附件 URL 无效。');const url=validateHttpUrl(raw.url);const headers:Record<string,string>={};
      if(raw.headers!==undefined){if(!raw.headers||typeof raw.headers!=='object'||Array.isArray(raw.headers)||Object.keys(raw.headers).length>32)throw new HttpError('附件请求头无效。');for(const [key,value]of Object.entries(raw.headers)){if(typeof value!=='string'||value.length>16000||/[\r\n]/.test(key+value)||/^(host|connection|content-length|range|if-range|accept-encoding)$/i.test(key))throw new HttpError('附件包含不支持的请求头。');headers[key]=value;}}
      let urlName='';try{urlName=decodeURIComponent(url.pathname.split('/').pop()??'');}catch{}
      let fileName=safeFileName(raw.fileName??urlName);if(usedNames.has(fileName.toLowerCase())){const index=fileName.lastIndexOf('.');fileName=index>0?fileName.slice(0,index)+'-'+crypto.randomUUID().slice(0,6)+fileName.slice(index):fileName+'-'+crypto.randomUUID().slice(0,6);}usedNames.add(fileName.toLowerCase());inputs.push({url:url.toString(),fileName,headers});}
    const id=crypto.randomUUID();const title=input.title.trim();const folder=safeFileName(title).slice(0,48)+'-'+id.slice(0,8);const workspaceRoot=resolve(store.getSettings().workspaceRoot);const workspacePath=join(workspaceRoot,folder);
    await mkdir(join(workspacePath,'attachments'),{recursive:true});await mkdir(join(workspacePath,'work'),{recursive:true});await mkdir(join(workspacePath,'artifacts'),{recursive:true});
    const attachments:AttachmentRecord[]=inputs.map(i=>({id:crypto.randomUUID(),url:i.url,fileName:i.fileName!,status:'queued',totalBytes:0,downloadedBytes:0,speedBps:0,connections:1}));const timestamp=new Date().toISOString();
    const task:TaskRecord={id,title,description:input.description??'',sourceUrl,category:input.category??'auto',difficulty:input.difficulty??'unknown',difficultyReason:input.difficulty&&input.difficulty!=='unknown'?'用户标记':'等待分析',status:attachments.length?'queued':'ready',stage:attachments.length?'等待下载':'等待执行',attachments,targetUrls,targetChecks:[],workspacePath,modelId:null,allowShell:input.allowShell===true,autoRun:input.autoRun===true,resultSummary:'',createdAt:timestamp,updatedAt:timestamp};
    store.saveTask(task);inputs.forEach((request,index)=>store.saveAttachmentRequest(id,attachments[index].id,request));await writeFile(join(workspacePath,'challenge.json'),JSON.stringify({title,description:task.description,sourceUrl,category:task.category,difficulty:task.difficulty,targetUrls,attachments:attachments.map(a=>({fileName:a.fileName,url:a.url}))},null,2),'utf8');host.addEvent(id,'info','任务已创建。');if(attachments.length)downloads.enqueue(id);else if(task.autoRun)startRun(id);return store.getTask(id)!;
  }
  if(existsSync(join(projectRoot,'src/client/app.ts'))){await mkdir(join(projectRoot,'public/assets'),{recursive:true});const build=await Bun.build({entrypoints:[join(projectRoot,'src/client/app.ts')],outdir:join(projectRoot,'public/assets'),target:'browser',naming:'app.js',minify:true});if(!build.success)throw new Error('前端构建失败：'+build.logs.map(String).join('\n'));}
  async function api(request:Request,url:URL):Promise<Response>{
    const path=url.pathname;const method=request.method;
    if(method==='GET'&&path==='/api/health')return json({...health(),service:'ctf-workbench'});
    if(method==='GET'&&path==='/api/bootstrap')return json({models:store.listModels(),routing:store.getRouting(),settings:store.getSettings(),tasks:store.listTasks(),health:health()});
    if(method==='GET'&&path==='/api/models')return json(store.listModels());
    if(method==='POST'&&path==='/api/model-catalog/lookup'){
      const input=await bodyJson(request);
      if(typeof input.modelId!=='string'||!input.modelId.trim()||input.modelId.length>250||/[\u0000-\u001f\u007f]/.test(input.modelId))throw new HttpError('请输入有效的 Model ID 后查询上下文窗口。');
      if(input.baseUrl!==undefined&&typeof input.baseUrl!=='string')throw new HttpError('Base URL 必须是文本。');
      if(input.baseUrl){const parsed=validateHttpUrl(input.baseUrl);if(parsed.search||parsed.hash)throw new HttpError('Base URL 不应包含查询参数或片段。');}
      if(input.protocol!==undefined&&!['openai-chat','openai-responses','gemini','anthropic'].includes(input.protocol))throw new HttpError('不支持的模型接口协议。');
      return json(await modelCatalog.lookup({modelId:input.modelId.trim(),baseUrl:input.baseUrl,protocol:input.protocol}));
    }
    if(method==='POST'&&path==='/api/models/discover')return json(await models.discover(await bodyJson(request)));
    if(method==='POST'&&path==='/api/models'){const model=await models.save(await bodyJson(request));bus.emit({type:'model',id:model.id});assignUniquePrimaryModel();return json(model,201);}
    const modelMatch=/^\/api\/models\/([^/]+)(\/test)?$/.exec(path);
    if(modelMatch){const id=modelMatch[1];if(!store.getModel(id))throw new HttpError('模型不存在。',404);if(method==='POST'&&modelMatch[2])return json(await models.test(id,(await bodyJson(request)).tools===true));if(method==='PATCH'&&!modelMatch[2]){const model=await models.save(await bodyJson(request),id);bus.emit({type:'model',id});assignUniquePrimaryModel();return json(model);}if(method==='DELETE'&&!modelMatch[2]){store.deleteModel(id);const routing=store.getRouting();for(const key of ['triageModelId','primaryModelId','escalationModelId','writeupModelId'] as const)if(routing[key]===id)routing[key]=null;store.setConfig('routing',routing);bus.emit({type:'model',id});bus.emit({type:'routing'});return json({ok:true});}}
    if(method==='GET'&&path==='/api/routing')return json(store.getRouting());
    if(method==='PUT'&&path==='/api/routing'){const input=await bodyJson(request);const routing=store.getRouting();for(const key of ['triageModelId','primaryModelId','escalationModelId','writeupModelId'] as const){if(input[key]!==undefined){if(input[key]!==null&&(!store.getModel(input[key])||!store.getModel(input[key])!.enabled))throw new HttpError('路由中包含不存在或已停用的模型。');routing[key]=input[key];}}if(input.autoEscalate!==undefined){if(typeof input.autoEscalate!=='boolean')throw new HttpError('自动升级配置无效。');routing.autoEscalate=input.autoEscalate;}if(input.maxAttempts!==undefined)routing.maxAttempts=boundedInteger(input.maxAttempts,1,5,'最大尝试次数');if(input.maxTaskSeconds!==undefined)routing.maxTaskSeconds=boundedInteger(input.maxTaskSeconds,30,86400,'任务超时');if(input.maxTaskCostUsd!==undefined){if(typeof input.maxTaskCostUsd!=='number'||!Number.isFinite(input.maxTaskCostUsd)||input.maxTaskCostUsd<=0||input.maxTaskCostUsd>10000)throw new HttpError('任务预算必须大于 0 且不超过 10000 USD。');routing.maxTaskCostUsd=input.maxTaskCostUsd;}store.setConfig('routing',routing);bus.emit({type:'routing'});return json(routing);}
    if(method==='GET'&&path==='/api/settings')return json(store.getSettings());
    if(method==='PUT'&&path==='/api/settings'){const input=await bodyJson(request);const settings=store.getSettings();if(input.workspaceRoot!==undefined){if(typeof input.workspaceRoot!=='string'||!isAbsolute(input.workspaceRoot))throw new HttpError('保存目录必须是绝对路径。');settings.workspaceRoot=resolve(input.workspaceRoot);await mkdir(settings.workspaceRoot,{recursive:true});await rememberTaskWorkspaceRoot(store,settings.workspaceRoot);}if(input.ompPath!==undefined){if(typeof input.ompPath!=='string'||!input.ompPath.trim()||input.ompPath.length>1000)throw new HttpError('omp 路径无效。');settings.ompPath=input.ompPath.trim();}if(input.maxConcurrentDownloads!==undefined)settings.maxConcurrentDownloads=boundedInteger(input.maxConcurrentDownloads,1,12,'并发下载数');if(input.downloadConnections!==undefined)settings.downloadConnections=boundedInteger(input.downloadConnections,1,8,'单文件连接数');store.setConfig('settings',settings);ompProbe=await probeOmp(settings.ompPath);downloads.pump();bus.emit({type:'settings'});return json(settings);}
    if(method==='POST'&&path==='/api/tasks/clear'){const input=deletionInput(await bodyJson(request));return json(await deletion.deleteTasks(input.taskIds,input.deleteFiles));}
    if(method==='GET'&&path==='/api/tasks')return json(store.listTasks());
    if(method==='POST'&&(path==='/api/tasks'||path==='/api/capture'))return json(await createTask(await bodyJson(request)),201);
    if(method==='GET'&&path==='/api/pairing')return json({token:pairing,endpoint:`http://${hostname==='::1'?'[::1]':hostname}:${server.port}/api/capture`});
    if(method==='GET'&&path==='/api/events')return bus.stream(request.signal);
    const taskMatch=/^\/api\/tasks\/([^/]+)(?:\/([^/]+))?$/.exec(path);
    if(taskMatch){const id=taskMatch[1];const action=taskMatch[2];let task=store.getTask(id);if(!task)throw new HttpError('任务不存在。',404);
      if(method==='DELETE'&&!action){const input=deletionInput(await bodyJson(request),id);return json(await deletion.deleteTasks(input.taskIds,input.deleteFiles));}
      if(method==='GET'&&!action)return json(task);
      if(method==='GET'&&action==='events')return json(store.getEvents(id));
      if(method==='GET'&&action==='files'){const artifacts=await listArtifacts(task.workspacePath);return json(artifacts.filter(a=>!a.path.split(/[\\/]/).some(part=>part.startsWith('.'))));}
      if(method==='GET'&&action==='file'){const filePath=url.searchParams.get('path')??'';if(!filePath||filePath.split(/[\\/]/).some(part=>part.startsWith('.')||part.includes(':')))throw new HttpError('文件路径不可访问。',403);const normalized=filePath.replace(/\\/g,'/');if(!(await listArtifacts(task.workspacePath)).some(artifact=>artifact.path===normalized))throw new HttpError('文件不可作为公开产物读取。',403);const resolvedPath=resolve(task.workspacePath,filePath);if(!within(task.workspacePath,resolvedPath))throw new HttpError('文件路径不可访问。',403);let actual:string;try{actual=await realpath(resolvedPath);}catch{throw new HttpError('文件不存在。',404);}const actualRoot=await realpath(task.workspacePath);if(!within(actualRoot,actual))throw new HttpError('文件路径不可访问。',403);if(!(await stat(actual)).isFile())throw new HttpError('文件不存在。',404);const headers:Record<string,string>={'Content-Type':'text/plain; charset=utf-8','X-Content-Type-Options':'nosniff'};if(url.searchParams.get('download')==='1'){headers['Content-Type']='application/octet-stream';headers['Content-Disposition']=`attachment; filename*=UTF-8''${encodeURIComponent(basename(actual))}`;}return new Response(Bun.file(actual),{headers});}
      if(method==='POST'){const input=await bodyJson(request);assertTaskUnlocked(id);task=store.getTask(id);if(!task)throw new HttpError('任务不存在。',404);if(action==='prompt'){const role:ModelRole=['triage','primary','escalation','writeup'].includes(input.role)?input.role:'primary';return json({prompt:buildTaskPrompt(task,role),modelId:store.getRouting()[`${role}ModelId`],role});}
        if(action==='check-targets'){
          assertTaskIdle(id);
          if(['running','downloading','queued'].includes(task.status)||runs.has(id))throw new HttpError('请等待当前执行或下载结束后再检查远程实例。',409);
          if(remoteProbes.has(id))throw new HttpError('远程连通性检查正在进行。',409);
          if(remoteProbes.size>=2)throw new HttpError('当前已有两个任务正在检查远程连通性，请稍后重试。',429);
          if(!task.targetUrls.length)throw new HttpError('当前任务没有远程实例地址。');
          const controller=new AbortController();
          host.addEvent(id,'info',`开始检查 ${task.targetUrls.length} 个远程实例的 HTTP 连通性。`);
          const promise=(async()=>{const checks=await checkRemoteTargets(task.targetUrls,{signal:controller.signal});await saveRemoteChecks(task.workspacePath,checks);updateTask(id,{targetChecks:checks});host.addEvent(id,'result',`远程连通性检查结束：${checks.filter(check=>check.reachable).length}/${checks.length} 个实例返回 HTTP 响应；仅记录连通性，未验证解题结果。`);return checks;})().finally(()=>remoteProbes.delete(id));
          remoteProbes.set(id,{controller,promise});
          return json({checks:await promise});
        }
        if(action==='check-files'){return json(await taskOperation(id,async()=>{if(['running','downloading','queued'].includes(task.status))throw new HttpError('请先等待执行或下载结束。',409);const taskRoot=await realpath(task.workspacePath);const attachmentRoot=await realpath(join(task.workspacePath,'attachments'));if(!within(taskRoot,attachmentRoot))throw new HttpError('附件目录链接指向了任务工作目录之外，请恢复目录后重试。',403);const attachments=await Promise.all(task.attachments.map(async attachment=>{const missing={...attachment,status:'failed' as const,downloadedBytes:0,speedBps:0,error:'本地附件缺失或路径不可访问，请补充文件后再次检查。'};try{const actual=await realpath(join(attachmentRoot,attachment.fileName));if(!within(attachmentRoot,actual))return missing;const info=await stat(actual);if(!info.isFile())return missing;return {...attachment,status:'completed' as const,totalBytes:info.size,downloadedBytes:info.size,speedBps:0,error:undefined};}catch{return missing;}}));const complete=attachments.every(attachment=>attachment.status==='completed');const updated=updateTask(id,{attachments,...(complete?{status:'ready',stage:'本地附件已归档',error:undefined}:{status:'needs_input',stage:'部分附件仍未就绪',error:'请补充缺失附件后再次检查，或重新下载。'})});host.addEvent(id,'info','已检查用户补充的本地附件，未核对远端完整性。');return updated;}));}
        if(action==='run'){startRun(id,input.allowShell);return json({ok:true});}
        if(action==='download'){assertTaskIdle(id);if(remoteProbes.has(id))throw new HttpError('请等待远程连通性检查结束后再下载。',409);downloads.enqueue(id);return json({ok:true});}
        if(action==='cancel'){remoteProbes.get(id)?.controller.abort();downloads.cancel(id);runner.cancel(id);host.addEvent(id,'info','任务已取消。');return json({ok:true});}
        if(action==='retry'){assertTaskIdle(id);if(remoteProbes.has(id))throw new HttpError('请等待远程连通性检查结束后再重试。',409);if(task.status==='running')throw new HttpError('任务已在运行。',409);if(task.attachments.some(a=>a.status!=='completed'))downloads.enqueue(id);else startRun(id);return json({ok:true});}
        if(action==='writeup'){assertTaskIdle(id);if(['running','downloading','queued'].includes(task.status)||remoteProbes.has(id))throw new HttpError('请等待当前执行或远程检查结束后再生成 WP。',409);return json({path:await taskOperation(id,()=>runner.generateWriteup(id))});}
      }
    }throw new HttpError('接口不存在。',404);
  }
  const server=Bun.serve({hostname,port:options.port??Number(process.env.CTF_PORT??4317),idleTimeout:0,async fetch(request){const url=new URL(request.url);let captureCors:Record<string,string>={};try{
    const hostHeader=request.headers.get('host')??url.host;let parsedHost:URL;try{parsedHost=new URL('http://'+hostHeader);}catch{throw new HttpError('Host 不被允许。',403);}if(!loopback(parsedHost.hostname))throw new HttpError('Host 不被允许。',403);
    const origin=request.headers.get('origin');const capture=url.pathname==='/api/capture';const extensionOrigin=!!origin&&/^(chrome|moz)-extension:\/\/[a-zA-Z0-9-]+$/.test(origin);
    if(capture&&extensionOrigin)captureCors={'Access-Control-Allow-Origin':origin!,'Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Allow-Headers':'authorization, content-type','Vary':'Origin'};
    if(capture){if(origin&&!extensionOrigin&&origin!==url.origin)throw new HttpError('采集来源不被允许。',403);if(request.method==='OPTIONS'){if(!extensionOrigin)throw new HttpError('预检来源不被允许。',403);return new Response(null,{status:204,headers:captureCors});}if(request.headers.get('authorization')!==`Bearer ${pairing}`)throw new HttpError('采集配对码无效，请从设置页重新复制。',401);}
    else {if(origin&&origin!==url.origin)throw new HttpError('不允许跨站请求本地工作台。',403);if(request.headers.get('sec-fetch-site')==='cross-site')throw new HttpError('不允许跨站请求本地工作台。',403);}
    let response:Response;if(url.pathname.startsWith('/api/'))response=await api(request,url);else {if(request.method!=='GET'&&request.method!=='HEAD')throw new HttpError('请求方法不支持。',405);const allowed=url.pathname==='/'||url.pathname==='/index.html'?'index.html':url.pathname==='/styles.css'?'styles.css':url.pathname==='/assets/app.js'?'assets/app.js':null;if(!allowed)throw new HttpError('页面不存在。',404);const file=Bun.file(join(projectRoot,'public',allowed));if(!await file.exists())throw new HttpError('页面尚未构建完成，请稍后重试。',503);response=new Response(request.method==='HEAD'?null:file,{headers:{'Content-Type':allowed.endsWith('.css')?'text/css; charset=utf-8':allowed.endsWith('.js')?'text/javascript; charset=utf-8':'text/html; charset=utf-8'}});}
    const wrapped=new Response(response.body,response);for(const[key,value]of Object.entries(captureCors))wrapped.headers.set(key,value);wrapped.headers.set('X-Content-Type-Options','nosniff');wrapped.headers.set('X-Frame-Options','DENY');wrapped.headers.set('Referrer-Policy','no-referrer');wrapped.headers.set('Cache-Control','no-store');wrapped.headers.set('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");return wrapped;
  }catch(error){return json(error instanceof TaskDeletionError&&error.result?error.result:{error:safeError(error)},error instanceof HttpError||error instanceof TaskDeletionError?error.status:400,captureCors);}}});
  // Recover tasks and migrate routing only after acquiring the port. A duplicate
  // launch must never change the configuration or tasks of the existing process.
  try {
    for(const task of store.listTasks()){if(['running','downloading','queued'].includes(task.status)){store.saveTask({...task,status:'needs_input',stage:'上次运行已中断，可重试',updatedAt:new Date().toISOString(),attachments:task.attachments.map(a=>['downloading','queued'].includes(a.status)?{...a,status:'cancelled',speedBps:0}:a)});}}
    assignUniquePrimaryModel();
  } catch(error) { server.stop(true); throw error; }
  return {server,async close(){for(const probe of remoteProbes.values())probe.controller.abort();for(const task of store.listTasks())if(task.status==='running')runner.cancel(task.id);await downloads.close();await Promise.allSettled([...runs.values(),...operationPromises,...Array.from(remoteProbes.values(),probe=>probe.promise)]);server.stop(true);store.close();}};
  } catch(error) { store.close();throw error; }
}
if(import.meta.main)await (await import('./launch')).runCli(createApp);
