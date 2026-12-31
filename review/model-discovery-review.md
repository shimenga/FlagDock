Scenario: 模型配置页获取供应商模型列表
Input: 临时数据库、本地 HTTP 模型元数据模拟接口；含重复 ID、213 字符长 ID、401、空列表、慢响应、Gemini 名称前缀；不访问真实模型供应商。
Viewport: 1440 × 900、390 × 844
Theme: light
design.md version: 2026-12-31
Generation context: UI subagent 继承项目上下文并使用现有 design.md；root 集成与浏览器审查。
Review method: 真实 headless Edge、Puppeteer 实际页面交互、DOM/计算样式、axe-core、截图人工审查；另有本地 HTTP 集成测试。
Result: pass
Violations: 无。三个截图状态均恰有一个 h1，无文档横向溢出，无缺失标签、键盘焦点样式、未实现 class 或 axe WCAG A/AA 违规。
Deviations: 无新增设计偏离。复用已有表单、帮助文字、错误反馈与按钮；新增布局类采用 fw-custom- 前缀，窄屏按钮换行。
Open questions: 无阻断问题。
Limits: 未使用真实付费供应商密钥，不声称所有代理均支持 /models；接口不支持时可手动填写 ID。浏览器取消会隔离旧结果，上游请求仍受后端自身超时和分页限制。

## 验证结果

- `bun run build` 通过，无新增依赖。
- `bun test`：59 pass、0 fail、497 个断言，7 个测试文件，60.39 秒。包含本次新增 16 个后端模型发现测试。
- `bun run review/model-discovery-ui.ts`：15 项交互检查通过，3 个截图，浏览器未捕获错误，0 次模型生成请求。
- 已更新默认 4317 端口的运行服务；`bun run review/live-model-discovery.ts` 用本地模拟接口验证实际服务能获取列表，且查询前后已保存配置完全一致。
- API 覆盖 OpenAI Chat、OpenAI Responses、Gemini、Anthropic 的认证与分页；覆盖保存密钥复用/临时覆盖/清除、禁用配置、草稿、不持久化、去重、分页上限、大小限制、超时、重定向和跨站拒绝。
- UI 覆盖不填写名称/Model ID 即获取、搜索选择、SSE 保留草稿/列表、保存、空 Key 复用保存凭据、搜索不标脏、长 ID、过期响应隔离、认证失败提示、获取失败后手填保存、合法空列表、Gemini ID 标准化。

截图与 DOM 指标位于 `review/model-discovery/`；完整测试输出位于 `review/test-model-discovery.txt`。

本轮没有发现需要新增到 design.md 的可复用视觉规则，未修改现有设计系统。两次验收脚本修正仅涉及测试工具：持续 SSE 连接不使用 networkidle0 等待；焦点样式检查先切换键盘输入模式以匹配 :focus-visible。产品实现无需视觉修正。
