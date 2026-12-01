# Skills 与标准 MCP

Chatopus 的业务接入只包含普通 skill 和标准 MCP。`skills` 注册说明、数据和脚本，`mcpServers` 注册标准 stdio 服务；profile 用 `skillIds` 和 `mcpIds` 选择。核心不导入业务 JavaScript 模块，不提供输入预处理、输出 finalizer、路由 schema 或 skill 生命周期钩子。

## 安装与选择

```json
{
  "skills": [{"id":"document-reader","path":"./skills/document-reader","description":"检索文档并保留段落依据"}],
  "mcpServers": [{"id":"document-store","command":"node","args":["/opt/document-store/server.mjs"],"allowedTools":["search","save"],"envFrom":{"SERVICE_TOKEN":"DOCUMENT_STORE_TOKEN"},"env":{"TASK_DIRECTORY":"{workspace}"},"version":"1"}],
  "business": {"defaultProfile":"default","roomProfiles":{},"profiles":{"default":{
    "name":"文档助手","commonInstructions":"依据用户材料回答。","routerInstructions":"材料对照交 Worker。","workerInstructions":"给出原文依据。",
    "skillIds":["document-reader"],"mcpIds":["document-store"],"memoryFields":[]
  }}}
}
```

目录包含普通 `SKILL.md`，按需附带 scripts、references 和数据。Worker 按需读取说明并直接运行脚本，不需要 Chatopus manifest 或工具注册代码。新业务只需安装资源和修改配置。

MCP 的 `command` 是可执行文件或 PATH 命令，脚本参数使用绝对路径。`envFrom` 从部署 `.env` 或进程环境读取凭据引用；`env` 是字面值。参数和环境值可使用 `{run}`、`{workspace}`、`{threadId}`、`{runId}`、`{revision}`、`{executionAuthority}`、`{scheduleId}`、`{scheduleRunId}`；不支持任意模板执行。单次运行拥有独立连接，服务器断线后不会自动重放操作。`allowedTools` 限制可发现/调用工具，目录与完整 schema 按需获取。

## 通用脚本执行

```json
{"execution":{"enabled":true,"backend":"apple-container","appleContainer":{"executable":"/usr/local/bin/container","image":"registry.example/worker@sha256:<64位镜像摘要>"},"network":"none","timeoutMs":30000,"maxOutputBytes":12000}}
```

全局和 profile 可设置 `permissions: {"web":false,"browser":false,"memory":false}` 关闭相应通用网络或记忆工具。profile 可用 `execution` 覆盖全局执行策略（不允许在 profile 放明文 env）；省略时继承全局。

macOS 使用 Apple 官方 `container` 标准运行时（已验证 1.7.1，Apple Silicon / macOS 26+），Linux 使用 `bubblewrap`。部署者先安装、启动 runtime 并拉取固定 digest 的 Linux 镜像；`appleContainer.executable` 必须是绝对路径，`image` 必须以实际 SHA-256 摘要固定。镜像提供 `/bin/sh`、GNU `/usr/bin/timeout` 与所需 Node/Python 等 Linux 依赖，不挂载宿主 macOS 运行时。可用 `container system start --install-root <prefix> --app-root <state>` 将运行时文件和数据放在独立目录；每个用户只有一套 container 服务。`macos-sandbox` 因后代进程生命周期未解决而停止提供执行，doctor 会明确报告不可用。

Apple 后端每次 exec 创建唯一命名的轻量 VM，默认 1 CPU / 512 MiB、只读根、init 与清理；取消、超时、输出超限和异常退出均停止并删除该命名容器，完成状态等待清理确认。不能确认清理时关闭本执行会话并报告错误。容器内另有固定 GNU timeout（TERM 后 2 秒 KILL）上限，即使宿主服务意外退出，脚本也有有限运行时间。当前 run/workspace 以及运营者显式配置的 `writeRoots` 按原绝对路径读写挂载，skill、`readRoots`、`codeRoots` 只读，宿主回执及私有子目录被空只读 tmpfs 遮盖。挂载路径不可包含逗号。宿主 CLI 不接收业务环境，guest 仅接收显式 `env` 和 HOME/TMP/PATH 等基本设置；默认 PATH 为镜像的 Linux 路径。`network` 明确选择 `none`（无网卡）或 `all`（运行时默认网络）。

后端缺失或实际启动失败时拒绝执行，不降级为裸 shell。默认不启用终端。运营者可通过 `writeRoots` 加入授权写目录，模型不能自行增加挂载根。部署者须验证实际隔离策略，cwd 不是隔离边界。

共享知识的来源、去重和事务校验由相应 skill 的独立写入服务负责；不能同时给予普通终端绕过该校验的共享目录写权限。MCP 自身不是沙箱，服务器进程应使用适当的系统权限。

## 通用资源与交付

资源工具包括 `skills_list`、`resource_read`、`resource_files`、`resource_search`、`artifact_write`、`artifact_publish`、`json_query`、`csv_query`、`web_fetch`。搜索需要 `rg`，CSV 需要配置的 `python`。`workspace` 为本话题持久产物，`run` 为本次运行目录，`history` 为先前运行的只读产物。

文件通过 `artifact_publish` 登记，再在报告中选择返回的 ID；图片与工具结果通过通用产物登记交付。登记不立即发送，Outbox 接受当前有效任务报告后才投递。每次最多 4 个文件，单个 10 MiB、总计 20 MiB；未知上传结果不自动重发。

宿主验证真实工具结果、任务和修订归属，不判断领域语义。计算器仍可校验自己的请求和结果，但模型是否调用必需的计算器由 skill 工作流约束，不存在业务 finalizer 的强制替换保证。

## 浏览器

配置顶层 `browser` 后才提供 `browser_tools`、`browser_call`：

```json
{
  "browser": {
    "command": "npx",
    "args": ["--yes", "@playwright/mcp@0.0.83", "--browser", "chrome"],
    "networkIsolation": "managed",
    "env": {},
    "timeoutMs": 90000,
    "allowedTools": ["browser_navigate", "browser_snapshot", "browser_take_screenshot"]
  }
}
```

默认受管模式只接受固定版本的 Playwright MCP（此例已验证 CLI 参数），此示例使用已安装的 Chrome。部署者也可以选择该版本对应的 Chromium：先运行 `npx --yes --package @playwright/mcp@0.0.83 playwright install chromium`，再设 `--browser chromium`。迁移时保留原浏览器和有头/无头模式，并固定实际安装的 MCP 版本；不要把浏览器升级或切换无头模式混入架构迁移，网站兼容性可能不同。宿主管理独立浏览器、认证出站代理、回环代理绕过规则及 service worker 开关，拒绝覆盖这些设置的启动参数或环境变量。每个任务结束后关闭浏览器和代理。代理逐连接校验全部 DNS 结果并连接已验证地址，网页跳转及子资源也受相同限制；HTTP/HTTPS 仅使用默认端口。

已有自定义 MCP 配置须选择受管方式，或在部署者已提供独立网络隔离后显式设置 `networkIsolation: "external"`；该模式不启动宿主代理。仅靠导航 URL 检查或 Playwright 的 origin 允许列表不能隔离跳转和子资源。不要让浏览器连接可访问管理后台或其他私有服务的网络。

内置网页访问与受管浏览器都要求 DNS 返回真实公网地址。浏览器默认 `dns: {"mode":"system"}`。若系统 DNS 的 fake-IP 模式返回 `198.18.0.0/15` 等保留地址，可在 `browser` 中显式配置 `dns: {"mode":"doh-json","endpoint":"https://1.1.1.1/dns-query"}`，让宿主代理通过指定 DNS-over-HTTPS JSON 服务查询 A/AAAA；这不改变操作系统 DNS 或代理设置。endpoint 必须是无查询参数的 HTTPS 公网 IP 地址，以免启动解析再依赖系统 DNS。配置仅适用于 managed 浏览器；内置 `web_fetch` 仍使用系统 DNS。

DoH 响应有 64 KB、10 秒限制，结果缓存 30 秒。全部地址仍经过相同公网校验，混入私有、保留地址时拒绝整个解析；不会回退到系统 DNS 或放行 fake-IP。浏览器失败会附 DNS 模式及最近最多 8 条代理失败原因，例如 DNS 状态、HTTP 错误、保留网段或连接失败，以区分页面错误和网络策略失败。

子进程工作目录是任务工作区，因此自定义脚本参数应使用绝对路径。MCP 默认继承有限环境变量，并叠加 `env` 的字面值；它不是 `${ENV}` 插值器。配置允许列表还会与宿主 [浏览器策略](../src/tools/browser-policy.ts) 相交，并非任意 MCP 工具都能接入。需要图片回复时，调用 `browser_take_screenshot` 不传 `filename`，使 Playwright MCP 返回图片内容；指定文件名只保存文件，不会登记可发送图片。返回的截图 ID 可在 Worker 报告中选择发送；截图本身不触发群发送，最终附件由本轮宿主产物记录解析和验证。


## 验证和升级

`doctor` 检查所有 profile 引用的 skill，执行 MCP initialize/list/close，以及终端后端的实际启动探测；不调用业务工具、模型或发送聊天消息。成功只证明这些检查通过，不证明每条业务流程正确。

技能说明和执行代码、MCP 配置与版本、执行策略参与能力指纹；共享脚本依赖可在 `execution.codeRoots` 或 `mcpServers[].codeRoots` 中声明绝对目录，纳入内容指纹。执行 codeRoots 同时作为只读根，不能包含动态数据或凭据目录；每个代码根限制 2,000 个文件和 64 MiB。动态知识内容不应导致所有会话失效。更新算法或写入逻辑后运行对应 skill/MCP 的领域测试，核心回归只使用中性样例。

旧配置通过 `node scripts/migrate-capabilities.mjs input.json output.json [mapping.json]` 离线转换，输出以独占方式创建。空旧注册可移除，非空扩展必须逐个明确映射，非空任意插件需人工迁走。转换不会修改数据库或猜测领域行为；复查业务提示词中的旧工具名。定时计划使用版本化迁移，保留历史 run 快照与 trigger key，详情见 [迁移](skills-migration.md)。
