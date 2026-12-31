# 交付范围审计

日期：2026-12-31。此记录由独立 subagent 对当前源码、文档与已有证据核对。它是需求到实现的索引；没有把测试文件存在当作测试通过，也不替代最终运行结果。

| 要求 | 当前实现证据 | 验证来源与边界 |
|---|---|---|
| Bun / TypeScript，无新增 SDK | package.json 无 dependencies；src/server.ts 使用 Bun.serve / Bun.build，src/db.ts 使用 bun:sqlite，src/models.ts 使用 fetch | 最终启动、build 与 test 输出由主代理补充；模型厂商 SDK 不在依赖中 |
| 计划、设计规范、并行实现 | PLAN.md、design.md；分工按后端、执行和 UI 文件组织 | 文件能证明计划与设计存在；分派执行另由会话记录证明 |
| 只交付浏览器扩展 | extension/manifest.json 为 Manifest V3；activeTab / scripting / storage；popup 点击采集并调用本地接口 | review/extension-review.md 记录真实 DOM、模块、API、下载闭环及 Chrome API 桥接边界；native-extension-review.md 另证明独立 Edge 原生加载、弹窗和 storage。工具栏授权手势及真实站点待手工验证 |
| 识别题面、附件地址 | extension/popup.js 包含通用 DOM、CTFd 弹窗、选区采集和附件 URL 过滤 | 已有扩展证据覆盖相对路径、查询参数、去重、隐藏题目和无效链接 |
| 并发下载和目录配置 | src/downloads.ts 多附件队列、分段 Range、回退、取消续传；src/server.ts 的 Settings API | tests/integration.test.ts 含实际字节比对、Range/忽略 Range、取消续传、重定向测试；tests/backend.test.ts 含 junction 和恶意续传文件检查 |
| 持久化任务及恢复 | src/db.ts SQLite；src/server.ts 启动时将中断任务恢复至 needs_input | integration 中重启测试覆盖模型、设置、配对、凭据和中断状态；本轮未重复宣称最终测试数量 |
| 独立模型配置及四协议 | src/models.ts、src/types.ts；每条配置含独立凭据、协议、地址、ID、并发和能力 | integration 四协议连接与工具调用 fixture；真实付费服务及任意代理兼容性未验证 |
| 自动难度、模型路由、Prompt | src/agent.ts triage → hard/escalation 或 primary；src/prompts.ts 结构化资料和角色模板 | tests/omp.test.ts 验证实际 hard 分流、执行 Prompt 携带估计及 triage 失败保留用户标记。难度为估计；autoEscalate 控制失败后的切换，当前候选链至多两个不同模型 |
| 安装的 OMP 集成 | src/agent.ts 独立 RPC 进程、临时 models.yml、凭据环境变量、四协议映射和 ready/settled 生命周期 | tests/omp.test.ts 为可控生命周期 fixture；tests/omp-live.test.ts 在安装可用时运行真实 OMP 连接回环模拟接口；最终结果由主代理确认 |
| WP、日志和文件 | src/writeup.ts 从真实事件和文件列表生成 writeup.md；可选 WP 模型补充；任务文件 API | integration 覆盖 Prompt 和本地 WP；结果标为未验证，不自动提交 flag；文件存在不证明脚本正确 |
| localhost 状态 UI | src/client/app.ts、public/index.html、public/styles.css、SSE 更新 | review/before、review/after 保存原始截图和审查指标；最终 UI 功能交互及视觉验收以主代理报告为准 |
| 启动方式 | bun run start、start.cmd；默认回环地址 127.0.0.1:4317 | src/server.ts 启动时自动构建前端；最终普通启动 smoke 由主代理确认 |

## 文档修正

- README 增加四协议路径、独立配置说明、hard 路由和自动升级行为、工作根目录变更规则。
- 费用预算明确为 OMP 执行估计阈值；依赖已填价格，在途请求可超限。初步分析、WP 和手动测试使用独立请求，不计入该阈值。
- 不将“支持视觉”能力声明写成自动图片附件输入功能。
- 去除依赖全局包版本差异的固定断言，实际执行文件及版本以设置页检测为准。
- 配对说明对应 UI 的独立“复制地址”和“复制 Token”控件。
- 明确工具栏点击、activeTab 用户授权手势、真实登录平台及任意供应商接口兼容性尚未验证；原生扩展加载和 storage 的独立补充证据另列。

审计时 userscript/ 为空目录，主代理随后已移除；仅交付 extension/。密码分析任务被当前执行器阻止，执行目录不是沙箱。

## 主代理最终证据补充

- `bun test` 最终实际退出 0：38 pass、0 fail、300 个断言，耗时 45.50 秒，记录在 test-final.txt。安装的 OMP 四协议测试实际运行，没有跳过；自动分诊结果到执行模型与 Prompt 的链路已覆盖。
- `bun run build` 实际退出 0，生成 app.js。
- `node review/ui.ts after` 实际退出 0：13 个状态快照和完整功能操作通过，见 ui-review.md、after/metrics.json。
- `bun run review/extension-review.ts` 再次退出 0，见 extension-final.txt 和 extension-evidence.json。
- `node review/native-extension-smoke.ts` 退出 0：独立临时 Edge 配置原生加载 Manifest V3 扩展，弹窗及真实 storage 正常，运行错误 0；见 native-extension-review.md。
- 普通 `bun run start` 已启动，首页／资源返回 200，health ok，识别到 omp/19.7.0，初始模型与任务均为空；见 startup-smoke.json。
- 后端复核了 Range 回退连接数：实现已有提前 return，不存在后续覆盖；测试新增 4／1 连接断言。数据库题目附件已通过列表与读取验证，同时继续拒绝内部状态文件。
