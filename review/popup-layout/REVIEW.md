# 浏览器扩展弹窗布局审查

Scenario: FlagDock 浏览器扩展 action popup，未配置与已配置折叠状态。
Input: 实际 extension/popup.html、popup.css 与 popup.js；独立浏览器存储；假配对值；补充场景使用明确标注的三条合成长题名。
Viewport: 原生弹窗不设置 viewport，由浏览器自动确定；补充 extension tab 为 380 × 760 与 420 × 760 CSS px。
Theme: light；暗色主题不在本轮范围。
design.md version: 2026-12-31.1，项目根目录 design.md。
Generation context: 新上下文。实现代理 popup_layout 使用 fork_turns=none，仅接收只读 design.md、ikadesign3 Build Workflow 第 1–4 节与固定弹窗 DOM/行为约束；未获授权修改 design.md。审查由另一代理 final_integration_audit 执行。
Review method: 已安装 Edge 的真实解压扩展、chrome.action.openPopup()、popup view 身份检查、CDP、DOM/布局测量、键盘焦点、axe 与截图人工查看。
Result: pass；一次首轮审查及一次同输入复验完成。
Violations: 最终未发现本轮已检查的 MUST 或通用不变量违规。
Deviations: 未发现需要产品修正的偏离。原生展开状态因浏览器高度限制出现纵向滚动，符合本轮固有宽度与可达操作要求。
Open questions: 真实比赛站点中的工具栏点击、activeTab 授权手势与采集行为留待实际环境验证。
Limits: 本报告不将普通 extension tab、合成长题名或本地 fixture 结果视为原生采集或真实站点通过。

## 依据与范围

本轮处理用户截图中弹窗收缩、顶栏与按钮文字逐字竖排的问题。适用规则来自 design.md 第 3 节的 380px 固有宽度、根元素与正文最小宽度、紧凑顶栏、横排短操作文字，以及第 4 节的标签和 2px focus-visible 要求。扩展使用独立 popup.css 样式入口和 fw-custom-* 布局类。

本轮生成完成后只增加审查脚本与本报告；审查代理没有修改产品代码。实现输入、生成上下文与审查证据分别记录，不将代理的视觉判断称作用户批准。主代理和审查代理均实际查看了两张原生截图，未发现阻断主要操作的问题。

浏览器为 Edg/159.0.4402.78，Manifest V3。复验开始于 2026-12-31T12:55:24.072Z。使用现有 Bun、puppeteer-core、axe-core 和本机 Edge，没有安装依赖。每次运行创建独立临时 profile，运行后均已删除。

## 原生弹窗证明与尺寸

脚本通过 browser.installExtension() 安装实际 extension 目录，再由扩展页面调用 chrome.action.openPopup()。对弹出的 target 使用 asPage() 附加，没有通过普通页面代替；两次均满足 chrome.extension.getViews({type: 'popup'}).includes(window) 为 true，且 Puppeteer viewportOverride 为 null。未调用 setViewport() 或 fullPage 截图来改变原生尺寸。

| 原生状态 | 浏览器 innerWidth × innerHeight | html / body 布局宽度 | 文档布局高度 | 配置状态 | 截图 |
|---|---:|---:|---:|---|---|
| 未配置 | 395 × 514 | 380 / 380 px | 611.39 px | 展开 | after/native-unconfigured.png |
| 已配置 | 380 × 350 | 380 / 380 px | 350.80 px | 折叠 | after/native-configured-collapsed.png |

展开状态的原生视口比内容多 15px，来自浏览器纵向滚动区域；html.clientWidth 与 scrollWidth 均为 395，body.scrollWidth 为 380，没有水平溢出。折叠状态两者均为 380。展开截图按当前原生视口截取，底部内容需纵向滚动；保存按钮的实际点击成功，未通过裁剪隐藏溢出。

CDP Browser.getWindowForTarget 对该 popup target 返回 Browser window not found，因此没有把窗口 bounds 作为证据。原生身份由 popup view API、target 与未覆盖的 viewport 共同确认，尺寸采用页面实际测量。

## 七组测量结果

下表均取自 after/evidence.json。普通 tab 固定为 760px 高，仅验证相应宽度下的补充布局。420px tab 中内容仍按弹窗契约保持 380px，不将其视为网页响应式契约。

| 场景及截图名 | 表面 | 实际视口 px | html / body 宽 px | h1 | 可见控件焦点检查数 | 横向溢出 | axe 违规 |
|---|---|---:|---:|---:|---:|---|---:|
| native-unconfigured.png | 原生 action popup | 395 × 514 | 380 / 380 | 1 | 8 | 无 | 0 |
| native-configured-collapsed.png | 原生 action popup | 380 × 350 | 380 / 380 | 1 | 5 | 无 | 0 |
| tab-380-unconfigured.png | 补充 extension tab | 380 × 760 | 380 / 380 | 1 | 8 | 无 | 0 |
| tab-380-configured-collapsed.png | 补充 extension tab | 380 × 760 | 380 / 380 | 1 | 5 | 无 | 0 |
| tab-380-synthetic-long-list.png | 补充 tab，合成长列表 | 380 × 760 | 380 / 380 | 1 | 12 | 无 | 0 |
| tab-420-unconfigured.png | 补充 extension tab | 420 × 760 | 380 / 380 | 1 | 8 | 无 | 0 |
| tab-420-configured-collapsed.png | 补充 extension tab | 420 × 760 | 380 / 380 | 1 | 5 | 无 | 0 |

所有可见的“打开工作台”“采集当前题目”“扫描题目列表”“保存配置”文本均只有一行。已配置折叠状态不把隐藏的保存按钮计入可见操作。三条合成长题名包含连续英文与中文，截图显示正常换行，列表自身纵向滚动，页面没有横向溢出；该场景未点击扫描、采集或导入。

七张复验截图均位于 review/popup-layout/after/。对应首轮截图保留在 review/popup-layout/before/，未覆盖首轮结果。

## 交互、可访问性与视觉检查

- 实际在原生 popup 填入假 endpoint http://127.0.0.1:1 与假配对值，点击“保存配置”，等待“已保存”反馈，并核对 chrome.storage.local 中的假值往返一致。
- 关闭原生 popup 后重新通过 action.openPopup() 打开，配对配置保留，连接配置默认折叠。
- 七组场景各有且只有一个 h1；所有可见 input 均有关联 label，没有缺失标签。页面没有表格，th/td 对齐检查不适用。
- 先以 Tab 进入键盘模式，再逐个聚焦可见且启用的交互元素；每个均匹配 focus-visible，计算后的 outline 为 2px solid。合成列表中的复选框和链接也包含在检查中。该检查不等于完整顺序 Tab 导航或屏幕阅读器审查。
- 每组运行 axe 的 wcag2a、wcag2aa、wcag21aa 规则，违规均为 0；不据此宣称全部可访问性要求已被穷尽验证。
- 通过实际截图按主要操作、结构、视觉与窄宽度状态顺序查看：顶栏内容横排，主操作在首屏，配置与说明折叠层次清楚；未配置、已配置折叠及合成长文本均可阅读。
- popup 与补充页面未产生 runtime exception 或 console error；已附加目标的 HTTP(S) 请求尝试数为 0。

本轮没有点击“打开工作台”、采集、扫描或导入，没有连接 4317、比赛网站、真实模型或读取用户 .data。HTTP(S) 拦截针对本次独立浏览器中被审查的目标，不描述用户浏览器的网络状态。

## 首轮发现、修正与一次复验

首轮开始于 2026-12-31T12:54:09.685Z，证据为 before/evidence.json。该目录代表同一候选实现的首轮审查，不是旧版竖排问题的重现或产品修改前截图。首轮已成功完成真实 popup 打开、假配置保存与重开，布局、标签及 axe 检查均通过。

首轮审查脚本使用 getClientRects() 判断可见性。Chromium 对关闭的 details 后代保留布局矩形，因此脚本把不可见、不可聚焦的 endpoint、token、save 错算为可见控件，产生四条“missing visible 2px keyboard focus”报告。分类为审查工具的 Implementation error；这些报告没有对应的产品 focus 违规。

修正仅作用于 review/popup-layout-review.ts 的可见性筛选：关闭 details 中，除直接 summary 及其后代外，其他元素排除。没有修改 popup.html、popup.css、popup.js 或 design.md。两轮产品文件 SHA-256 完全一致，完整值保存在两份 evidence.json：

| 产品文件 | SHA-256 |
|---|---|
| popup.html | 466b572c8c445cf7281e04dbd02461bf4ddef7b4d8ca806600cb9708448ce6fd |
| popup.css | 8840f6523811cc5e7d260a5c745beaebdec943125551f047b46a8053b2385f0e |
| popup.js | 8d079c6d631637ba7c76f3d6bcfa30023052d60b56a42368fb97a7b0aae993ff |

随后保持 design 版本、相同假值、场景与宽度设置，完整复验上述七组。after/evidence.json 的 outcome 为 passed、failures 为空、运行退出码为 0；runtimeErrors 与 networkAttempts 均为空，temporaryProfileRemoved 为 true。

本轮没有发现需要补充的可迁移缺失规则、缺失 primitive 或产品实现错误，因此没有在审查阶段追加设计规则或进行第二轮产品修改。已保留首轮证据并完成一次复验，按 ikadesign3 的停止规则结束，不宣称生成结果已具备长期稳定性。

## 相关回归与剩余验证边界

主代理另外实际运行并确认：全量测试 126 pass / 0 fail / 1148 assertions，build 通过，review/extension-review.ts 的本地 fixture 功能流程通过。这些结果由主代理提供，属于相关回归说明，不混入本脚本的七组测量；本地 fixture 也不代表真实比赛站点验证。

本轮未验证用户当前浏览器的手工工具栏点击、activeTab 权限手势、真实 ctf.show 页面或登录状态、真实附件/远程目标采集及导入、模型调用，也未覆盖采集请求期间全部加载与失败状态。原生 popup 通过 extension API 自动打开，不能据此推导上述真实场景均已通过。

复验命令（PowerShell，使用已安装浏览器与模块）：

    $env:CTF_POPUP_REVIEW_PHASE='after'
    bun run review/popup-layout-review.ts

命令会重写对应阶段的截图与 evidence.json。本次交付未提交 git。
