# 模块及 HTTP 契约

所有路径相对 `http://127.0.0.1:4317`。类型以 src/types.ts 为准。正常响应直接返回 JSON 对象／数组，无 data 外壳。失败返回 `{error:string}` 和合适状态码。页面写请求必须 same-origin。采集扩展使用 Bearer 配对 token。

## 模块接口（必须遵循）

主服务构造 AgentHost 并 `new AgentRunner(host)`。src/agent.ts 导出：

```ts
export class AgentRunner {
  constructor(host: AgentHost);
  run(taskId: string, options?: {allowShell?: boolean}): Promise<void>;
  cancel(taskId: string): void;
  generateWriteup(taskId: string): Promise<string>; // 返回相对路径 writeup.md
}
export async function listArtifacts(workspacePath: string): Promise<Artifact[]>;
```

src/prompts.ts 导出 `buildTaskPrompt(task: TaskRecord, role?: ModelRole): string`，无凭据、无私密推理。src/writeup.ts 供 AgentRunner 使用，按实际文件和事件生成 WP。AgentRunner.run 返回持续整个执行周期的 Promise；服务使用 void 调用并处理拒绝，不能阻塞请求。取消事件与下载取消联动由服务调用。

服务启动导出 `createApp(options?: {dataDir?: string; port?: number; hostname?: string; modelCatalog?: ModelCatalog}): Promise<{server: ReturnType<typeof Bun.serve>; close(): Promise<void>}>`；仅当 import.meta.main 时自动启动。测试使用临时目录和 port:0，可注入本地目录 fixture，不污染真实配置。

## 端点

| 方法及路径 | 输入／输出 |
|---|---|
| GET /api/health | Health 与 service: 'ctf-workbench' 标识，供启动器识别已有实例 |
| GET /api/bootstrap | Bootstrap |
| GET /api/models | ModelConfig[] |
| POST /api/models | ModelInput → ModelConfig |
| POST /api/models/discover | ModelDiscoveryInput → `{models: {id:string,name:string}[],truncated?:boolean}`；读取当前草稿的供应商模型列表，不保存配置，不发生成请求 |
| POST /api/model-catalog/lookup | `{modelId:string,baseUrl?:string,protocol?:Protocol}` → ModelCatalogLookupResult；查询 models.dev 公共元数据，仅返回上下文窗口建议，不保存配置 |
| PATCH /api/models/:id | Partial<ModelInput> → ModelConfig；空 apiKey 保留原值，clearApiKey 才清空 |
| DELETE /api/models/:id | `{ok:true}`；清理相应路由引用 |
| POST /api/models/:id/test | `{tools?:boolean}` → ModelTestResult；测试请求有少量 token 成本，页面说明 |
| GET /api/routing | RoutingConfig |
| PUT /api/routing | Partial<RoutingConfig> → RoutingConfig |
| GET /api/settings | Settings |
| PUT /api/settings | Partial<Settings> → Settings |
| GET /api/tasks | TaskRecord[]，新任务优先 |
| POST /api/tasks | TaskInput → TaskRecord；有附件自动排队下载，autoRun 默认 false |
| GET /api/tasks/:id | TaskRecord |
| POST /api/tasks/:id/download | `{}` → `{ok:true}`，重试／续传下载 |
| POST /api/tasks/:id/check-files | `{}` → TaskRecord；核对用户手动放入 attachments/ 的同名文件，存在则标为已归档（未校验远端完整性） |
| POST /api/tasks/:id/check-targets | `{}` → `{checks:RemoteTargetCheck[]}`；仅检查当前任务所列远程目标的 HTTP 连通性，记录任务与产物，不调用模型 |
| POST /api/tasks/:id/run | `{allowShell?:boolean}` → `{ok:true}`，立即后台执行 |
| POST /api/tasks/:id/cancel | `{}` → `{ok:true}` |
| POST /api/tasks/:id/retry | `{}` → `{ok:true}`，按未完成阶段重试 |
| POST /api/tasks/:id/writeup | `{}` → `{path:'writeup.md'}`；允许仅基于已有记录本地生成，不虚构完成 |
| POST /api/tasks/:id/prompt | `{role?:ModelRole}` → `{prompt:string,modelId:string|null,role:ModelRole}` |
| GET /api/tasks/:id/events | TaskEvent[]，时间顺序 |
| GET /api/tasks/:id/files | Artifact[] |
| GET /api/tasks/:id/file?path=... | 文件内容；download=1 时 attachment；严格限制到题目工作目录 |
| GET /api/pairing | `{token:string,endpoint:string}`，仅本地页面可读 |
| POST /api/capture | TaskInput → TaskRecord；必须 Bearer 配对 token |
| GET /api/events | SSE；event: update，data: `{type:'task'|'model'|'routing'|'settings',id?:string}` |

## 实现要求

- 不安装新语言 SDK 或厂商 SDK。服务使用 Bun.serve、bun:sqlite、fetch；前端使用原生 TypeScript + CSS，Bun.build 构建。
- 本地设置、配对 token、任务与模型持久化于项目 `.data/`。Windows 模型密钥使用 DPAPI 保护后保存到本地；不得放到响应、命令行、日志和 WP。
- 服务只监听 loopback；拒绝非本地 Host 及跨站写入，扩展采集例外仅接受有效 token。
- 附件请求头只存在内部存储，不出现在普通任务 API 和事件；重定向跨域不转发 Cookie/Authorization。
- 工作目录为配置根目录下自动生成的题目子目录；文件与解压路径不接受逃逸。首版不自动解压和执行附件。
- 下载错误提供用户可理解信息；续传验证 Range 响应；服务器忽略 Range 时回退。
- 进程重启时把中断中的任务标为可重试，不显示为仍在执行。
- 需要等待用户配置模型的地方显示 needs_input；不发送真实付费 API 请求作为自动验收。
- 模型可选 inputPricePerMillion/outputPricePerMillion（USD/百万 token，非负）。省略字段保留旧价格；传 null 清空价格，持久化配置和普通响应中随后省略该值。
- 费用预算只传给已配置输入、输出价格的 OMP 执行阶段，是估计阈值；在途请求可能导致超出阈值。triage、writeup 和手动模型测试是独立请求，不计入该 OMP 预算。未知定价不视为实际费用为零，也不保证真实账单上限。
- UI 初始完全空数据；不得将静态假数据冒充任务、费用、模型测试和运行成功。

## 模型及路由行为

模型协议为 `openai-chat`、`openai-responses`、`gemini`、`anthropic`。Base URL 应包含服务所需的版本前缀；程序分别追加 `/chat/completions`、`/responses`、`/models/{modelId}:generateContent`、`/messages`。独立模型配置包含协议、Base URL、Model ID、凭据、超时、并发、工具能力声明及可选价格。直接请求与 OMP 执行共享按模型 ID 限制的并发槽位。

模型 POST／PATCH 保存后，若 `primaryModelId` 为空且恰有一个 `enabled && supportsTools` 模型，自动将其关联为主要执行模型，并发送 `routing` SSE 更新；响应仍为 `ModelConfig`。启动兼容迁移使用相同规则，且只在成功取得监听端口后执行。已有主要路由保持原值；多个可用模型需手动选择，删除模型不会自动改选。自动关联不发送模型请求，也不自动运行任务。

模型发现使用 `POST /api/models/discover`，输入可含 `protocol`、`baseUrl`、`apiKey`、`timeoutMs`、`modelConfigId`、`clearApiKey`。新配置需提供 Base URL，协议省略时默认为 `openai-chat`；传 `modelConfigId` 时，省略的连接参数及空 API Key 复用该配置，`clearApiKey:true` 可在本次查询中不使用已保存密钥。查询对停用配置同样可用，无需提供显示名称或 Model ID，不写入数据库或发送 SSE 更新。四种协议均使用 `/models` 列表路径和各自的认证方式；支持有界分页、去重，达到上限时以 `truncated:true` 提示结果不完整。列表只提供 ID 和名称；上下文窗口由下面的独立目录接口查询。供应商不支持模型列表时，可继续手动填写 ID。

模型列表查询对纯域名优先使用 `/v1/models`，Gemini 使用 `/v1beta/models`；已有 `/models` 地址保持精确，已有版本／自定义前缀保留原列表地址优先，仅 HTTP 404／405 时尝试有界、去重后的同源候选地址。首次可用地址固定用于后续分页，全程共用原查询超时；认证、限流、网络或 TLS 错误不触发地址轮询。响应优先读取 `data[]`，并兼容部分网关的 `models[]` 与 `slug`／`id` 标识。候选尝试不会修改模型配置的 Base URL 或生成请求路径。

模型列表支持最多四次同源重定向，跨源、循环或包含登录凭据的跳转会停止，不将 API Key 转发至其他源。错误提示区分 DNS、拒绝连接、连接重置、不可达、TLS、超时及认证／不支持列表／限流；未知运行时错误使用固定提示，不回传可能含凭据的原始异常或供应商错误正文。

`POST /api/model-catalog/lookup` 的 `modelId` 必填，`baseUrl` 和 `protocol` 可选；不需要 API Key。结果结构为：

```ts
interface ModelCatalogLookupResult {
  status: 'matched' | 'not-found' | 'ambiguous' | 'unavailable';
  source: 'models.dev';
  contextWindow?: number;
  providerId?: string;
  providerName?: string;
  modelId?: string;
  fetchedAt?: string;
  stale?: boolean;
  message: string;
}
```

四种查询状态均返回 HTTP 200，无效输入返回 400，跨站请求仍返回 403。服务仅 GET 固定公共地址 `https://models.dev/api.json`，不携带用户 API Key 或 Cookie，也不将表单 Model ID、Base URL 发送给目录站点；这些字段只在本地匹配。目录只采用有效的 `limit.context` 正整数，按精确模型 ID 和可确定的供应商匹配，不猜测系列、日期或相近名称；未知网关的同名候选如存在上下文冲突则返回 ambiguous，无法确定时不产生替代值。

目录使用六小时内存／磁盘缓存（`.data/model-catalog.json`）；过期后尝试更新，失败保留最近一次有效数据并返回 `stale:true`，没有可用缓存则返回 unavailable。UI 的“刷新目录”仅重新发起 lookup，有效期内仍命中缓存，没有强制刷新远端目录的参数。查询不修改模型配置或产生模型变更事件。

UI 在新增配置或 Model ID 改变时，可将明确匹配的上下文自动填入表单；原 ID 的已保存配置、同一 ID 的手动输入以及请求期间发生的手动编辑均保留。“采用目录值”允许用户明确替换，“刷新目录”只显示建议；保存表单后才持久化。工具能力、输入／输出价格和输出 token 上限仍手动配置。

配置 triageModelId 时，执行前请求分类与难度估计。分类或 JSON 解析失败时保留当前值继续；未知难度不会伪装成已评级。hard 且存在 escalationModelId 时直接使用升级模型，否则使用 primaryModelId。autoEscalate 控制首轮失败或需要补充信息后的升级；maxAttempts 为上限，当前候选链最多为两个不同模型。缺少执行模型或工具能力时进入 needs_input。

`prompt` 端点按显式角色生成预览，并返回该角色的配置引用；它不会发模型请求，也不会预先运行初步分析。最终执行模型由执行时的难度与路由状态决定。

OMP 以独立 RPC 子进程运行，不需要 fork 或覆盖个人配置。模型定义放入当前任务 `.agent/run-<uuid>/`；密钥只通过子进程环境传递。事件仅保存可观察的文本、工具名与结果摘要，隐藏推理不作为产物展示。默认禁用 shell；allowShell 授权针对当前任务，工作目录本身不是文件系统或网络沙箱。

## 下载与文件边界

`maxConcurrentDownloads` 限制同时下载的附件数量（1–12）；`downloadConnections` 设置单文件连接上限（1–8）。支持 Range 且至少 4 MiB 的文件可以分段；服务端忽略 Range 时回退完整下载。续传要求远端大小和 ETag/Last-Modified 等信息匹配，否则重新下载。取消保存已有分片，重试继续；程序重启后的中断任务等待用户重试。

设置 workspaceRoot 只影响之后创建的任务，原有任务保留创建时的 workspacePath。手工归档附件需使用任务列表中的 fileName 放到 attachments/；check-files 只检查本地文件存在性和路径边界，不验证远端完整性。文件下载端点复用产物允许列表，拒绝隐藏内部文件、目录跳转和工作目录外的符号链接／junction。

浏览器扩展在用户点击时采集当前题目，或预览当前页题目列表后导入所选摘要，导入时固定 autoRun=false、allowShell=false。已完成项默认跳过，状态未知项不自动当作未完成。列表摘要不冒充完整题面，不自动翻页、打开题目或启动实例。扩展不自动登录或导出 Cookie；blob、POST 与复杂认证下载保留浏览器下载后手工归档的路径。

## 远程目标与检查

`TaskInput.targetUrls?:string[]` 为独立目标列表，不复用 `sourceUrl` 或附件字段。创建时验证最多 16 个 HTTP(S) URL、每条不超过 4096 字符、不含 URL 账号密码，移除片段并去重。`TaskRecord` 增加 `targetUrls:string[]` 和 `targetChecks:RemoteTargetCheck[]`；旧任务读取时提供空数组，不因读取重写数据库。

```ts
interface RemoteTargetCheck {
  url: string;
  reachable: boolean; // 收到 HTTP 响应，包括 4xx / 5xx；不代表解题成功
  statusCode?: number;
  latencyMs: number;
  checkedAt: string;
  error?: string;
  redirectUrl?: string; // 只记录，不自动跟随
}
```

`check-targets` 不接受临时覆盖目标，使用任务已保存的列表。每目标 8 秒，单任务并发 3、全局最多两个检查任务；仅 HEAD，收到 405／501 时退回 GET，取消响应正文，不跟随重定向、不携带 Cookie 或配置中的模型凭据。检测成功只表示检查结束；单个地址的失败保留于 checks。任务、`challenge.json` 保存目标；实际检查覆盖写入 `artifacts/remote-checks.json`，提示词与本地 WP 引用实际结果。

正在执行／下载／排队的任务不能开始检查；同任务重复检查及检查期间运行、重试、下载、生成 WP 返回 409，全局检查名额耗尽返回 429。`cancel` 中止当前检查，服务关闭会等待检查释放资源。任务没有目标时返回 400。

OMP 默认仅有文件工具，单独填写 URL 不代表具备联网执行能力。进一步请求远程实例沿用任务显式 `allowShell` 授权及当前机器已有工具。来源页、重定向目的地不自动纳入测试范围；不会自动启动比赛实例或提交 flag，密码学题目按当前任务提供的材料正常执行，不针对任务之外的真实系统或凭据。
