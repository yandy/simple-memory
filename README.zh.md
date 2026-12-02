# simple-memory

[English](./README.md) | 中文

一份磁盘上的记忆，被你在用的每个 AI coding agent 共享。一条记忆就是一个 Markdown 文件，`MEMORY.md`
索引里每条一行；指向同一台机器的两个 harness 读写的正是同一批文件。

| 包 | 用途 | npm |
|---|---|---|
| [memory-core](./memory-core) | 与 harness 无关的底座：磁盘格式、`MemoryStore`、两级锁、快照、注入策略、`memory` 工具契约。只 import `node:*`。 | `@yandy0725/memory-core` |
| [pi-memory](./pi-memory) | pi 适配层：`memory` 工具、`/memory`、`/dream`、`/deep-dream`、自动浮现与自动提取、跨设备同步。 | `@yandy0725/pi-memory` |
| [dsh-memory](./dsh-memory) | DeepSeek harness（`@deepseek-ai/dsh`，cordis）适配层，与 pi 共用同一份记忆。 | `@yandy0725/dsh-memory` |

宿主专属的那一半（何时注入、怎么渲染、调哪个模型）在适配层；必须处处一致的那一半在 `memory-core`。

## 装上试试

用 pi：

```sh
pi install npm:@yandy0725/pi-memory
```

用 dsh：见 [dsh-memory](./dsh-memory) 的构建 / 打包 / 安装命令。

`memory-core` 不用单独装：两个适配层的发布物里各自带着从本工作区构建的那一份。

## 记忆存在哪

```
<memoryDir>/<git|local>/<project>/
```

默认数据根：Linux 与 macOS 是 `$XDG_DATA_HOME/simple-memory`（`XDG_DATA_HOME` 未设置或为相对路径时用
`~/.local/share/simple-memory`），Windows 是 `%LOCALAPPDATA%\simple-memory`。git 仓库按 remote 落到
`git/<host__owner__repo>`（同一仓库的 clone 与 worktree 共享），其余按绝对路径落到 `local/<path>`。
`memoryDir` 可以覆盖根目录，但它是**每个 harness 各自的配置** —— 要覆盖就在每个宿主里覆盖成同一个值，
否则共享会静默失效。

## 跨设备同步

两个适配层都默认启用同步。在 git 项目里尚未配置或初始化远端时，记忆只留在本机，启动会报一条非致命的
同步配置错误，且不会访问远端；非 git 项目只报一条「不支持该环境」的预告。设置 `sync.remote` 可以让同一仓库
在另一台机器上共用同一批记忆，设置 `sync.enabled: false` 可以关闭同步。见 [pi-memory](./pi-memory)、
[dsh-memory](./dsh-memory) 与[参考文档](./docs/reference/pi-memory.zh.md#跨设备同步)。

一个已知语义：pi 在 `resume` / `fork` / `reload` 里沿用会话开始时录制的索引（改它会破坏 prompt cache），
所以启动收敛照常跑、磁盘照常更新，但**本会话的 `memory_index` 里看不到刚同步来的记忆**，直到下一次
compaction 或下一个会话。见[为什么索引要冻结](./docs/reference/pi-memory.zh.md#为什么索引要冻结)。

## 跨项目 deep dream

两个适配层都有手动的 `/deep-dream`。它读取记忆根下**所有项目**的记忆 —— 完整正文会发给配置的模型 ——
把跨项目都成立的规则整理成一份候选报告，由你自己复制进全局 `AGENTS.md`。源记忆全程只读；没有合格候选
也是正常结果；报告路径由命令给出。模型取 `deepDream.model` 或 `defaults.model`，只在这条命令运行时校验。

细节见 [memory-core 参考](./docs/reference/memory-core.zh.md#deep-dream跨项目共性提炼)。

## 文档

- 参考：[memory-core](./docs/reference/memory-core.zh.md) · [pi-memory](./docs/reference/pi-memory.zh.md) · [dsh-memory](./docs/reference/dsh-memory.zh.md)
- 开发：[架构与硬约束](./docs/guides/architecture.md) · [依赖](./docs/guides/dependencies.md) · [测试](./docs/guides/testing.md) · [发布](./docs/guides/release.md)

## 开发

```sh
pnpm install                   # 根 + 三个 workspace
pnpm run check                 # LICENSE、宿主依赖与 core 依赖闸门
pnpm test                      # 三个包的测试
pnpm run typecheck && pnpm run lint
pnpm -F @yandy0725/memory-core -F @yandy0725/dsh-memory run build   # core + dsh 的 dist/
pnpm run smoke:bundle          # 打包两个内置 core 的适配层并离线安装验收
```

MIT
