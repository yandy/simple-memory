# bundled 检查按安装结果收敛：设计

## 意图

继续减少内部化后的检查脚本，但保留用户真正需要的保证：适配层 tarball 离线安装后，入口、类型、许可证、
bundled core 与宿主隔离都正确。当前 pack JSON/发布清单检查链与安装后运行时冒烟重复证明同一件事，且只被
`bundle-smoke.ts` 调用，可以合并成一层真实文件契约。

## 目标

- 删除 `scripts/pack-json.ts`、`scripts/pack-manifest-contract.ts` 与其 249 行专用测试。
- bundled 冒烟直接检查安装后的适配层文件，不再先解析 `pnpm pack --json` 的文件清单和发布 manifest。
- 保留现有 nested core realpath、精确版本、真实 store 读写与宿主入口验证。
- 保留 workspace/bundled 声明、锁文件链接、源码/dist 解析配置、宿主 peer 与 LICENSE 单一来源检查。
- 用少量针对真实文件系统的测试替代发布清单形状测试，并对真实 tarball 做正向与负例验证。

## 非目标与反目标

- 不采用更激进的方案 B：本轮不删除三条解析路径的静态检查和 `memory-core-deps-policy` 测试。
- 不删除 `bundled-core-path.ts` 及其 realpath、独立 core、兄弟目录前缀三个边界测试。
- 不削弱 `check`、Windows 测试、`test-dist` 或两档 Node bundled CI。
- 不只删测试而保留重复生产脚本，也不以正向冒烟代替新断言的 RED→GREEN 与负例验证。

## 方案比较

| 方案 | 取舍 | 结论 |
|------|------|------|
| A. 安装后文件契约 | 删除 pack JSON/manifest 机制；检查消费者实际得到的文件；需要迁移独特断言与测试 | **采用** |
| B. 同时删除静态解析路径检查 | 代码更少，但失去直接配置约束，必须另做大量变异实验 | 本轮排除 |
| 只合并文件、保留所有元数据断言 | 文件数略少，行数和维护职责基本不变 | 排除 |

## 决定

### D1：pack 只负责产出 tarball

`bundle-smoke.ts` 改用普通 `pnpm pack --pack-destination <空目录>`，不再请求或解析 `--json`。打包前目录为空，
打包后要求其中恰好一个 `.tgz`，以其绝对路径进入现有离线安装流程；零个或多个都直接失败。生命周期输出不再需要
JSON 解析器处理。

### D2：在运行时探针检查真实安装树

`bundle-smoke-runtime.ts` 增加可独立测试的 `assertInstalledAdapterFiles(packageDir, target)`，仅文件直接执行时
才运行完整探针。它检查：

- 两个适配层共有：`README.md`、根 `LICENSE`、`package.json` 与实际宿主入口；
- pi：`index.ts` 与 `src/` 下至少一个 `.ts`；
- dsh：`dist/index.js`、`dist/index.d.ts`、`cordis.patch.yml` 与 `src/`；
- bundled core：`package.json`、`dist/index.js`、`dist/index.d.ts`；
- 适配层及 nested core 不携带 `tests/` / `docs/`；
- 适配层自己的 `node_modules` 只含 `@yandy0725/memory-core`，不得夹带宿主包或其它依赖。

现有 core import、`assertBundledCorePath`、nested package 版本、store 读写和 dsh JS import 保持原样。不再检查
packer 生成的 dependencies 精确版本或 bundleDependencies 元数据：workspace 静态声明仍由 `check` 把关，消费者
结果由 nested 路径、真实清单版本和离线导入直接证明。

### D3：测试文件行为，不测 packer 元数据形状

新增小型 `bundle-smoke-runtime.test.ts`，用临时目录和真实文件构造安装树，先让新文件契约在缺实现时失败，再实现。
用表驱动缺文件/禁止目录/额外依赖用例覆盖 D2，而不是复制原发布清单的 22 个元数据测试。原三个 core 路径测试不变。

### D4：配置解析使用严格 JSON

`memory-core-deps.ts` 删除手写 JSONC 去注释/尾逗号解析器，统一 `JSON.parse(readFileSync(...))`。本仓实际参与检查的
pi tsconfig、dsh tsconfig 与 dsh build tsconfig 已实测为严格 JSON；这些仓内配置今后也保持严格 JSON。其它 workspace、
alias、paths 和锁文件断言不变。

### D5：同步当前文档与 CI 文案

架构、依赖/测试指南及 workflow 中“pack 清单契约”改为“安装后文件契约”。不再引用被删除的脚本；三条解析路径、
两档 matrix 和离线安装说明保持不变。

## 验证

- 新文件契约测试先 RED 后 GREEN，既有路径/策略测试继续通过。
- `check`、`typecheck`、`lint`、`test` 全绿。
- pi/dsh 分别真跑普通 pack → 离线安装 → 文件契约 → nested core 路径/版本 → store 读写。
- 至少实际制造缺失 LICENSE 与缺失 nested core 类型声明两个负例，确认 bundled 冒烟失败，再恢复并复绿。
- PR 的 Node 22.19.0(pi)、Node 24(pi+dsh)、Windows 与 test-dist CI 全绿。
- fresh reviewer 对照本设计审阅完整增量，重点寻找被旧元数据测试独占、但新文件契约遗漏的行为。

## 留给建造者

- 可将文件断言拆成小 helper，但不要重新引入通用 pack JSON 类型、解析器或第二套 CLI。
- 测试数量与最终净减行数以实现为准；当前约净减 350–450 行只是估算，不作为验收目标。
- 若真实 pnpm 安装树使“node_modules 只含 core”的写法失效，停止并用真实布局修正断言，不放宽成允许宿主包。
