# 迁移到 Skills 与 MCP

先验证新实现的每项领域能力，再删除旧注册。不要直接把任意模块改名为 MCP 服务；协议服务只提供自身工具，不接管 Router 或最终回复。

1. 记录代码、安装依赖、skill/MCP 版本、实际业务样本和现有定时计划。备份配置、共享数据和一致性 SQLite；暂停入站和调度、排空任务后再进行生产切换。
2. 普通数据查询改为 skill 脚本。外部状态和受限写入使用标准 MCP。提供通用终端所需的隔离后端，验证任务间访问和进程取消。macOS 选择 [Apple container 后端](skills.md#通用脚本执行)，固定 CLI 和镜像 digest，移除 macOS Node/Python 的 readRoots，使用镜像内 Linux 运行时；旧 macos-sandbox 后端保持不可用。先验证普通多进程、输入、分页和超时后的容器列表无残留，再启用执行。
3. 用 `node scripts/migrate-capabilities.mjs old.json candidate.json mapping.json` 输出新配置。输出必须不存在；原配置和数据库均不修改。映射文件示例：

```json
{
  "extensions":{"document-tools":{"skillIds":["document-reader"],"mcpIds":["document-store"]}},
  "mcpServers":[{"id":"document-store","command":"node","args":["/opt/document-store/server.mjs"]}],
  "execution":{"enabled":false,"backend":"bubblewrap","network":"none"}
}
```

非空旧 `plugins` 需先人工迁走。复核原提示词中的旧工具名与隐藏处理假设；转换工具不会猜测这些业务含义。保留模型、记忆身份、人格和无关配置。

4. 未来定时计划的依赖改为 `skill:<id>` / `mcp:<id>`。`src/scheduled-tasks/capability-migration.ts` 提供只读规划与事务应用：使用现有 service.update，保留计划 ID、权限、时区和接收人，递增版本并取消旧排队执行。重复使用同一 migration ID 幂等。历史 run.snapshot、trigger key 和执行配置指纹不清空或重写。过期单次计划需逐项处理，不自动补发。
5. 系统维护可绑定独立 `businessProfileId`，只选择需要的 skills/MCP，用 profile `execution` 覆盖为断网或关闭终端，并设 `permissions: {"web":false,"browser":false,"memory":false}`。用户计划仍受房间 profile 约束；原始 system 身份来自持久计划记录，不能由聊天文本指定。profile execution 不接收明文环境凭据。
6. 新能力契约建立新 Worker 会话，保留原始消息、需求检查点与产物。旧会话不能续接旧工具调用栈。Router 用显式重建机制切换，历史日志仍可审计。
7. 新配置运行 doctor、核心回归、领域回归和实际样本。领域计算器仍验证自身结果，skill 是否调用计算器由模型工作流保证，不再有宿主业务 finalizer。漏调必要工具仍计为质量失败。
8. 启动唯一生产实例，观察自然流量和投递状态。回退使用归档的旧代码/配置；已有新消息时保留当前数据库，不覆盖为旧快照。共享数据回退须检查后续写入并按事务恢复。

比较迁移前后的实际任务完成率、未缓存输入、缓存读取、输出、费率加权成本、工具往返和延迟。删除扩展接口本身不构成节省 token 的证明。
