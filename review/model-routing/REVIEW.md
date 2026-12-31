Scenario: 模型保存后的主要执行关联、帮助与反馈
Input: 临时独立 dataDir、随机本机端口、两个无密钥的本地 fixture 模型；未点击连接测试、工具测试或执行任务。models.dev 注入空的本地 loader。
Viewport: 1440 × 900；390 × 844
Theme: light

design.md version: 2026-12-31
Generation context: 在既有模型编辑器内增加帮助与保存反馈；本上下文已阅读源代码与 design.md。
Review method: bun run build；bun run review/model-routing-ui.ts；Edge 159.0.4402.78 / Puppeteer；axe WCAG 2 A/AA、2.1 AA；真实保存、页面导航、API 对照、DOM 与计算样式断言，以及四张视口截图人工查看。
Result: pass，针对本次模型保存修正的一轮验收。未重复远程目标的大范围审查。
Violations: 无。
Deviations: 无；帮助文字、链接与保存通知沿用现有 primitive，无新增样式。
Open questions: 无阻塞项。

交互证据：
- 首个启用且支持工具的模型保存后，实际路由自动关联；帮助显示模型名称，通知明确“已设为主要执行模型”。通过帮助链接进入模型路由，无需刷新即能看到新关联 ID。
- 修改当前主模型后，关联保持，通知明确“当前用于主要执行”。
- 保存另一个可执行模型后，原主模型保持，通知说明可在模型路由调整。
- 通过真实路由表单清空主模型后，两个可执行模型同时存在；再次保存模型不自动猜测，帮助显示“尚未指定”，通知提示到模型路由选择，帮助链接可用。
- 四个截图状态均恰有一个 h1，无文档横向溢出；缺失标签、样式类、2px focus 外框与 axe violations 均为空；pageerror 为零。
- 本地模型 fixture 请求数为零，外部浏览器请求为零。全部使用临时数据，结束后关闭服务并清理。

Artifacts: metrics.json；desktop-auto-primary、narrow-auto-primary、desktop-manual-routing、narrow-manual-routing 各有 full-page 与 viewport PNG。四张 viewport PNG 已人工查看，帮助、路由链接、保存按钮和反馈均可读。

Limits: 仅覆盖模型保存与路由反馈；未验证真实供应商、真实密钥或模型推理。目录 loader 为本地空数据，所以截图显示目录不可用并保留原值，这是 fixture 的预期状态。未读取项目 .data 或真实凭据，未触碰用户的 4317 服务。

另按最终接口审查，将排队 queued 任务的“测试连通性”按钮一并禁用，以与后端拒绝状态一致；本次无需新视觉轮次，build 已覆盖语法检查。

Rule update: 无；沿用既有状态真实性、反馈与表单规则。
