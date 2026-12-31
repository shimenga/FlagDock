import type { ModelConfig, ModelDiscoveryInput, ModelDiscoveryResult, ModelInput, ModelRequest, ModelResponse, ModelTestResult, ResolvedModel, Protocol } from './types';
import { Store } from './db';
import { protectSecret, revealSecret } from './secrets';
import { discoverModels } from './model-discovery';

const protocols:Protocol[]=['openai-chat','openai-responses','gemini','anthropic'];
function integer(value:unknown,fallback:number,min:number,max:number) { if(value===undefined)return fallback; if(typeof value!=='number'||!Number.isInteger(value)||value<min||value>max)throw new Error(`数值必须在 ${min} 到 ${max} 之间。`);return value; }
function price(value:unknown,old?:number):number|undefined {if(value===undefined)return old;if(value===null)return undefined;if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>1000000)throw new Error('模型价格必须是非负数，单位为 USD/百万 token。');return value;}
export function safeError(error:unknown, secret=''):string { let text=error instanceof Error?error.message:'操作失败，请重试。';if(secret)text=text.split(secret).join('[已隐藏]');return text.replace(/(Bearer\s+)[^\s"']+/gi,'$1[已隐藏]').replace(/(?:sk|key)-[A-Za-z0-9_-]{12,}/g,'[已隐藏]').slice(0,400); }
export function validateHttpUrl(value:string):URL { let url:URL;try{url=new URL(value);}catch{throw new Error('请输入有效的 HTTP(S) 地址。');} if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error('地址仅支持 HTTP(S)，请勿在地址中嵌入登录凭据。');return url; }
export class ModelService {
  constructor(private store:Store) {}
  async discover(input:ModelDiscoveryInput):Promise<ModelDiscoveryResult> {
    for(const field of ['protocol','baseUrl','apiKey','modelConfigId'] as const)if(input[field]!==undefined&&typeof input[field]!=='string')throw new Error('模型协议、地址、配置 ID 和 API Key 必须是文本。');
    if(input.clearApiKey!==undefined&&typeof input.clearApiKey!=='boolean')throw new Error('清除 API Key 的配置无效。');
    if(input.apiKey&&input.apiKey.length>10000)throw new Error('API Key 过长。');
    const old=input.modelConfigId?this.store.getModel(input.modelConfigId):undefined;
    if(input.modelConfigId&&!old)throw new Error('要读取凭据的模型配置不存在。');
    const protocol=input.protocol??old?.protocol??'openai-chat';if(!protocols.includes(protocol))throw new Error('不支持的接口协议。');
    const baseUrl=(input.baseUrl??old?.baseUrl??'').trim();
    const timeoutMs=integer(input.timeoutMs,old?.timeoutMs??15000,1000,600000);
    const apiKey=input.clearApiKey?'':input.apiKey?.trim()||(old?await revealSecret(this.store.getModelSecret(old.id)):'');
    return discoverModels({protocol,baseUrl,apiKey,timeoutMs});
  }
  async save(input:Partial<ModelInput>,id?:string):Promise<ModelConfig> {
    const old=id?this.store.getModel(id):undefined;if(id&&!old)throw new Error('模型不存在。');
    for(const field of ['name','modelId','baseUrl','apiKey'] as const)if(input[field]!==undefined&&typeof input[field]!=='string')throw new Error('模型名称、地址、ID 和 API Key 必须是文本。');
    for(const field of ['enabled','clearApiKey','supportsTools','supportsVision'] as const)if(input[field]!==undefined&&typeof input[field]!=='boolean')throw new Error('模型开关配置无效。');
    if(input.tags!==undefined&&(!Array.isArray(input.tags)||input.tags.some(value=>typeof value!=='string')))throw new Error('模型标签必须是文本列表。');
    const name=(input.name??old?.name??'').trim();const modelId=(input.modelId??old?.modelId??'').trim();const baseUrl=(input.baseUrl??old?.baseUrl??'').trim().replace(/\/+$/,'');
    if(!name||name.length>120||!modelId||modelId.length>250)throw new Error('请填写模型名称与 Model ID。');
    const url=validateHttpUrl(baseUrl);if(url.search||url.hash)throw new Error('Base URL 不应包含查询参数，请将密钥填入 API Key。');
    const protocol=input.protocol??old?.protocol??'openai-chat';if(!protocols.includes(protocol))throw new Error('不支持的接口协议。');
    let secret=old?this.store.getModelSecret(old.id):'';if(input.clearApiKey)secret='';else if(input.apiKey?.trim()) {if(input.apiKey.length>10000)throw new Error('API Key 过长。');secret=await protectSecret(input.apiKey.trim());}
    const timestamp=new Date().toISOString();
    const model:ModelConfig={id:old?.id??crypto.randomUUID(),name,modelId,baseUrl,protocol,enabled:input.enabled??old?.enabled??true,apiKeyConfigured:!!secret,timeoutMs:integer(input.timeoutMs,old?.timeoutMs??60000,1000,600000),concurrency:integer(input.concurrency,old?.concurrency??1,1,16),contextWindow:integer(input.contextWindow,old?.contextWindow??128000,1024,10000000),maxOutputTokens:integer(input.maxOutputTokens,old?.maxOutputTokens??8192,32,1000000),supportsTools:input.supportsTools??old?.supportsTools??true,supportsVision:input.supportsVision??old?.supportsVision??false,tags:(input.tags??old?.tags??[]).filter(v=>typeof v==='string').slice(0,12).map(v=>v.slice(0,40)),createdAt:old?.createdAt??timestamp,updatedAt:timestamp};
    model.inputPricePerMillion=price(input.inputPricePerMillion,old?.inputPricePerMillion);model.outputPricePerMillion=price(input.outputPricePerMillion,old?.outputPricePerMillion);
    this.store.saveModel(model,secret);return model;
  }
  async resolve(id:string):Promise<ResolvedModel> {const model=this.store.getModel(id);if(!model)throw new Error('所选模型不存在，请重新配置路由。');if(!model.enabled)throw new Error('所选模型已停用。');return {...model,apiKey:await revealSecret(this.store.getModelSecret(id))};}
  async test(id:string,tools=false):Promise<ModelTestResult> {const start=performance.now();let key='';try {const model=await this.resolve(id);key=model.apiKey;const result=await requestModel(model,{system:'You are testing an API connection. Do not solve any task.',prompt:tools?'Call connection_check with ok=true. Do not respond with prose.':'Reply exactly: CONNECTION_OK',tools,maxOutputTokens:128});return {ok:tools?result.toolCalling:!!result.text,latencyMs:Math.round(performance.now()-start),message:tools?(result.toolCalling?'工具调用测试通过。':'接口已响应，但未返回工具调用。'):(result.text?'连接测试通过。':'接口已响应，但没有返回可识别的文本。'),...(tools?{toolCalling:result.toolCalling}:{})};}catch(error){return {ok:false,latencyMs:Math.round(performance.now()-start),message:safeError(error,key),...(tools?{toolCalling:false}:{})};}}
}
function endpoint(base:string,suffix:string) { return base.endsWith(suffix)?base:base+suffix; }
interface ModelWaiter { limit:number; signal:AbortSignal; grant:()=>void; abort:()=>void; }
interface ModelSlots { active:number; queue:ModelWaiter[]; }
const modelSlots=new Map<string,ModelSlots>();
function acquireModel(model:ResolvedModel,signal:AbortSignal):Promise<()=>void> {
  if(signal.aborted)return Promise.reject(new Error('模型请求已取消或超时。'));
  let state=modelSlots.get(model.id);if(!state){state={active:0,queue:[]};modelSlots.set(model.id,state);}
  const slots=state;
  const drain=()=>{
    while(slots.queue.length&&slots.active<slots.queue[0].limit){const waiter=slots.queue.shift()!;waiter.signal.removeEventListener('abort',waiter.abort);if(waiter.signal.aborted)waiter.abort();else waiter.grant();}
    if(!slots.active&&!slots.queue.length&&modelSlots.get(model.id)===slots)modelSlots.delete(model.id);
  };
  return new Promise((resolve,reject)=>{
    const waiter:ModelWaiter={limit:Math.max(1,model.concurrency),signal,grant(){slots.active++;let released=false;resolve(()=>{if(released)return;released=true;slots.active--;drain();});},abort(){const index=slots.queue.indexOf(waiter);if(index>=0)slots.queue.splice(index,1);reject(new Error('模型请求已取消或超时。'));drain();}};
    slots.queue.push(waiter);signal.addEventListener('abort',waiter.abort,{once:true});drain();
  });
}
export async function withModelSlot<T>(model:ResolvedModel,signal:AbortSignal,operation:()=>Promise<T>):Promise<T> {
  let release:()=>void;try{release=await acquireModel(model,signal);}catch{throw new Error('请求已取消或等待超时。');}
  try{if(signal.aborted)throw new Error('请求已取消或超时。');return await operation();}finally{release();}
}
export async function requestModel(model:ResolvedModel,request:ModelRequest):Promise<ModelResponse> {
  const timeout=AbortSignal.timeout(model.timeoutMs);const signal=request.signal?AbortSignal.any([request.signal,timeout]):timeout;
  return withModelSlot(model,signal,()=>requestModelDirect(model,{...request,signal}));
}
async function requestModelDirect(model:ResolvedModel,request:ModelRequest):Promise<ModelResponse> {
  const timeout=AbortSignal.timeout(model.timeoutMs);const signal=request.signal?AbortSignal.any([request.signal,timeout]):timeout;
  const headers:Record<string,string>={'Content-Type':'application/json'};
  const maxTokens=Math.min(request.maxOutputTokens??model.maxOutputTokens,model.maxOutputTokens);
  const functionDefinition={name:'connection_check',description:'Confirm that the tool calling interface works.',parameters:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false}};
  let url:string;let body:Record<string,unknown>;
  if(model.protocol==='openai-chat') {url=endpoint(model.baseUrl,'/chat/completions');if(model.apiKey)headers.Authorization=`Bearer ${model.apiKey}`;body={model:model.modelId,messages:[{role:'system',content:request.system},{role:'user',content:request.prompt}],max_tokens:maxTokens,stream:false,...(request.tools?{tools:[{type:'function',function:functionDefinition}],tool_choice:{type:'function',function:{name:functionDefinition.name}}}:{})};}
  else if(model.protocol==='openai-responses') {url=endpoint(model.baseUrl,'/responses');if(model.apiKey)headers.Authorization=`Bearer ${model.apiKey}`;body={model:model.modelId,instructions:request.system,input:request.prompt,max_output_tokens:maxTokens,stream:false,...(request.tools?{tools:[{type:'function',...functionDefinition,strict:true}],tool_choice:{type:'function',name:functionDefinition.name}}:{})};}
  else if(model.protocol==='gemini') {url=endpoint(model.baseUrl,`/models/${encodeURIComponent(model.modelId.replace(/^models\//,''))}:generateContent`);if(model.apiKey)headers['x-goog-api-key']=model.apiKey;body={systemInstruction:{parts:[{text:request.system}]},contents:[{role:'user',parts:[{text:request.prompt}]}],generationConfig:{maxOutputTokens:maxTokens},...(request.tools?{tools:[{functionDeclarations:[functionDefinition]}],toolConfig:{functionCallingConfig:{mode:'ANY',allowedFunctionNames:[functionDefinition.name]}}}:{})};}
  else {url=endpoint(model.baseUrl,'/messages');headers['anthropic-version']='2023-06-01';if(model.apiKey)headers['x-api-key']=model.apiKey;body={model:model.modelId,system:request.system,messages:[{role:'user',content:request.prompt}],max_tokens:maxTokens,stream:false,...(request.tools?{tools:[{name:functionDefinition.name,description:functionDefinition.description,input_schema:functionDefinition.parameters}],tool_choice:{type:'tool',name:functionDefinition.name}}:{})};}
  let response:Response;try{response=await fetch(url,{method:'POST',headers,body:JSON.stringify(body),signal,redirect:'error'});}catch(error){if(signal.aborted)throw new Error(request.signal?.aborted?'请求已取消。':'模型请求超时，请检查地址或增加超时设置。');throw new Error('无法连接模型接口，请检查 Base URL 和网络。');}
  if(!response.ok){await response.body?.cancel();throw new Error(response.status===401||response.status===403?'模型接口拒绝认证，请检查 API Key 和权限。':response.status===404?'模型接口或 Model ID 不存在，请检查协议、地址和模型名称。':response.status===429?'模型接口限流或额度不足，请稍后重试。':`模型接口返回 HTTP ${response.status}，请检查接口兼容性。`);}
  const raw=await response.text();if(raw.length>8000000)throw new Error('模型响应过大。');let data:any;try{data=JSON.parse(raw);}catch{throw new Error('接口没有返回有效 JSON，请检查协议和 Base URL。');}
  if(model.protocol==='openai-chat'){const message=data.choices?.[0]?.message;return{text:typeof message?.content==='string'?message.content:(Array.isArray(message?.content)?message.content.filter((p:any)=>p.type==='text').map((p:any)=>p.text).join(''):''),toolCalling:Array.isArray(message?.tool_calls)&&message.tool_calls.length>0,inputTokens:data.usage?.prompt_tokens,outputTokens:data.usage?.completion_tokens};}
  if(model.protocol==='openai-responses'){const output=data.output??[];return{text:output.filter((p:any)=>p.type==='message').flatMap((p:any)=>p.content??[]).filter((p:any)=>p.type==='output_text').map((p:any)=>p.text).join('')||data.output_text||'',toolCalling:output.some((p:any)=>p.type==='function_call'),inputTokens:data.usage?.input_tokens,outputTokens:data.usage?.output_tokens};}
  if(model.protocol==='gemini'){const parts=data.candidates?.[0]?.content?.parts??[];return{text:parts.filter((p:any)=>p.text&&!p.thought).map((p:any)=>p.text).join(''),toolCalling:parts.some((p:any)=>p.functionCall),inputTokens:data.usageMetadata?.promptTokenCount,outputTokens:data.usageMetadata?.candidatesTokenCount};}
  return {text:(data.content??[]).filter((p:any)=>p.type==='text').map((p:any)=>p.text).join(''),toolCalling:(data.content??[]).some((p:any)=>p.type==='tool_use'),inputTokens:data.usage?.input_tokens,outputTokens:data.usage?.output_tokens};
}
