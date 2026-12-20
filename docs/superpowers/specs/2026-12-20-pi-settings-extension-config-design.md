# Design: pi-memory 改用 `settings.json` 的 `extensionSettings.pi-memory`

**Date:** 2026-12-20
**Status:** approved

## Summary

pi-memory 不再读取独立的 `memory.json`，改为从 pi 的有效 settings 中读取：

```json
{
  "extensionSettings": {
    "pi-memory": {
      "defaults": { "model": "provider/model-id" },
      "sync": { "remote": "git@github.com:you/project-memory.git" }
    }
  }
}
```

全局文件仍是 `~/.pi/agent/settings.json`，项目文件仍是 `<cwd>/.pi/settings.json`。两层的深合并、项目信任与 settings 覆盖都由 pi 负责；pi-memory 只从合并结果中取出 `extensionSettings.pi-memory`，再交给 core 的 `mergeConfig` 补默认值。

这是**硬切换**：旧的 `~/.pi/agent/memory.json` 与 `<cwd>/.pi/memory.json` 不再被读取，也不做自动迁移或运行时提示。

## Goals / non-goals

### Goals

- 配置统一进入 pi 的 `settings.json`，与扩展安装等设置共用同一文件。
- 保留现有 `MemoryConfig` 字段、默认值、模型/路径/同步校验和 `dream.nudgeAfter*` 宿主扩展位。
- 全局 → 可信项目的覆盖语义不变：嵌套对象逐键合并，项目优先。
- 所有指向配置位置的用户可见错误都改为 `settings.json (extensionSettings.pi-memory)`。
- 双语文档、同步 e2e 指南及 dsh 文档中对 pi 配置来源的描述同步更新。

### Non-goals

- 不改变任何配置键名、默认值、校验规则或记忆磁盘格式。
- 不修改 `memory-core` 的公开 API；`configSource` 仍由 pi 适配层注入。
- 不修改 dsh 的行 config 或其错误文案。
- 不实现旧 `memory.json` 的自动检测、迁移、改写或兼容回退。
- 不增加 `/memory config`、配置写入命令或交互式设置 UI。
- 不调整版本号、不发布包。

## Constraints

- pi 1.5.0 的 `pi.getSettings()` 已公开，返回全局与项目深合并、并应用 overrides 后的 settings。
- 实测 pi 1.5.0 会保留未知顶层键 `extensionSettings`；其中的 `pi-memory` 可随全局/项目 settings 深合并。项目不受信任时，项目层不会进入结果。
- `Settings` 类型没有声明自定义的 `extensionSettings`，读取时在适配层做未知值收窄，不扩展或修改宿主类型。
- core 保持宿主中立，不能出现 `settings.json`、`extensionSettings.pi-memory` 等 pi 专属字符串。
- 历史 spec 是历史记录，不回改其中对 `memory.json` 的描述。

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| `pi.getSettings()` + 提取 `extensionSettings.pi-memory` | 直接使用宿主已合并的有效配置；无需知道文件路径、信任判断或重复实现合并。测试可注入 settings 对象。 | **选择** |
| 在 `loadConfig()` 内用 `SettingsManager.create()` | 仍是 pi 公开 API，但会重新读文件并自行传 `projectTrusted`，可能与宿主已经应用的 overrides 不一致，也重复了宿主职责。 | 不选 |
| 适配层自己读两个 `settings.json` | 可保留旧 `loadConfig(ctx)` 形状，但要重复实现 JSON 解析、深合并、项目信任与错误处理。 | 不选 |
| 继续支持 `memory.json` 回退 | 老用户无需迁移，但存在两个来源和优先级，文档与测试都要长期保留两套语义。 | 用户明确选择硬切换，不选 |

## Design

### 1. 配置加载边界

`pi-memory/src/config.ts`：

- 删除 `readFile`、`node:path`、`CONFIG_DIR_NAME`、`getAgentDir`、`configFiles()` 与 `LoadConfigContext`。
- `loadConfig()` 的入参改为 pi 的有效 settings（`unknown`），另保留平台注入缝用于 `memoryDir` 的 `~` 展开测试。
- 安全提取 `settings.extensionSettings["pi-memory"]`：路径中任一层缺失或不是 plain object 时按 `{}` 处理，不抛错。
- 只对这一份 overlay 执行一次 `mergeConfig(DEFAULT_CONFIG + 默认 memoryDir, overlay)`；`host` 直接从同一 overlay 的 `dream` 读取。
- `memoryDir` 的 `expandTilde` 行为不变。

`pi-memory/index.ts` 在 `session_start` 的既有 `try` 内调用 `loadConfig(pi.getSettings())`。`pi.getSettings()` 与读取逻辑抛出的异常仍走现有「Failed to load memory config」配置错误态。

### 2. 用户可见来源

`PI_CONFIG_SOURCE` 改为：

```text
settings.json (extensionSettings.pi-memory)
```

core 生成的文案因此形如：

```text
no model for dream — set "dream.model" or "defaults.model" in settings.json (extensionSettings.pi-memory)
```

`/deep-dream` 的检查标题、同步 remote 指引、路径错误和关闭同步提示都使用同一来源。`sync.ts` 中「未初始化却要求换 remote」的专属文案同步更新。

### 3. 测试

`pi-memory/tests/config-paths.test.ts` 更名为 `config.test.ts`，并分为两组：

1. **settings 接线**：用临时全局/项目 `settings.json` 和真实 `SettingsManager` 验证 `extensionSettings.pi-memory` 的项目覆盖、信任排除，以及 `pi.getSettings()` 同源对象的读取方式。
2. **配置语义**：把原先写入 `memory.json` 的 overlay 直接作为有效 settings 输入；保留模型、默认值、路径展开、nudge、未知旧键等全部既有用例。

新增负向钉子：

- 只有旧 `memory.json` 时使用默认值，证明硬切换。
- 顶层 `memory` 或其他扩展段（例如 `extensionSettings.other`）不被读取。
- `extensionSettings.pi-memory` 为 `null` / 非对象时回退默认值；`extensionSettings.memory` 与顶层 `memory` 一样不被读取。

接线测试 harness 的 fake `pi` 提供 `getSettings()`，`setupSession()` 写入的是 `agentDir/settings.json` 的 `extensionSettings.pi-memory`；依赖真实配置的直接 `loadConfig()` 调用改为传入该 settings。所有精确错误文案与「同步命令不改配置文件」的断言改用新来源和 `settings.json`。

### 4. 文档

更新当前状态文档中的示例、错误文案和路径说明：

- `pi-memory/README.md` / `README.zh.md`
- `docs/reference/pi-memory.md` / `docs/reference/pi-memory.zh.md`
- `docs/reference/memory-core.md` / `docs/reference/memory-core.zh.md` 中指向 pi 配置来源的句子
- `dsh-memory/README.md` / `README.zh.md` 与 `docs/reference/dsh-memory.md` / `.zh.md` 中「与 pi 的 memory.json 同名/对照」的表述
- `docs/guides/sync-e2e.md`

dsh 代码与测试里仅用于说明「dsh 不读 pi 配置」的注释同步改名；dsh 的运行时行为和错误来源不变。历史 `docs/superpowers/specs/**` 与 `pi-memory/docs/superpowers/specs/**` 不改。

## Verification

- `pnpm -F @yandy0725/pi-memory typecheck`
- `pnpm -F @yandy0725/pi-memory test -- --pool=threads`
- `pnpm run check`
- 必要时运行根 `typecheck` / `lint`，确认文档外的共享引用没有遗漏。
- 全仓搜索当前代码与当前文档中的 `memory.json`，只剩历史 spec、dsh 的负向断言/历史对照，以及明确说明旧文件不再读取的位置。
