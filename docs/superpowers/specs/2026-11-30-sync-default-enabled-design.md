# Sync 默认启用与可操作的配置错误提示

## 意图

让跨设备同步默认处于启用状态，并确保默认启用后缺少或写错同步配置时，用户既能看到如何修正，也能看到如何显式关闭同步。

## 目标与非目标

- 将共享的 `DEFAULT_CONFIG.sync.enabled` 改为 `true`，同时作用于 pi-memory 与 dsh-memory。
- 保留显式 `"sync.enabled": false` 的完整关闭语义：不初始化同步，也不要求 remote 等子配置合法。
- 未初始化且 remote 为空时，仍只让同步不可用；本地 store、memory 工具与索引保持可用。
- 所有 `sync.enabled === true` 时的同步配置校验错误都附带 `set "sync.enabled": false` 的关闭方法；pi 指向 `memory.json`，dsh 指向 `plugin row config`，core 的默认文案保持宿主中立。
- 不新增同步命令、配置键或运行时迁移，不改变已初始化后 origin 优先、空 remote 合法的契约。

反目标：让同步配置错误拖垮整个记忆层；在 remote 未配置时访问网络；继续建议使用在新默认值下无效的 `unset "sync.enabled"`。

## 方案

### 已选：共享默认值 + 统一启用态错误提示

在 memory-core 修改默认值和 `syncConfigErrors`。启用态的 remote、branch、`pullOnStart`、`pushOnWrite` 与三个超时配置错误均追加同一句可操作的关闭提示，并复用现有 `configSource` 注入。`sync.enabled` 自身类型错误已经让同步保持关闭，不追加冗余提示。已初始化后的空 remote 仍不产生错误。

示例：

```text
sync is enabled but "sync.remote" is empty — set "sync.remote" or disable sync by setting "sync.enabled": false in memory.json
```

优点是默认值、校验和宿主文案仍各有单一出口，两个适配层不会漂移。缺点是多条配置错误会分别携带关闭提示，文本更长；这是为了保证每条错误单独出现时也可操作。

### 未选：只改 remote 错误

改动更小，但其他启用态配置错误没有关闭方法，不满足统一的错误修复体验。

### 未选：适配层分别包装

会在 pi 与 dsh 重复拼写规则，并绕开 core 已有的中立校验与 `configSource` 注入边界。

## 实现范围

- `memory-core/src/config.ts`：默认值、注释与启用态校验错误。
- core 配置测试及 pi/dsh 接线测试：钉住默认启用、显式关闭、配置来源、非致命降级和提示文案。
- 根 README、两个适配层的中英 README 与现有中文参考文档：更新默认值，说明未配置 remote 的非致命错误及关闭方法。
- 不改同步引擎、传输、manifest、命令语义和公开 API 形状。

## 验证

先写失败测试再实现；运行三个包的测试、typecheck、lint、 neutrality/依赖与 LICENSE 闸门，并检查文档链接、锚点和代码围栏。主工作树保持干净，所有改动只在隔离 worktree 中进行。
