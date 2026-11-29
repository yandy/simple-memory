# 包管理器切换到 pnpm：设计

## 意图

本仓现在由 npm workspaces 驱动：根 `package.json` 的 `workspaces` 字段 + `package-lock.json`，CI 用
`npm ci`、脚本里用 `npm pack -w` / `npm view`、发布用 `npm publish --provenance --workspace=`。
目标是让 **pnpm 成为唯一包管理器**：安装、锁文件、工作区选择、打包、发布、CI 闸门全部只走 pnpm，
不留双锁文件或双工作区定义。

动机是跟 pnpm 生态惯例对齐（依赖声明诚实、锁文件可读、安装可复现），不是「本地装得快一点」。

## 目标 / 非目标

目标：

- 一份锁文件（`pnpm-lock.yaml`）、一处工作区定义（`pnpm-workspace.yaml`）。
- `node_modules` 用 pnpm 默认布局（isolated，不 hoist）：哪个包 import 了没声明的东西，就失败。
- 现有闸门继续跑：三道 `check:*`、`test-dist`、`workspace-smoke`、`registry-smoke`、`pack-smoke`。
  （`lockfile-sync` 不在这份名单里：它那一层已由安装步骤的 frozen 校验接管，见 D9。）
- 文档里所有面向使用者的命令都是 pnpm。

非目标：

- 不改任何包的公开 API、磁盘格式、宿主依赖策略、发布顺序规则。
- 不引入 `workspace:` 协议，不改适配层对 core 的 caret 范围（发布契约，见 `docs/guides/dependencies.md`）。
- 不引入 changesets / `pnpm version` 的 change-intent 发布流：版本 bump 仍是显式改 `package.json`。
- 不追求「npm 与 pnpm 双跑」。

## 约束

- **适配层的 `dependencies` 写真实范围**（`^x.y.z`），由 pnpm 的 workspace 链接在仓内解析到
  `memory-core`：`linkWorkspacePackages` 必须是显式的，不能让默认值漂走。
- **不钉 registry**：用各机器自己的配置（本机是 npmmirror，CI 是 npmjs）。锁文件不记录默认 registry 的
  tarball URL（只记版本与 integrity），同一版本从两边解析出的锁文件一致。
- **不使用 `.npmrc`**：仓内不声明任何 registry / auth / 解析设置。改变 `node_modules` 结构与解析策略的设置
  写进 `pnpm-workspace.yaml`（如 `linkWorkspacePackages`）。
- **`test` 的顺序语义不变**：npm 的 `--workspaces` 是串行的，pnpm 的 `-r run` 默认并发，必须显式钉
  `--workspace-concurrency=1`。
- **不 hoist**：靠隐式 hoist 才能解析的 import 要补声明，不许用 `shamefullyHoist` / `nodeLinker: hoisted`
  抹平。
- **依赖构建脚本默认被拒**（`strictDepBuilds` 默认 `true`）：必须逐个评审，不许放宽成
  `strictDepBuilds: false` 或 `dangerouslyAllowAllBuilds`。
- **`pnpm pack --json` 的 stdout 不纯**：生命周期脚本的输出会排在 JSON 前面（实测），解析必须按
  「取最后一个 JSON 对象」做，不能直接 `JSON.parse(stdout)`。
- **`pack-smoke` 的 Node 20.16 腿必须继续能跑**：pnpm 12 是原生可执行文件，`engines.node >= 18`。

## 方案比较

| 方案 | 结论 |
|------|------|
| **A. 全量切换**：pnpm 接管安装/工作区/打包/发布/CI，删 `package-lock.json` | **采用** |
| B. 混合：pnpm 只接管安装与锁文件，CI 与发布继续用 npm CLI | 排除：`npm ci` / `npm pack -w` 只认根 `workspaces` 字段与 `package-lock.json`，等于双锁文件 + 双工作区真相，必然漂移 |
| C. 保留 npm、只加 `node-linker=hoisted` 提速 | 排除：不是换包管理器，且 hoist 抹掉了「声明是否完整」这一信息 |

## 决定

| # | 决定 | 理由 |
|---|------|------|
| D1 | 根 `package.json` 写 `packageManager: "pnpm@<精确版本>"`，删 `workspaces` 字段；CI 用 `pnpm/setup` action 读取该字段 | `packageManager` 是精确版本语义，pnpm 会按它自举出那个确切版本，corepack / `pnpm/setup` 也按它装 —— 版本只有一处真相。`pnpm/setup` 是该 action 的官方后继，`pnpm/action-setup` 直到 v6.1.0 才支持 pnpm 12 |
| D2 | 仓内不钉 registry，也不建 `.npmrc` | registry 是机器级偏好，由使用者自己的配置决定；锁文件不记录默认 registry 的 URL，同一版本从镜像与 npmjs 解析结果一致 |
| D3 | `pnpm-workspace.yaml` 里显式 `linkWorkspacePackages: true` | 把「仓内按范围链接到 core」写成显式契约；该设置 pnpm 不读 `.npmrc` |
| D3b | 不引入 `hoisted` 类回退设置 | 实测崩溃只发生在受限环境里，普通终端默认布局链接全部通过 |
| D4 | 其余布局配置一律用 pnpm 默认值（isolated `node_modules`、不 hoist） | 宿主包都已在 `devDependencies` 里按精确版本声明，默认 peer 行为不会多装副本 |
| D5 | 根脚本改成 `pnpm -r --workspace-concurrency=1 run {test,typecheck,lint,format}`；单包用 `pnpm -F @yandy0725/<pkg> run <script>` | 串行保住原有顺序语义；`-F` 用包名而不是目录 |
| D6 | `npm pack -w X --json` → `pnpm -C X pack --pack-destination <dir> --json`；`npm view` → `pnpm view`；干净目录里 `npm install <tgz>` → `pnpm add <tgz>` | 一一对应，且都不再依赖根 `workspaces` 字段 |
| D7 | 两个消费 `pack --json` 的脚本共用一个「取 stdout 里最后一个 JSON 对象」的解析 helper | 实测 pnpm 把生命周期脚本的 stdout 排在 JSON 之前，直接 parse 会炸 |
| D8 | `publish.yml` 改 `pnpm install --frozen-lockfile` + `pnpm -F @yandy0725/<pkg> publish --provenance --access public --no-git-checks` | 保留 OIDC + 顺序闸门不变；`--access public` 显式化（scoped 包） |
| D9 | **删掉 `lockfile-sync` job** | 它原本的职能已被每个安装步骤的 `require-lockfile: true`（= `--frozen-lockfile`）接管：依赖范围、`overrides`、`packageManager` 版本三类漂移都会被它直接失败（三条均已实测）。再留一份就没有独立的证据来源了 |
| D10 | `paths-filter` 的 `artifact` 清单里 `package-lock.json` → `pnpm-lock.yaml`，并新增 `pnpm-workspace.yaml`；`manifest` 输出与它一起删除 | 工作区定义与解析设置同样能改变装到的东西；漏加是静默少跑。`manifest` 只服务已删的 `lockfile-sync` |
| D11 | 版本 bump 不再用 `npm version`：直接改包 `package.json` 的 `version`，实测锁文件是否需要跟着改 | pnpm 12 的 `pnpm version` 是 change-intent 发布流，与现有「手写版本号 + `gh release create`」不是一回事 |
| D12 | `dependabot.yml` 的 `package-ecosystem: npm` 不动 | dependabot 的 npm 生态本身就认 `pnpm-lock.yaml` |
| D13 | `allowBuilds` 里把 `@google/genai` 与 `protobufjs` 显式写成 `false` | 前者安装期唯一的钩子是 `preinstall: echo`，后者的 `postinstall` 只在依赖方声明 `versionScheme` 时打一条警告；都不产出运行期需要的东西。写 `false` 而不是放宽 `strictDepBuilds`，将来的新依赖仍会挡住 install |
| D14 | `minimumReleaseAgeExclude` 预置 `@yandy0725/*` | pnpm 默认 `minimumReleaseAge: 1440`（1 天），非严格模式下会把「太新」的版本自动写进入库的 `pnpm-workspace.yaml`；发完 core 立刻装一次就会多一行噪声。自己的 scope 按定义可信，第三方依赖仍受 1 天门槛保护 |

## 改动清单

新增：`pnpm-workspace.yaml`、`pnpm-lock.yaml`（生成）、`scripts/pack-json.mjs`。

删除：`package-lock.json`。

改根 `package.json`：去 `workspaces`、加 `packageManager`、脚本换 pnpm。

改脚本：`scripts/registry-smoke.mjs`、`scripts/assert-publish-order.mjs`、`scripts/assert-pack-manifest.mjs`、
`scripts/check-host-deps.mjs`、`scripts/check-memory-core-deps.mjs`、`scripts/assert-license-source.mjs`、
`scripts/sync-license.mjs`（只改注释/提示里的命令）。

改包 `package.json`：`memory-core` 的 `prepublishOnly`。

改 CI：`.github/workflows/test.yml`、`.github/workflows/publish.yml`。

改文档：`README.md`、`README.zh.md`、`docs/guides/{architecture,dependencies,release,testing}.md`、
`docs/reference/*.md`、三个包的 `README*`。

## 实测记录

- **isolated 布局可用**：设有 `linkWorkspacePackages: true` 时，`pi-memory/node_modules/@yandy0725/memory-core`
  是指向 `memory-core/` 的 junction，与声明范围无关（`^2.4.0` 满足 workspace 版本即链接）。
- **`early-link` stack overflow 是运行环境问题，不是 pnpm 的问题**：在受限沙箱里（pnpm 全局 store 不可写、
  退回到项目旁的 store）默认布局会崩在 `thread 'early-link-N' has overflowed its stack`；同样命令在普通终端
  下链接阶段全部通过。因此不采用 `nodeLinker: hoisted`。
- **`pnpm pack --json` 的形状**：`{ name, version, filename(绝对路径), integrity, size, files:[{path}] }`，
  `files` 只有 `path`；生命周期脚本的 stdout 排在 JSON 之前。
- **锁文件会记录 pnpm 自身**：`packageManager` 里的版本被写进 `importers['.'].packageManagerDependencies`，
  所以升降 pnpm 版本本身会产生锁文件 diff（属预期，随该次 bump 一起提交）。这一步会去 registry 取
  `@pnpm/exe.*` 各平台包，所以钉的版本必须在该 registry 上存在：`12.24.0` 在 npmjs 上有、在 npmmirror 上
  还没有（镜像滞后），所以钉的是本机已可解析的 `12.23.0`。
- **本机测试基线**：`git` 子进程在沙箱里被拦，`memory-core` 的 `paths`/`fs-lock`/`fs-retry` 等用例在**改前的
  npm 工作树里同样失败**，因此本机绿/红不作为判据，CI 才是。逐包对比（pnpm 工作树 vs npm 工作树）：
  `memory-core` 27 failed / 860、`pi-memory` 13 / 332 完全一致，`dsh-memory` 13 / 346（npm 是 14 / 346）。
- **`workspaces` 字段曾是开发期闸门的成员来源**：`check-host-deps` 与 `check-memory-core-deps` 都读根
  `package.json` 的 `workspaces`，删字段后两者都变成「0 个 workspace」**静默通过**（实测输出）。现在两边
  统一走 `scripts/workspace-packages.mjs`，从 `pnpm-workspace.yaml` 读成员，读不到就报错而不是返回空数组。
- **`smoke:workspace` 在本机 Windows 只能跑到第 3 条断言**：`registry-smoke-runtime.mjs` 用
  `XDG_DATA_HOME` 校默认数据根，而 Windows 的默认根是 `%LOCALAPPDATA%`（既有行为）。两个冒烟 job 只在
  ubuntu 跑，所以这不是回归；pack + `pnpm add` + 解析路径那三步在本机已手工跑通。
- **`--frozen-lockfile` 覆盖了原 `lockfile-sync` 的全部职能**（三条实测，都是“改掉配置/清单但不重生锁文件”）：
  依赖范围变 → `specifiers in the lockfile don't match specifiers in package.json`；加 `overrides` →
  `current "overrides" configuration doesn't match the value found in the lockfile`；换 `packageManager`
  版本 → `Cannot update packageManagerDependencies with "frozen-lockfile" because the lockfile is not up to date`。
- **registry 冒烟探针不能依赖 npm 的 hoist**：isolated 布局下 core 是适配层的传递依赖，装在安装根的探针
  import 不到（#38 的起因）。改为在适配层目录里放临时 shim，由 Node 按适配层自己的规则 resolve。

## 验证

本机（能跑的都跑）：`pnpm run typecheck`、`pnpm run lint`、三道 `check:*`、两个适配层在
`MEMORY_CORE_FROM_DIST=1` 下的测试、`pnpm run smoke:workspace`、两个包的 pack 清单断言 + 干净目录安装冒烟；
`pnpm install --lockfile-only` 后 `git diff --exit-code -- pnpm-lock.yaml` 为空。

PR 上：`test`（ubuntu + windows）、`test-dist`、`workspace-smoke`、`pack-smoke`（20.16 + 24）全绿。
`registry-smoke` 只在 main 跑。

## 留给建造者

- 沙箱里 pnpm 写全局 store 会被拒（`os error 5`），默认布局的 `early-link` 因此崩溃；这不是仓库配置问题，
  **不要**为了「本机跑得动」去改 `nodeLinker`。
- 若 isolated 布局暴露某个包「靠 hoist 才能 import」的隐式依赖，补 `devDependencies` 声明。
- `test-dist` 与 `pack-smoke` 里 `MEMORY_CORE_FROM_DIST=1` 的接线不得因为命令改写而失效：别名开关来自
  `vitest.config.ts`，与包管理器无关。
- `pnpm pack`/`pnpm publish` 会把 workspace 根的 `LICENSE` 自动加进 tarball；`sync-license.mjs` 的
  prepack 复制仍要保留（`check:license` 断言包目录里**没有**副本），但要实测 tarball 里只有一个 LICENSE。
