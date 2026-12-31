# CTF Workbench 实施计划

日期：2026-12-31。目标：基于已安装的 Bun 1.4.4、TypeScript 和 omp，交付可通过 localhost 使用的真实工作台。无需新增语言 SDK，也不安装各模型厂商 SDK。

## 交付边界

- 仅通过浏览器扩展采集题面、来源页及 HTTP(S) 附件链接，推送至本地服务。首版提供通用与 CTFd 风格采集；复杂认证附件保留明确错误及手工归档路径，不承诺全站适配。
- 本地下载队列支持多文件并发、服务端支持时的分段下载、暂停取消、续传和指定工作根目录。服务器忽略 Range 时回退完整下载。
- UI 管理多个独立模型配置，协议、地址、模型 ID 和凭据可分别设置；提供连接和工具调用测试。
- 路由规则独立选择初步分析、主要执行、升级处理、WP 模型。提示词由固定模板和结构化题目资料生成，可预览。
- 以独立进程接入现有 omp，不 fork。只展示可观察的事件、工具摘要和产物，不显示隐藏推理。
- 产出任务目录、运行记录、脚本和 WP；未经验证的结果明确标记。默认不允许任务运行本地 shell，页面可对单个任务授权。工作目录不是沙箱。
- 第一版不自动提交 flag、不自动登录网站、不提供密码分析执行能力。

## 实施步骤

- [x] 检查现有运行时与指定设计 skill，确认空项目。
- [x] 明确接口契约、目录所有权和视觉规范。
- [x] A：服务、SQLite、模型配置和凭据、模型测试、下载队列。
- [x] B：提示词模板、omp RPC 适配、路由升级、产物与 WP。
- [x] C：localhost 网页，任务主从布局、模型编辑器、路由和设置、实时状态。
- [x] 主代理：浏览器扩展采集、模块集成、文档和启动器。
- [x] 以本地模拟模型／下载服务器验证核心链路，不消耗用户 API 额度。
- [x] 按 ikadesign3 做桌面与窄屏审查；保留首轮与复查截图和范围记录。
- [x] 写清启动方式、完成范围和已知限制。

## 任务分派

| 负责方 | 文件所有权 | 验收重点 |
|---|---|---|
| 主代理 | src/types.ts、文档、package.json、extension/、tests/、启动器 | 契约一致、采集闭环、集成测试、交付 |
| Subagent A | src/server.ts、src/db.ts、src/models.ts、src/downloads.ts、src/secrets.ts、src/events.ts | 真持久化、密钥不外泄、可靠下载、localhost API |
| Subagent B | src/agent.ts、src/prompts.ts、src/writeup.ts | 使用已安装 omp、动态模型、可取消、真实记录与 WP |
| Subagent C | src/client/、public/index.html、public/styles.css | 根据 design.md 实现真实接口交互和响应式页面 |

## 验收场景

1. 启动后访问 localhost，空状态明确，没有虚构任务或费用。
2. 新增、编辑、删除模型，重启后仍在；普通 API 响应不含密钥。模拟服务测试协议和工具调用。
3. 新建题目并下载本地 fixture；验证文件内容、Range／忽略 Range／取消续传，以及目录边界。
4. 浏览器采集导入任务；接口要求配对 token，拒绝未经授权的跨站写入。
5. 提示词能预览；没有模型或 omp 不可用时给出可操作错误。用 fake omp 验证 RPC 生命周期；不向真实付费模型发送测试请求。
6. 文件与 WP 可查看下载；任务重启恢复为可重试状态。
7. 运行 bun test、前端构建及可用的浏览器审查。

## 最终验收记录

2026-12-31 当前工作树实际执行：

| 验收项 | 结果 | 证据 |
|---|---|---|
| 全量测试 | 38 pass、0 fail、300 个断言，含已安装 OMP 四协议本地流式接口及自动难度分流 | review/test-final.txt；tests/ 四个测试文件 |
| 前端构建 | bun run build 退出 0，生成 public/assets/app.js | 实际命令输出；启动时也自动构建 |
| 浏览器采集闭环 | Edge DOM、popup 模块、配对导入和下载字节检查通过；错误 Token 被拒绝 | review/extension-final.txt、review/extension-evidence.json、review/extension-review.md |
| 原生扩展加载 | 独立 Edge 配置实际加载 Manifest V3 扩展；弹窗、原生 storage 保存与刷新恢复通过，运行错误 0 | review/native-extension-evidence.json、review/native-extension-review.md |
| 网页视觉与交互 | 13 个桌面／窄屏状态检查通过；模型、路由、配对、Prompt、WP 实际点击通过 | review/after/metrics.json、review/ui-review.md；before/ 保留首轮 |
| 普通启动 | bun run start 成功；首页、前端资源 200，health ok，OMP 可用；初始 0 任务／0 模型 | review/startup-smoke.json |
| 文档及交付范围 | README、API 契约、design.md 与实际实现对应 | review/delivery-audit.md |

上述测试不调用真实付费模型。浏览器工具栏点击、activeTab 用户授权手势及平台认证附件不作为已验证范围；手工归档路径及侧载步骤写在 README 和 extension/README.md。费用为有明确范围的估计阈值；工作目录不构成隔离沙箱。

同日启动问题修复：重复启动复用已有工作台，start.cmd 自动打开页面；非本应用占用端口时给出中文提示。中断恢复延后到端口绑定成功，避免重复启动改动活跃任务。修复后全量 43 pass、0 fail、332 个断言，见 review/test-startup-fix.txt 和 review/startup-fix.md。

## 模型配置后续完善（2026-12-31）

- [x] 在未保存的模型表单中获取、搜索和选择模型 ID，兼容四种协议及已有凭据复用，不发送生成请求。
- [x] 模型列表跟随有界同源重定向，拒绝跨源传递密钥；提供网络、TLS、超时、认证与限流等分类错误。
- [x] 新增 `/api/model-catalog/lookup`，从固定 models.dev 公共目录精确匹配上下文；用户密钥不发送给公共目录。
- [x] 公共目录缓存六小时，更新失败使用最近一次有效缓存；无法明确匹配时保留当前值。
- [x] 新增模型或更改 Model ID 时自动填入明确匹配值；保护已保存及同一 ID 下手动填写的值，提供“采用目录值”。工具能力、价格与输出上限仍手动配置。
- [x] 文档说明“刷新目录”仅重新查询本地接口，有效期内使用缓存，不强制更新远端目录。
- [x] 汇总模型目录与 UI 的实际集成验证记录，见 `review/model-catalog-review.md`、截图与交互指标。
- [x] 参考 CC Switch 完成模型列表候选地址与网关响应兼容；最终 103 项测试、17 项浏览器交互及实际 4317 服务验收通过，见 `review/model-fetch-compatibility.md`。
