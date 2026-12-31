---
name: fieldwork-design
description: 用于本地专业工作台的仪表盘、主从列表、长文本阅读器和表单编辑器；强调密集信息的可读性与状态真实性。
version: 2026-12-31.1
---

# 1. Scope and Priority

- [MUST] 本规范管理网页工作台的布局、排版、交互反馈和状态呈现。
- [SHOULD] Decision：使用浅色主题；本轮不增加主题切换。依据：减少首版视觉和维护分支。
- [MUST] 冲突依次保护事实与用户要求、可访问性、主要操作、已有约定、视觉表达。

# 2. Brand and Readers

- [SHOULD] Decision：使用浅灰中性底色、白色表面和少量深青操作色，呈现简洁的开发工作台。依据：用户反馈现有 UI 不美观，本轮改善视觉层级与密度。
- [SHOULD] Decision：面向桌面熟练用户保留紧凑导航、清晰分组和等宽标识；窄屏重排为单列。依据：用户要求 localhost 工作台。
- [MUST] 文案使用直接的动作和可观察状态，不用装饰性口号填充空白。

# 3. Page Structure and Composition

- [SHOULD] Decision：桌面使用 208px 左侧导航和弹性内容区；内容区内边距 32px，最大宽度 1560px。依据：保留目录导航并为编辑器增加空间。
- [SHOULD] Decision：仪表盘先放左对齐标题和右侧主操作，再放窄统计带及主从内容；次要信息位于下方。依据：优先呈现当前工作。
- [SHOULD] Decision：主从布局左侧约 42%，右侧约 58%；窄屏改为上下布局。依据：保证长文本可读宽度。
- [SHOULD] Decision：编辑器使用约 240px 的紧凑目录与弹性表单两栏，分组用留白和细线区分，次要录入可使用原生 disclosure。依据：用户反馈表单杂乱，本轮缩短滚动并突出主要操作。
- [MUST] 每个可见页面恰有一个 h1，正文顺序与视觉阅读顺序一致。
- [SHOULD] Decision：浏览器扩展弹窗使用 380px 固有宽度，并在根元素与正文同时声明最小宽度，避免原生弹窗按初始视口收缩；顶栏与短操作文字保持横排，长题名自然换行。依据：用户截图中扩展弹窗收缩，文字与按钮变为逐字竖排；仅适用于扩展弹窗。
- [SHOULD] Decision：扩展弹窗使用紧凑顶栏、16px 内容边距、20px 主标题和上下排列的主要操作；次要配置与长说明可折叠，列表区域独立滚动。依据：扩展可用空间有限，需要在首屏看见主要操作；不改变工作台网页布局。

# 4. Visual Rules

- [SHOULD] Decision：正文使用系统字体栈 `Segoe UI, Microsoft YaHei, PingFang SC, sans-serif`；标识使用 `Cascadia Code, Consolas, monospace`。依据：无外部字体下载。
- [SHOULD] Decision：正文 14px/1.65、标签 12px/1.5、分组标题 16px/1.4 及 600 字重、h1 26px/1.25 及 650 字重。依据：减少页首占用，保持中文密集信息层级。
- [MUST] 主要信息保持可读对比度；状态同时使用文字，不能只靠颜色。
- [SHOULD] Decision：页面背景、表面、正文、次要文字和分隔线分别使用 public/styles.css 的 `--bg`、`--surface`、`--surface-muted`、`--ink`、`--muted`、`--border`。依据：纸张与墨色方向；实装 token 是颜色值的来源，选中态文字已按对比度审查修正。
- [SHOULD] Decision：`--bg:#f6f8fa`、`--surface:#ffffff`、`--surface-muted:#f0f3f5`、`--ink:#17252c`、`--muted:#5f6d76`、`--border:#e1e7eb`、`--accent:#176c64`、`--accent-soft:#eaf4f1`、`--success:#24654a`、`--warning:#845d12`、`--danger:#ab3035`、`--sidebar:#ffffff`。侧栏正文、次要文字与分隔线使用 `--sidebar-ink:#25343b`、`--sidebar-muted:#5f6d76`、`--sidebar-line:#e1e7eb`。依据：用户反馈后的浅色中性视觉调整，操作与状态语义分离。
- [SHOULD] Decision：间距使用 4、8、12、16、24、32、40px；常规控件高 40px，紧凑控件至少 32px。依据：表单与列表共用节奏。
- [SHOULD] Decision：面板用 1px 边框、12px 圆角；按钮和输入用 8px 圆角；只为浮层使用轻阴影。依据：以分隔和对齐表达层级。
- [MUST] 表格在自己的容器内横向滚动，不压缩正文，也不使文档整体横向溢出。
- [MUST] 同列 th 与 td 使用相同对齐方式；数值使用 tabular-nums。
- [SHOULD] Decision：1080px 以下主从区单列；760px 以下侧栏收为顶部导航，内容边距 16px，表单单列。依据：在手机宽度保留完整功能。
- [MUST] 按钮、链接、输入和其他可聚焦元素显示 2px 清晰 focus-visible 外框。
- [MUST] 输入具有关联标签，错误文字放在相关控件附近；忙碌按钮有文字反馈并防重复提交。
- [MUST] 空状态说明当前没有内容并提供一个相关操作，不显示虚构数值或成功状态。
- [MUST] 不将敏感凭据、内部异常堆栈和隐藏推理放入界面日志。用户明确配置的保存路径可以在设置里显示。
- [SHOULD] Decision：图标使用自制线性 SVG，线宽 1.6，尺寸 18px，继承文字颜色；不加载外部图标。依据：离线可用。
- [MUST] 动画尊重 prefers-reduced-motion；状态变化不使用闪烁。

# 5. Available Primitives

| Role | Implementation name or value | Source or path | Usage condition | Status |
|---|---|---|---|---|
| 语义颜色 | `--bg --surface --surface-muted --ink --muted --border --accent --accent-soft --success --warning --danger --sidebar` 及各状态的 `*-soft`、侧栏的 `--sidebar-ink --sidebar-muted --sidebar-line` | public/styles.css :root | 所有颜色 | implemented |
| 正文与层级 | `body`、`--font-body --text-base --text-sm --text-xs --text-lg --text-xl --text-h1 --weight-regular --weight-medium --weight-strong --weight-heading` | public/styles.css | 常规阅读和标题 | implemented |
| 等宽文本 | `.mono`、`--font-mono` | public/styles.css | 标识、代码、精确数值 | implemented |
| 间距与圆角 | `--space-1 --space-2 --space-3 --space-4 --space-6 --space-8 --space-10 --radius-control --radius-panel` | public/styles.css :root | 共享间距与轮廓 | implemented |
| 页面容器 | `.app-shell .sidebar .main-content` | public/styles.css | 桌面与窄屏外框 | implemented |
| 主从容器 | `.split-layout` | public/styles.css | 两栏浏览 | implemented |
| 面板 | `.panel .panel-header .panel-body` | public/styles.css | 同一层的内容分组 | implemented |
| 按钮 | `.btn .btn-primary .btn-secondary .btn-ghost .btn-danger` | public/styles.css | 动作控件 | implemented |
| 表单 | `.field .form-grid .input .textarea .select .help .field-error` | public/styles.css | 录入与说明 | implemented |
| 状态 | `.status .status-neutral .status-success .status-warning .status-danger` | public/styles.css | 有文字的离散状态 | implemented |
| 表格 | `.table-wrap .data-table` | public/styles.css | 密集数据 | implemented |
| 空状态 | `.empty-state` | public/styles.css | 确认没有数据 | implemented |
| 对话框与通知 | `.dialog .toast` | public/styles.css | 编辑浮层与短反馈 | implemented |
| 扩展弹窗布局与控件 | `.fw-custom-*`、`button`、`input`、`details`、`summary` | extension/popup.css | 扩展包内的独立弹窗；沿用上述语义颜色、字体、控件与 focus 规则 | implemented |

- [MUST] 页面只使用上述公共 primitive 名称；新增页面布局类使用 `fw-custom-` 前缀，并在所属样式入口内实现。工作台使用 public/styles.css，扩展弹窗使用 extension/popup.css。
- [MUST] 页面样式不得重定义公共 primitive 的字体、边框和语义颜色；需要变体时在公共样式中实现。
- [SHOULD] Decision：嵌套示例为 `<section class="panel"><header class="panel-header">…</header><div class="panel-body">…</div></section>`。依据：统一分组外观。

# 6. Copy and Number Formats

- [MUST] 页面区分待处理、进行中、失败和未验证，不把请求已发出写成操作成功。
- [SHOULD] Decision：按钮使用“新增”“保存”“测试连接”等动作；错误包含问题与下一步，不包含堆栈。依据：中文本地工作台。
- [SHOULD] Decision：持续时间显示 ms、s 或 min；文件大小使用 B、KiB、MiB；比率保留最多一位小数；缺失值显示“—”。依据：便于比较。
- [MUST] 费用估计与实际记录明确区分；不可用的费用不显示为 0。
- [MUST] 推测及自动估计带“估计”或“未验证”标识。

# 7. Anti-Patterns

- [SHOULD] 不将居中 hero 加卡片网格作为默认页面。
- [SHOULD] 不在卡片内再嵌套同样外观的卡片。
- [SHOULD] 不为装饰图标添加彩色底块。
- [SHOULD] 不在 primitive 之外散落字号、字重和颜色字面值。
- [SHOULD] 不用细小低对比文字呈现主要信息。
- [SHOULD] 不给普通元信息添加胶囊标签。

# 8. Implementation and Integration

- [MUST] 工作台样式入口为 public/styles.css，所有共享 token 在其 :root 中定义。扩展弹窗因独立打包使用 extension/popup.css，在其 :root 中映射相同语义 token 值，不加载远程样式。
- [MUST] 使用已安装的系统字体和自制 SVG，不依赖远程字体、CDN 或图片。
- [SHOULD] Decision：固定浅色主题并让原生控件使用 light color-scheme。依据：本轮范围。

# Glossary

| 名称 | 含义 |
|---|---|
| primitive | 上表中可复用的视觉样式 |
| `.panel` | 以边框区分的同层内容分组 |
| `.split-layout` | 响应式主从布局容器 |
| `.mono` | 标识和代码的等宽排版 |
| `.status` | 带文字的离散状态外观 |
