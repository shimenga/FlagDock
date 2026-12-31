# 浏览器采集验收

后续题目列表、远程实例与模型关联验收见 [本轮综合报告](ctfshow-remote-review.md)。本页保留初版采集闭环的验证范围；扩展弹窗排版单独复查。

日期：2026-12-31。执行命令：

    bun run review/extension-review.ts

实际环境：已安装的 Bun、全局 puppeteer-core，以及 Edge 159.0.4402.78；未新增依赖，未访问付费模型。最新运行退出码为 0，结构化结果在 extension-evidence.json。

本次审查发现并修复了一项阻断：popup.js 使用顶层 await，而原 popup.html 将其作为普通脚本加载。已改为 type="module"。复查时在真实 Edge DOM 中执行当前 popup 源码，初始化与导入操作完成且没有 pageerror。

通过的场景：

- CTFd 风格页面中跳过隐藏题目，采集可见弹窗的标题、分类和题面。
- 识别相对附件 URL、保留查询参数、去重同一地址，排除 javascript、blob 和普通页面链接。
- 通用 main 页面识别，以及优先使用用户选区文字。
- 删除 script 和输入控件内容，导入任务保持 autoRun=false、allowShell=false。
- popup 模块通过实际本地配对 API 导入任务，附件进入真实下载队列，验证落盘文件与 fixture 内容一致。
- 错误配对码得到明确错误，不创建额外任务。

范围说明：浏览器页面、模块执行、HTTP API、下载和文件检查均为真实执行；chrome.storage、tabs 和 scripting 由 fixture bridge 提供，以保持测试可重复。此记录不声称验证了浏览器扩展管理页加载、activeTab 权限流程或真实登录平台。扩展侧载步骤见 extension/README.md；复杂认证下载仍需手工补充附件。

浏览器测试使用独立临时 profile，并在 finally 关闭本次创建的浏览器、服务和临时目录。测试启动参数中的 --no-sandbox 仅用于该本机无头审查过程，不写入产品启动命令。
