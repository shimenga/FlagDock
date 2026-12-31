# 模型目录与配置页验收

日期：2026-12-31。使用临时配置、本地模型接口和独立 Edge 配置；没有调用真实付费生成接口。

## 功能与界面

`model-catalog-ui.ts` 已实际运行，`model-catalog/metrics.json` 记录 11 项交互、3 个截图状态、0 个浏览器错误和 0 次生成请求。覆盖选择 Model ID 后自动填写目录上下文、请求不包含 API Key、手动值保护、显式采用目录值、过期响应隔离、已保存配置保护，以及目录不可用时手填保存。

配置页采用浅色中性工作台布局，连接信息、模型限制和高级配置分组；高级配置默认折叠。1440px 桌面和 390px 窄屏检查均无横向溢出、缺失标签／焦点样式或 axe WCAG A／AA 违规，每个截图状态恰好一个 h1。截图：

- `model-catalog/desktop-models.png`
- `model-catalog/narrow-manual-fallback.png`
- `model-catalog/desktop-tasks.png`

## 边界

上下文来自 models.dev 的精确记录，不推测模型家族。已有配置值与同一 ID 下的手动修改受保护；查询失败不会阻止手动保存。刷新目录按钮会重新查询本地接口，仍遵守服务端六小时缓存。

真实用户网关尚未复现：验收时默认工作台没有已保存模型配置。模型发现的实际运行服务验收另见 `live-model-discovery.json` 和 `model-fetch-compatibility.md`。
