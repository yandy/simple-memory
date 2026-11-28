# Windows 数据根改用 `%LOCALAPPDATA%`

日期：2026-11-28
状态：**已批准**
范围：`memory-core` 的 `defaultMemoryRoot()` / 新增 `xdgMemoryRoot()`；`pi-memory` 的迁移提示与死代码清理；全部用户文档里关于数据根的表述。
不在范围：`dsh-memory` 代码（未发布、无存量用户）、磁盘格式（`<git|local>/<project>/`、entry 文件、`MEMORY.md`）、`memory` 工具语义与 prompt 文本、非 Windows 平台的数据根语义、发布与版本号动作。

---

## 1. 背景与目标

现状：`memory-core/src/config.ts` 的 `defaultMemoryRoot()` 是一条**没有平台分支**的 XDG 规则 —— `$XDG_DATA_HOME/simple-memory`，未设置（或非绝对路径）时 `~/.local/share/simple-memory`。Windows 上用户拿到的是 `C:\Users\<u>\.local\share\simple-memory`：功能正确，但不是 Windows 的惯例（隐藏目录、不在 `AppData` 下、备份/同步工具默认不扫）。

目标：**Windows 的默认数据根改成 `%LOCALAPPDATA%\simple-memory`**，其余平台逐字不变；已经在旧路径里攒了记忆的 Windows 用户**不静默丢数据**；顺手清掉已经没有任何用户群的 2.x 迁移逻辑。

非目标：让三平台共享同一个物理路径（跨设备靠同步，不靠同路径）；给 `dsh-memory` 加任何迁移相关代码；自动搬动用户数据。

反目标：升级后 `/memory` 里空无一物而用户不知道发生了什么 —— 这是本次改动唯一的真实风险，`pathConfigErrors` 的注释里已经把它定性为「用户看到的现象是记忆全丢了」。

## 2. 已确认决策

| 编号 | 决策 | 理由 |
|---|---|---|
| **D1** | `defaultMemoryRoot(env, home, platform = process.platform)`：一条平台规则配一条，`win32` 恒用 `%LOCALAPPDATA%`，其余平台恒用 `~/.local/share`；**`XDG_DATA_HOME` 不参与 win32 的判断** | Windows 上没有 XDG 惯例，没人会为记忆设 `XDG_DATA_HOME`；为这种人保留一条优先级分支，换来的是两套默认值的排序、每个平台两套测试和文档限定词。真设了的人不会没指引：`previousRoot` 仍用 `xdgMemoryRoot()`（它照读 `XDG_DATA_HOME`），提示恰好把他从旧位置搬到 `%LOCALAPPDATA%` |
| **D2** | `LOCALAPPDATA` 未设置、空白、或不是绝对路径时回落 `join(home, "AppData", "Local")` | 与 `XDG_DATA_HOME` 的「相对路径一律忽略」保持同一条规矩：相对根会让「哪个项目用哪个目录」取决于 cwd |
| **D3** | 平台参数是**末尾可选参数**，默认 `process.platform`；core 不新增任何文件 IO（`config.ts` 仍然只做字符串） | 非破坏的签名增量；`pathConfigErrors` / `expandTilde` 已经是「平台参数 + 注入缝」的同一风格。测试显式传平台，才能让 ubuntu 与 windows 两个 runner 断言同一组期望 |
| **D4** | core 新增导出 `xdgMemoryRoot(env, home)`（纯字符串），`defaultMemoryRoot` 的非 Windows 分支复用它 | 「上一版的数据根」就是它，提示逻辑必须用**同一份公式**算旧路径；在适配层抄一遍 `join(home, ".local", "share")` 必然漂移 |
| **D5** | 迁移提示**只在 Windows 上、且只在「本项目旧目录存在而新目录不存在」时**出现；旧根 == 新根（用户把 `memoryDir` 直接配成了旧位置）时永不出现 | 其他平台默认值没变，不存在「旧根」概念。字符串比较是最廉价的守卫：用户自己配的环境不该被当成迁移场景 |
| **D6** | 迁移提示给 **PowerShell** 命令（`New-Item -ItemType Directory -Force` + `Move-Item -LiteralPath`，单引号包裹、内部单引号按 `''` 转义），按整根 / 单项目两种形态 | 现有 POSIX 版 `mkdir -p … && mv …` 在 Windows 上不能照抄。单引号 `LiteralPath` 才不怕用户名里的空格与方括号；cmd 版本不提供，PowerShell 在 Windows 上是默认存在的 |
| **D7** | 删掉 2.x 迁移逻辑：`pi-memory/src/config.ts` 的 `legacyMemoryRoot()`、`pi-memory/src/legacy-hint.ts` 整体重写为 `data-root-hint.ts`、相关测试与 wiring mock 一并清掉 | 2.x 没有用户群，这条路径永远绿、永远没人跑到，留着只会让下一个读代码的人以为存在迁移义务。它只被 `/memory` 状态块用过，不在包入口导出，删除不破坏公开 API |
| **D8** | `dsh-memory` 一行代码都不动（它的 `row-config.ts` 调同一个 `defaultMemoryRoot()`，自动跟随） | 未发布、无存量用户，没有「旧根」可迁 |
| **D9** | 用户文档只说**当前**默认值，不写「从哪个版本开始改的」「老用户怎么搬」 | `AGENTS.md` 的文档规则：文档是现状快照，迁移史留在 git log、PR 与这份 spec |

## 3. 改动清单

**`memory-core`**

- `src/config.ts`：新增 `xdgMemoryRoot(env, home)`；`defaultMemoryRoot` 加 `platform` 参数与 win32 分支（D1/D2/D4）；`DEFAULT_CONFIG.memoryDir` 仍在模块加载时求值，跟随真实平台。
- `src/index.ts`：导出 `xdgMemoryRoot`。
- `tests/memory-root.test.ts`：重写为显式传平台。win32 组（`LOCALAPPDATA` 有效 / 缺失 / 相对 / 空白、`XDG_DATA_HOME` 被忽略、Windows 形状 home 的回落）；POSIX 组保持现有断言；「真实环境」那一条按平台算期望。
- `tests/neutrality.test.ts` 的散文坐标里那句「记忆根是 `$XDG_DATA_HOME/simple-memory`」需要按新规则改写（扫描规则本身不动）。

**`pi-memory`**

- `src/legacy-hint.ts` → `src/data-root-hint.ts`：`detectMemoryRootMoveHint({ newDir, newRoot, previousRoot, cwd, platform })`。非 win32 直接 `null`；`previousRoot === newRoot` 直接 `null`；`newDir` 已存在直接 `null`；旧项目目录不存在 `null`。只剩 `existsSync`，探测过程不写盘。
- `src/config.ts`：删 `legacyMemoryRoot()`（`CONFIG_DIR_NAME` 的 import 仍被 `loadConfig` 使用）。
- `index.ts`：`/memory` 状态块改调新提示器，传入 `previousRoot: xdgMemoryRoot()`；删掉相关 import。
- `tests/legacy-hint.test.ts` → `tests/data-root-hint.test.ts`：按新签名重写，保留「只提示不动数据」「迁移完不再唠叨」「命令指向**配置生效后**的根而不是默认根」「新根已存在时只搬本项目子目录」四条断言，命令断言改成 PowerShell。
- `tests/helpers/wiring-harness.ts` 与 `tests/wiring-commands.test.ts`：mock 更名为新模块与函数名，命令文案断言换成 PowerShell。
- `README.md` / `README.zh.md`：数据根那句改成「Windows: `%LOCALAPPDATA%\simple-memory`；其他平台：`$XDG_DATA_HOME/simple-memory`（默认 `~/.local/share/simple-memory`）」。

**文档**

- 根 `README.md` / `README.zh.md`、`memory-core/README.md` / `README.zh.md`、`dsh-memory/README.md` / `README.zh.md`（如有同句）、`docs/reference/memory-core.zh.md` 与英文版的数据根段落、`docs/reference/pi-memory.zh.md` 与英文版的 `memoryDir` 配置行、`docs/reference/dsh-memory.zh.md` 与英文版的 `memoryDir` 注释行。
- 中文与英文两份例句里的 `~/.local/share/simple-memory` 目录树示例保留 POSIX 形态即可（示例不是默认值声明），但凡**声明默认值**的地方必须带上 Windows 形态。

## 4. 留给实现者的判断

- 提示文案措辞（一句「旧根里有本项目的记忆，搬过来」+ 命令），不新增配置项、不加命令。
- `Move-Item` 是否需要 `-Force`：不加。目标已存在时让 PowerShell 自己报错，比默默覆盖安全；这与现有 `mv` 的行为一致。
- 版本号与发布节奏不在本轮；`docs/guides/release.md` 的流程照旧。
- 若在实现中发现 `defaultMemoryRoot` 的调用点还有别处（`dsh-memory/src/row-config.ts`、两个包的测试），一律不改语义，只跟随。
