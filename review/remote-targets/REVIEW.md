Scenario: 远程 Web 实例新增表单与任务连通性结果
Input: 临时独立 dataDir、随机本机端口、五个目标（HTTP 200、403、302、HEAD 405 后 GET 200、连接拒绝）；无模型、无密钥、Shell 和自动运行关闭。标题与题面固定为本地连通性验收内容。
Viewport: 1440 × 900；390 × 844
Theme: light
design.md version: 2026-12-31
Generation context: 既有实现；本审查上下文阅读了源代码与 design.md。
Review method: bun run build；bun run review/remote-targets-ui.ts；本地 Edge 159.0.4402.78 / Puppeteer；axe WCAG 2 A/AA、2.1 AA；DOM、计算样式、真实点击和截图人工查看。
Result: pass，首轮加一次修复复查，随后停止。
Violations:
- Implementation error（已修复）：远程目标 URL 的校验错误仅显示在长弹窗底部，违反 design.md 第 4 节的“错误文字放在相关控件附近”。现将错误置于该控件下方，关联 aria-describedby，设置 aria-invalid，并将焦点移回输入；编辑后清除错误。
- Environment issue（已修复）：既有审查脚本的模型 API 正则字面量语法损坏，已修正后运行。
Deviations:
- 新增任务弹窗在两个视口内均使用原生垂直滚动，维持既有字段顺序和设计；创建操作可滚动到达且已实际提交成功。
Open questions:
- 无阻塞项。
Limits:
- 仅本地 HTTP fixture；未检查真实平台、TLS、DNS、认证、外部网络超时或挑战解题结果。
- 未发送任何真实模型请求；无模型运行仅验证 needs_input。未读取项目 .data 或真实凭据，未触碰用户的 4317 服务。
- 此记录覆盖新增表单、远程检查结果与指定交互；不代表所有页面和浏览器均通过。文件产物的存在与公开列表通过 API/文件读取断言；Prompt 通过 UI 生成并检查正文。
- 检查程序使用现有全局 puppeteer-core、axe-core 和已安装 Edge，未安装 SDK、浏览器或其他依赖。

首轮：initial/metrics.json 与四张 full-page 图完整保留。人工查看 desktop-dialog.png、narrow-dialog.png、desktop-results.png、narrow-results.png。

复查：metrics.json 为 passed；六个状态，每状态均保存 full-page 和 viewport 图。人工查看两个表单视口图、两个错误视口图、两个结果 full-page 图及两个结果视口图。所有状态 h1=1、文档宽度等于视口；缺失类、标签、focus 外框、列对齐差异和 axe violations 均为空；pageerror 为零。

交互证据：
- 非 HTTP、含账号密码和超过 16 个目标在创建前拒绝；多行去重；challenge.json 保存五个目标。
- 检查中按钮有忙碌文字并禁用；重复点击只发一个检查请求；运行、重试和 WP 禁用，取消可用；SSE 更新不丢失忙碌状态。
- 取消被保存；再次检查收到 200/403/302 均显示可达与原始状态码；302 保存地址而不跟随；405 从 HEAD 回退 GET；连接拒绝显示未连通与下一步提示。fixture 未收到 Cookie/Authorization。
- artifacts/remote-checks.json 与任务检查一致并出现在文件 API；Prompt UI 包含目标和实测证据；无模型运行进入 needs_input。

Rule update: 无。问题已由既有 MUST 明确覆盖，不需要新增设计规则。public/styles.css 未在本次审查中新增修改。
