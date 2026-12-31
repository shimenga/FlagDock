# localhost 界面审查

日期：2026-12-31。使用 `D:/code/skills-main/ikadesign3/SKILL.md` 及其 review-loop.md 执行一次审查、修复和复查；保留初次输出，不进行第二轮视觉设计。

Scenario: 任务主从页为代表样本，模型编辑页与路由、设置页检查规则迁移。
Input: 独立临时数据目录；空工作台；固定标题“取证练习 · 一份需要复查的事件记录与附件证据”；固定长题面和 record_ 标识；forensics / medium；无附件。功能检查另建立一个触发 SSE 的任务和一个只指向本地端口 1 的模型。
Viewport: 桌面 1440 × 900；窄屏 390 × 844。
Theme: light；本次不提供深色主题。
design.md version: 2026-12-31，项目根目录 design.md。
Generation context: 初始页面由独立 frontend subagent 实现；本次主代理在当前上下文检查源码与实际页面。不是盲测生成。
Review method: 已安装的 Node + puppeteer-core 驱动实际 Edge；DOM、computed style、axe-core WCAG A/AA 检查与截图人工查看；本地 Bun 服务。未安装依赖。
Result: 复查通过，范围见下文。

## 初次证据与修复

原始截图和指标保留在 `before/`，没有以复查输出覆盖。`before/metrics.json` 记录了：

- Implementation error：选中题目行的次要文字对比度为 4.39，低于 4.5；侧栏悬停状态文字为 4.3。公共样式将 --muted 调整为 #626b65、--sidebar-muted 调整为 #b1beb5。
- Implementation error：fw-custom-content、fw-custom-routing-form、fw-custom-route-rows 缺少样式定义。已在共享样式中实现 min-width: 0；事件类型的中性样式也补齐。
- Requirement issue：设置页原先混合复制配对资料，与扩展的两个输入项不一致。已分别提供“复制地址”“复制 Token”，地址为工作台 origin。
- Requirement issue：价格输入清空、表单边界、下载引擎状态和预算说明与实际后端语义不齐。已对齐；未把这些业务更正加入视觉规则。

原有布局在桌面保持 42:58 主从结构，窄屏重排为单列；没有按个人审美重新布局。首次人工查看桌面与窄屏；复查另查看模型编辑页和窄屏文件表。

## 复查证据

执行 `node review/ui.ts after`，2026-12-31 最新运行退出码 0。服务数据为新建临时目录。`after/metrics.json` 保存完整结果：13 个页面／状态快照没有 pageerror、整页横向溢出、缺失标签、缺失样式、表格列对齐错误或缺失焦点轮廓；各状态恰有一个可见 h1，axe 检查无所选规则违规。焦点检查先按 Tab 进入键盘模式，再逐一聚焦可见控件。

同次实际点击完成：新建任务；无执行模型时进入需要补充状态；模型保存；清空并持久化价格；SSE 刷新保留模型草稿；路由保存；配对码遮罩及两个复制控件；Prompt 预览；生成并读取标有“未验证”的本地 WP；窄屏文件表。测试没有点击模型连接或工具测试按钮，没有请求付费接口。

Environment issue：早先功能脚本未等待保存完成，以及持有 SSE 刷新前的元素句柄，导致测试流程中断。脚本已等待实际保存响应，并用 Locator 点击会重绘的任务行和页签；这是测试工具修复，没有引发第二轮产品视觉修改。最终完整运行来自新临时数据，以相同固定题面复查。

## 规则更新与边界

design.md 的公共 primitive 绑定已从待实现更新为实际 public/styles.css 路径；颜色值以共享 token 为准。原规则已覆盖本次对比度、类实现、标签、焦点和滚动要求，没有新增缺乏证据的视觉禁令。Prompt 说明随后按源码事实改为角色模板预览，避免把角色配置模型称为自动路由结果；该文案不改变布局 primitive。

Violations: 本次复查范围内无待修 MUST 或通用不变量违规。
Deviations: 桌面长表单允许纵向滚动，以保留可读控件尺寸；没有为压入首屏而缩小字号。
Open questions: 未对所有题面长度、所有工具事件或所有屏幕宽度穷举。
Limits: axe 与这些检查不等于完整无障碍认证；未用实体手机或屏幕阅读器验收。扩展采集闭环及原生加载边界另见 extension-review.md、native-extension-review.md。本次截图中的路径是临时工作目录，模型和任务是明确的本地 fixture，产品初始数据仍为空。浏览器启动的 --no-sandbox 只用于本机无头审查，不在产品启动器内。
