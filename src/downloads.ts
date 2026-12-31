import { mkdir, stat, lstat, realpath, readFile, writeFile, rm, rename, open } from 'node:fs/promises';
import { join, basename, relative, isAbsolute, sep } from 'node:path';
import type { AttachmentRecord, TaskRecord } from './types';
import { Store } from './db';
import { EventBus } from './events';
import { validateHttpUrl, safeError } from './models';

export function safeFileName(value:string):string {
  let name=basename(value.replace(/\\/g,'/')).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/g,'').slice(0,180);
  if(!name||name==='.'||name==='..')name='attachment.bin';
  if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))name='_'+name;return name;
}
export async function fetchDownload(url:string,init:RequestInit={},maxRedirects=6):Promise<Response> {
  let current=validateHttpUrl(url);let headers=new Headers(init.headers);
  for(let i=0;i<=maxRedirects;i++){
    const response=await fetch(current,{...init,headers,redirect:'manual'});
    if(![301,302,303,307,308].includes(response.status))return response;
    const location=response.headers.get('location');await response.body?.cancel();if(!location)throw new Error('下载重定向缺少目标地址。');
    const next=validateHttpUrl(new URL(location,current).toString());
    if(next.origin!==current.origin){const clean=new Headers();for(const key of ['Range','If-Range','Accept']){const value=headers.get(key);if(value)clean.set(key,value);}headers=clean;}
    current=next;
  }throw new Error('下载重定向次数过多。');
}
interface Segment { start:number;end:number;file:string; }
interface Manifest { url:string;total:number;validator:string;segments:Segment[]; }
function inside(root:string,path:string):boolean {const rel=relative(root,path);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep));}
function validManifest(value:any,total:number):value is Manifest {
  if(!value||typeof value.url!=='string'||typeof value.validator!=='string'||value.total!==total||!Array.isArray(value.segments)||value.segments.length<1||value.segments.length>8)return false;
  let next=0;const names=new Set<string>();
  for(const segment of value.segments){if(!segment||!Number.isSafeInteger(segment.start)||!Number.isSafeInteger(segment.end)||segment.start!==next||typeof segment.file!=='string'||!/^part-[0-7]$/.test(segment.file)||names.has(segment.file))return false;if(total===0){if(value.segments.length!==1||segment.start!==0||segment.end!==-1)return false;}else if(segment.end<segment.start||segment.end>=total)return false;names.add(segment.file);next=segment.end+1;}
  return total===0||next===total;
}
async function ensureLocalDirectory(workspaceReal:string,path:string):Promise<string> {const canonical=await realpath(path);if(!inside(workspaceReal,canonical)||(await lstat(path)).isSymbolicLink())throw new Error('下载目录链接不可访问，请恢复题目目录后重试。');return canonical;}
interface DownloadHost {updateTask(id:string,patch:Partial<TaskRecord>):TaskRecord;onReady(id:string):void;}
export class DownloadManager {
  private pending:{taskId:string;attachmentId:string}[]=[];
  private active=new Map<string,{taskId:string;controller:AbortController}>();
  private activePromises=new Set<Promise<void>>();
  private closed=false;
  constructor(private store:Store,private bus:EventBus,private host:DownloadHost){}
  hasTask(taskId:string):boolean {return this.pending.some(job=>job.taskId===taskId)||[...this.active.values()].some(job=>job.taskId===taskId);}
  enqueue(taskId:string) {
    const task=this.store.getTask(taskId);if(!task)throw new Error('任务不存在。');
    if(task.status==='running')throw new Error('任务正在执行，请先取消后再下载。');
    if(this.hasTask(taskId))throw new Error('附件下载尚未完全结束，请等待后重试。');
    const attachments=task.attachments.map(a=>a.status==='completed'?a:{...a,status:'queued' as const,error:undefined,speedBps:0});
    this.host.updateTask(taskId,{attachments,status:attachments.length?'queued':'ready',stage:attachments.length?'等待下载':'附件已就绪',error:undefined});
    for(const item of attachments){if(item.status==='completed')continue;const key=taskId+':'+item.id;const active=this.active.get(key);if((!active||active.controller.signal.aborted)&&!this.pending.some(p=>p.taskId===taskId&&p.attachmentId===item.id))this.pending.push({taskId,attachmentId:item.id});}
    if(attachments.every(a=>a.status==='completed'))this.host.onReady(taskId);else this.pump();
  }
  cancel(taskId:string) {
    this.pending=this.pending.filter(p=>p.taskId!==taskId);for(const active of this.active.values())if(active.taskId===taskId)active.controller.abort();
    const task=this.store.getTask(taskId);if(task)this.host.updateTask(taskId,{status:'cancelled',stage:'已取消，可继续下载',attachments:task.attachments.map(a=>a.status==='completed'?a:{...a,status:'cancelled',speedBps:0})});
  }
  private update(taskId:string,id:string,patch:Partial<AttachmentRecord>) {const task=this.store.getTask(taskId);if(!task)return;this.host.updateTask(taskId,{attachments:task.attachments.map(a=>a.id===id?{...a,...patch}:a)});}
  pump() {
    if(this.closed)return;
    while(this.active.size<this.store.getSettings().maxConcurrentDownloads&&this.pending.length){
      const job=this.pending.shift()!;const key=job.taskId+':'+job.attachmentId;const controller=new AbortController();this.active.set(key,{taskId:job.taskId,controller});
      const promise=this.perform(job.taskId,job.attachmentId,controller.signal).catch(()=>{}).finally(()=>{this.active.delete(key);this.activePromises.delete(promise);this.finishTask(job.taskId);this.pump();});this.activePromises.add(promise);
    }
  }
  private finishTask(taskId:string) {
    if(this.closed)return;const task=this.store.getTask(taskId);if(!task||task.status==='cancelled')return;
    if(this.pending.some(job=>job.taskId===taskId)||[...this.active.values()].some(job=>job.taskId===taskId))return;
    const complete=task.attachments.every(a=>a.status==='completed');if(complete){this.host.updateTask(taskId,{status:'ready',stage:'附件已就绪',error:undefined});this.store.addEvent(taskId,'download','附件已全部下载。');this.host.onReady(taskId);}
    else if(!task.attachments.some(a=>['queued','downloading'].includes(a.status)))this.host.updateTask(taskId,{status:'failed',stage:'附件下载失败',error:'部分附件下载失败。请检查登录状态、链接有效期，或通过来源页下载后手工放入附件目录。'});
  }
  private async perform(taskId:string,id:string,signal:AbortSignal) {
    const task=this.store.getTask(taskId)!;const attachment=task.attachments.find(a=>a.id===id)!;const request=this.store.getAttachmentRequest(taskId,id);if(!request)return;
    const signalWithTimeout=()=>AbortSignal.any([signal,AbortSignal.timeout(120000)]);
    const headers:Record<string,string>={'Accept-Encoding':'identity',...request.headers};
    this.host.updateTask(taskId,{status:'downloading',stage:'正在下载附件'});this.update(taskId,id,{status:'downloading',error:undefined});
    let lastEmit=0;let completed=0;let lastBytes=0;let lastTime=performance.now();
    const report=(force=false)=>{const now=performance.now();if(!force&&now-lastEmit<250)return;const speed=(completed-lastBytes)*1000/Math.max(now-lastTime,1);lastTime=now;lastBytes=completed;lastEmit=now;this.update(taskId,id,{downloadedBytes:completed,speedBps:Math.max(0,Math.round(speed))});};
    try {
      if(safeFileName(attachment.fileName)!==attachment.fileName)throw new Error('附件文件名不安全，请重新创建任务。');
      const outputDir=join(task.workspacePath,'attachments');const partialRoot=join(task.workspacePath,'.downloads');const partialDir=join(partialRoot,id);const manifestPath=join(partialDir,'manifest.json');
      const workspaceReal=await realpath(task.workspacePath);await mkdir(outputDir,{recursive:true});await ensureLocalDirectory(workspaceReal,outputDir);await mkdir(partialRoot,{recursive:true});await ensureLocalDirectory(workspaceReal,partialRoot);await mkdir(partialDir,{recursive:true});const partialReal=await ensureLocalDirectory(workspaceReal,partialDir);
      const outputPath=join(outputDir,attachment.fileName);
      let total=0;let validator='';let canRange=false;
      try{const head=await fetchDownload(request.url,{method:'HEAD',headers,signal:signalWithTimeout()});if(head.ok){total=Number(head.headers.get('content-length')??0);validator=head.headers.get('etag')??head.headers.get('last-modified')??'';canRange=head.headers.get('accept-ranges')?.toLowerCase()==='bytes';}await head.body?.cancel();}catch(error){if(signal.aborted)throw error;}
      if(!Number.isSafeInteger(total)||total<0)total=0;
      let previous:Manifest|undefined;try{if((await lstat(manifestPath)).isSymbolicLink())throw new Error('manifest link');const value=JSON.parse(await readFile(manifestPath,'utf8'));if(validManifest(value,total))previous=value;}catch{}
      const resumable=!!previous&&previous.url===request.url&&previous.total===total&&!!validator&&previous.validator===validator&&canRange;
      const connectionCount=canRange&&total>=4*1024*1024?Math.min(this.store.getSettings().downloadConnections,8):1;
      let manifest:Manifest;
      if(resumable)manifest=previous!;else {await rm(partialDir,{recursive:true,force:true});await mkdir(partialDir,{recursive:true});const chunk=total?Math.ceil(total/connectionCount):0;manifest={url:request.url,total,validator,segments:Array.from({length:connectionCount},(_,i)=>({start:i*chunk,end:total?Math.min(total-1,(i+1)*chunk-1):-1,file:`part-${i}`}))};await writeFile(manifestPath,JSON.stringify(manifest));}
      this.update(taskId,id,{totalBytes:total,connections:manifest.segments.length});
      const sizes=await Promise.all(manifest.segments.map(async segment=>{const path=join(partialDir,segment.file);try{const info=await lstat(path);if(info.isSymbolicLink()||!info.isFile()||!inside(partialReal,await realpath(path)))throw new Error('分片文件链接不可访问，请清理下载缓存后重试。');return info.size;}catch(error){if((error as any)?.code==='ENOENT')return 0;throw error;}}));
      completed=sizes.reduce((a,b)=>a+b,0);report(true);
      const group=new AbortController();const groupSignal=AbortSignal.any([signal,group.signal]);
      const fetchSegment=async(segment:Segment,index:number)=>{
        const segmentPath=join(partialDir,segment.file);let offset=sizes[index];const expected=segment.end>=segment.start&&segment.end>=0?segment.end-segment.start+1:0;
        if(expected&&offset===expected)return;if(expected&&offset>expected){offset=0;await rm(segmentPath,{force:true});}
        for(let attempt=0;attempt<3;attempt++){
          groupSignal.throwIfAborted();let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;let handle:Awaited<ReturnType<typeof open>>|undefined;
          try {
            const range=canRange&&(manifest.segments.length>1||offset>0);const segmentHeaders={...headers,...(range?{Range:`bytes=${segment.start+offset}-${segment.end>=0?segment.end:''}`,...(validator?{'If-Range':validator}:{})}:{})};
            const response=await fetchDownload(request.url,{headers:segmentHeaders,signal:AbortSignal.any([groupSignal,AbortSignal.timeout(120000)])});
            if(range&&response.status!==206){await response.body?.cancel();throw new Error('RANGE_FALLBACK');}
            if(!response.ok){await response.body?.cancel();throw new Error(response.status===401||response.status===403?'附件需要登录或链接已过期，请重新采集或从来源页下载。':`附件服务器返回 HTTP ${response.status}。`);}
            if(range){const match=/^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(response.headers.get('content-range')??'');if(!match||Number(match[1])!==segment.start+offset||(total&&Number(match[3])!==total)||(segment.end>=0&&Number(match[2])!==segment.end)){await response.body?.cancel();throw new Error('RANGE_FALLBACK');}}
            if(!response.body)throw new Error('附件服务器返回了空内容。');
            if(offset){if((await lstat(segmentPath)).isSymbolicLink()||!inside(partialReal,await realpath(segmentPath)))throw new Error('分片路径不可访问。');}else await rm(segmentPath,{force:true});
            handle=await open(segmentPath,offset?'a':'wx');reader=response.body.getReader();
            for(;;){const result=await reader.read();if(result.done)break;groupSignal.throwIfAborted();if(expected&&offset+result.value.byteLength>expected)throw new Error('附件长度与服务器声明不符。');await handle.write(result.value);offset+=result.value.byteLength;completed+=result.value.byteLength;report();}
            if(expected&&offset!==expected)throw new Error('附件连接中断，将尝试续传。');return;
          }catch(error){await reader?.cancel().catch(()=>{});reader=undefined;await handle?.close().catch(()=>{});handle=undefined;if(groupSignal.aborted||safeError(error)==='RANGE_FALLBACK'||attempt===2)throw error;if(!canRange){completed-=offset;offset=0;await rm(segmentPath,{force:true});}await Bun.sleep(150*(attempt+1));}
          finally{await reader?.cancel().catch(()=>{});await handle?.close().catch(()=>{});}
        }
      };
      try{const results=await Promise.allSettled(manifest.segments.map((segment,index)=>fetchSegment(segment,index).catch(error=>{group.abort();throw error;})));const errors=results.filter((r):r is PromiseRejectedResult=>r.status==='rejected').map(r=>r.reason);if(errors.length)throw errors.find(error=>safeError(error)==='RANGE_FALLBACK')??errors[0];}catch(error){group.abort();if(safeError(error)!=='RANGE_FALLBACK')throw error;
        // A server is allowed to ignore Range. Restart once as one complete GET.
        this.update(taskId,id,{connections:1,downloadedBytes:0});completed=0;const response=await fetchDownload(request.url,{headers,signal:signalWithTimeout()});if(!response.ok||!response.body)throw new Error(`附件服务器返回 HTTP ${response.status}。`);
        await rm(join(partialDir,'complete'),{force:true});const handle=await open(join(partialDir,'complete'),'wx');const reader=response.body.getReader();try{for(;;){const result=await reader.read();if(result.done)break;signal.throwIfAborted();await handle.write(result.value);completed+=result.value.length;report();}}finally{await handle.close();await reader.cancel().catch(()=>{});}
        if(total&&completed!==total)throw new Error('附件下载长度不完整，请重试。');await rm(outputPath,{force:true});await rename(join(partialDir,'complete'),outputPath);await rm(partialDir,{recursive:true,force:true});this.update(taskId,id,{status:'completed',totalBytes:completed,downloadedBytes:completed,speedBps:0});return;
      }
      signal.throwIfAborted();
      const tempOutput=outputPath+'.assembling';await rm(tempOutput,{force:true});const destination=await open(tempOutput,'wx');
      try{for(const segment of manifest.segments){const file=Bun.file(join(partialDir,segment.file));const reader=file.stream().getReader();try{for(;;){const result=await reader.read();if(result.done)break;signal.throwIfAborted();await destination.write(result.value);}}finally{await reader.cancel().catch(()=>{});}}}finally{await destination.close();}
      if(total&&completed!==total)throw new Error('附件下载长度不完整，请重试。');
      await rm(outputPath,{force:true});await rename(tempOutput,outputPath);await rm(partialDir,{recursive:true,force:true});
      this.update(taskId,id,{status:'completed',totalBytes:completed,downloadedBytes:completed,speedBps:0,connections:manifest.segments.length});
      this.store.addEvent(taskId,'download',`附件 ${attachment.fileName} 已下载（${completed} B）。`);this.bus.emit({type:'task',id:taskId});
    }catch(error){this.update(taskId,id,{status:signal.aborted?'cancelled':'failed',error:signal.aborted?undefined:safeError(error),speedBps:0});if(!signal.aborted){this.store.addEvent(taskId,'error',safeError(error));this.bus.emit({type:'task',id:taskId});}}
  }
  async close(){this.closed=true;this.pending=[];for(const active of this.active.values())active.controller.abort();await Promise.allSettled([...this.activePromises]);}
}
