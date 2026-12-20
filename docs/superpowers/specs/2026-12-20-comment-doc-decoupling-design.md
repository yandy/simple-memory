# Design: 注释与当前文档的跨宿主解耦、过程叙事清理

**Date:** 2026-12-20
**Status:** draft

## Summary

本次清理不改变任何运行时行为，目标是降低“修改 pi 配置名称却要同步修改 dsh 注释和测试”的维护耦合，并删除源码中已经失去读者的过程叙事。

清理分两类：

1. **配置解耦**：dsh 的注释、README、参考文档和测试不再直接追踪 pi 的具体文件名、扩展段名与实现文件；需要表达共享语义时，指向 core 的 `MemoryConfig` 或“pi 适配层”这一稳定边界。
2. **过程叙事清理**：删除 spec 坐标、评审/ledger 编号、旧实现故事、版本演进和重复复述；保留解释并发、锁、崩溃窗口、平台差异、凭据/隐私、用户契约与宿主差异的部分。

不进行用户参考文档的信息架构重排：不移动完整配置表、不同步迁移标题锚点，也不把共享同步章节从 pi 文档搬到 core。

## Goals / non-goals

### Goals

- dsh 的注释与测试不再因为 pi 的 `settings.json` 或 `extensionSettings.pi-memory` 改名而失效。
- dsh 测试改为校验自己的 `plugin row config` 措辞与行为，而不是禁止一串 pi 专属文件名。
- memory-core 的注释和测试示例使用宿主中立的 “host configuration” 说法。
- 删除源码中的过程坐标、历史评审和旧版本叙述，同时保留当前仍成立的技术约束。
- 对同一 subtle rule 只保留一份完整解释，其他位置用短句说明当前规则，避免多段长注释各自演化。
- 全部改动可由现有 typecheck、lint、neutrality 与测试闸门验证。

### Non-goals

- 不改任何可执行逻辑、错误字符串、prompt、导出 API、依赖版本或包版本。
- 不移动 `pi-memory.zh.md` / `dsh-memory.zh.md` 的章节结构，不做配置表和同步章节的归并。
- 不删除历史 `docs/superpowers/specs/**`、验收记录或其他带日期的历史材料。
- 不删除跨宿主行为一致性说明：prompt 渲染、索引字节一致、recall 去重、sync 调度差异、无退出 flush 等仍是有效契约。
- 不改变 memory-core neutrality gate，也不把 pi/dsh 专属名称或禁用坐标引入 core 注释。
- 不追求机械删除固定比例的注释；如果一段长注释仍解释失败模式，就保留或只压缩措辞。

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| 删除所有提到另一宿主的注释 | diff 最小、耦合最低，但会丢失共享记忆格式、召回去重、同步顺序等兼容性原因 | 不选 |
| 按“稳定边界 vs 易变细节”分类清理 | 去掉文件名、实现文件指针和过程坐标；保留行为契约与风险说明 | **选择** |
| 全面重写三包注释并移动用户文档章节 | 行数下降最多，但审查面大、容易丢失不变量和文档锚点 | 不选；用户也未选择文档信息架构重排 |

## Review policy

### 1. 跨宿主引用

按以下规则处理：

- **删除或泛化**：具体 pi 配置路径、`pi-memory/src/...` 文件指针、`headlessFor` 等内部函数名、单纯“与 pi 一样”的历史对照。
- **保留实质**：若后半句解释的是当前行为规则，改写成宿主中立表述。例如保留“`memoryDir` 是 per-harness 配置，两个宿主必须显式覆盖到同一目录”，删除 pi 文件名。
- **保留差异说明**：dsh 没有交互确认、没有退出 flush、使用 serial sync、pre-step recall 等内容继续保留。
- **core 中立**：`memory-core/src` 与 `memory-core/tests` 中的 `memory.json` 示例改为 `host configuration` 或 `injected configSource`；不得加入新的 pi/dsh 专属路径、斜杠命令或过程坐标。

### 2. dsh 测试去耦

现有 9 处负向断言通过匹配 `settings.json` / `extensionSettings.pi-memory` 来防止 dsh 指向 pi。它们改为：

- 优先断言完整的 dsh 错误句，包括任务键与 `plugin row config`；
- 动态内容使完整句子不稳定时，断言固定前缀、任务键和 `plugin row config`；
- 测试名称与注释改为 “row config vocabulary”，不再以 “not pi settings” 为标题。

测试仍必须证明 dsh 给用户的是可执行的行 config 指引，但不再依赖 pi 的配置命名。

### 3. 过程叙事

**删除：**

- `spec §…`、`D13`、`R42`、`Finding …`、`Plan C …`、ledger、终审等坐标；
- “旧实现/原来/曾经/本次评审/后来改成”等故事性句子；
- 已被当前类型或函数名直接说明的字段标签；
- 同一规则在 `sync/diff.ts`、`sync/engine.ts`、`sync/scan.ts` 等处的重复长推导。

**保留或压缩为当前规则：**

- Windows 保留设备名、路径形态、inode/case folding、SMB/ReFS、EBUSY/EPERM 与重试；
- `ENOENT/ENOTDIR` 与其他错误的 fail-closed 分类；
- 锁顺序、逻辑锁、generation、mutation queue、drain/dispose 与写入竞争；
- 凭据脱敏、反注入、symlink TOCTOU、deep-dream 隐私边界；
- 空索引、截断顺序、`null`/`FAILED` 含义、工具 schema 与 prompt 三通道契约；
- 当前宿主版本兼容约束与“为什么不用另一种抽象”的决策依据。

“本次”不做全局替换：当它表示 “this run / this invocation” 时仍是有效技术含义。

## Execution shape

按三个独立可验证的批次实施：

1. **配置解耦**：dsh 源码注释、测试断言/名称、README/reference、sync e2e、core 的配置来源示例，以及 pi 中少量指向 dsh 的易变表述。
2. **机械去过程化**：adapter 中的 spec/评审坐标、core 中的旧版本/旧实现句子、纯重复字段标签。
3. **压缩重复长注释**：优先处理 `sync/engine.ts`、`sync/diff.ts`、`sync/scan.ts`、`sync/device.ts`、`store/fs-lock.ts`、`dsh-memory/src/index.ts`、`surfacing.ts` 等高价值文件；每段压缩后仍须点名它防止的失败模式。

预计触及约 20–30 个文件，净减少数百行注释。若某个文件需要大规模重写才能继续压缩，则停下保留原样，不把清理扩大成逐文件重写。

## Verification

- `pnpm run check`
- `pnpm run typecheck`
- `pnpm run lint`（既有 warning 不扩大）
- `pnpm run test -- --pool=threads`
- 单独运行 core neutrality 测试，并搜索新增的禁用坐标/宿主命令。
- `git diff --check`；逐文件确认没有改动字符串字面量、prompt、错误文案或可执行逻辑。
- 全仓搜索当前源码与当前文档中的 `memory.json`，只允许历史材料和专门证明旧文件无效的 pi 测试存在。
