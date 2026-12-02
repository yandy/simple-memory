# memory-core 彻底内部化：设计

## 意图与原因

`memory-core` 不再是面向仓外使用者的公共 npm 产品，而只是 simple-memory monorepo 内 pi/dsh 适配层共享的
中立基础包。npm 上已有版本将被标记为 deprecated，未来不再独立发布。

仓内适配层已经通过 `workspace:* + bundleDependencies` 携带当前工作区构建的 core，安装与运行不访问
registry。此次变更要删除的是另一套“独立公共 core”的发布、验收和文档路径，而不是改动已经成立的 bundled
交付机制。

## 目标

- 在清单与 workflow 上禁止 `memory-core` 独立发布，只保留 `pi-memory` 的 npm Release。
- 删除 core 独立 tarball、独立安装、registry 可见性/shasum/latest 验收及其专用脚本和测试。
- 删除公共安装入口、npm 产品链接、独立版本身份规则及只为 core 独立发布服务的配置。
- 保留并验证开发走 core 源码、构建走仓内 core dist、用户安装走适配层 bundled core 三条路径。
- 合并重复的产物 CI，同时继续覆盖 pi 的 Node 下限和两个适配层的真实 bundled 运行时。
- 用户文档只描述当前的内部依赖与适配层交付形态。

## 非目标

- 不删除或重命名 `memory-core`，不把适配层 import 改成相对路径，不引入代码 bundler。
- 不改变 core 的中立性、入口 exports、运行时代码、磁盘格式、prompt、工具语义或宿主行为。
- 不删除 core 参考文档、仓内 README 或历史 spec；它们改为描述内部基础层。
- 不改变宿主 peer 依赖、LICENSE 单一来源、冻结安装、LF、测试隔离与分支/worktree 规则。
- 不让 `dsh-memory` 获得 npm Release；它仍是 private，并由本地/CI tarball 验证。

## 反目标

- 只留下 `private: true`，却仍保留 core Release、独立 pack/install 冒烟和公共安装说明。
- 为“精简”删除 `bundleDependencies`、workspace 链接检查、bundled 文件检查或离线安装冒烟。
- 让适配层安装重新访问 registry，或让 `test-dist` 解析到 registry 上的旧 core。
- 删除重复 CI 时丢掉 pi 在 Node 22.19.0 上的运行验证，或在 Node 22 上运行声明需要 Node 24 的 dsh。
- 未经单独明确授权就读取 npm 凭据或执行外部 registry deprecation。

## 方案比较

| 方案 | 取舍 | 结论 |
|------|------|------|
| A. 彻底内部化 | 删除独立公共 core 的全部仓内支持路径；保留 bundled 交付与必要验证；需要同步整理 CI 和文档 | **采用，符合本次目标** |
| B. 只加 private、停 Release | 改动较少，但独立 tarball 脚本、公共文档与 registry 验收继续维护不存在的产品形态 | 排除 |
| C. 改相对 import 或用 bundler 合并进适配层 | 可减少一层 package 解析，但会改变 pi 的 TS 加载、dsh dist、source map、类型与调试形态 | 排除，代价与目标不相称 |

## 决定

### D1：core 是不可独立发布的私有 workspace 包

`memory-core/package.json` 增加 `private: true`，删除 `publishConfig` 与 `prepublishOnly`。删除 core 自己的
`prepack` / `postpack`：它们只为独立 core tarball 生成 LICENSE；适配层仍各自执行 `prepack` / `postpack`，
负责构建 core 并为整份适配层 tarball 同步根 LICENSE。

保留包名、`version`、`main`、`types`、`exports`、`files` 和 `build`。包名与 exports 是三条解析路径的契约；
`version` 仍用于 pnpm 将 `workspace:*` 转成 bundled 清单的精确版本。它不再代表一个待发布或可独立升级的
公共产品，也不要求仅因 core 内容变化而做独立版本 bump。

### D2：保留适配层 bundled 契约，清理措辞而不是机制

两个适配层继续使用：

```json
{
  "dependencies": { "@yandy0725/memory-core": "workspace:*" },
  "bundleDependencies": ["@yandy0725/memory-core"]
}
```

`memory-core-deps-policy.ts` / `memory-core-deps.ts` 继续检查 workspace 范围、 bundled 列表、无 devDependency
重复、锁文件 `link:../memory-core`、源码 alias、tsconfig paths 与构建时清空 paths。错误文案不再讲“等待公共
core 发布”，而是防止解析到工作区外的无关副本。

`bundle-smoke.ts`、`bundle-smoke-runtime.ts`、`bundled-core-path.ts` 及其测试继续证明：只安装适配层 tarball，
core 真实位于该适配层包内、版本等于仓内清单、dist 可运行、store 可读写，并且宿主入口存在/可加载。

### D3：删除独立 core 产物验收，pack 契约只服务适配层

删除 `scripts/pack-smoke.ts`，它只验证独立 core tarball 的干净目录安装与读写。bundled 运行时已经覆盖同一套
core 真实读写，保留它只会继续维护已取消的交付形态。

`pack-manifest-contract.ts` 删除 memory-core 合同、CLI 的 memory-core 参数和相关分支；两个适配层都必须校验
bundled core，因此去掉恒为 true 的 `bundledCore` 开关，并让 `expectedCoreVersion` 成为必需参数。保留适配层
入口、README、LICENSE、nested core 文件、精确 workspace 版本、禁止 tests/docs/宿主包等断言。

`pack-manifest-contract.test.ts` 删除独立 core 正例/负例与 `expectedCoreVersion` 缺省用例，保留所有适配层与
bundled core 变异测试。

### D4：合并重复 CI，保留有区分度的覆盖

`.github/workflows/test.yml` 保留 `test`、`test-dist` 与 `bundle-smoke`，删除 `pack-smoke`：

- `test` 继续在 ubuntu/windows 跑静态检查、类型、lint 与逻辑测试；
- `test-dist` 继续让两个适配层经包 exports 测试仓内 core dist，并检查 dsh 零宿主运行时 import；
- `bundle-smoke` 改为两档 matrix：Node 22.19.0 只跑 `pi-memory`，Node 24 跑 `pi-memory dsh-memory`。

两个 bundle 档都执行适配层 pack 清单断言与干净目录离线安装，因此原 `pack-smoke` 对 pi 的 pack 契约没有
丢失；pi 还获得真实的 Node 下限 bundled 运行验证。不再打包或单独安装 core。

### D5：publish workflow 只认识 pi-memory

`.github/workflows/publish.yml` 删除 `memory-core-v*` 分支和通用包目录/包名推导。先拒绝非 `pi-memory-v*`
tag，再运行 `pnpm run smoke:bundle pi-memory`，最后固定发布 `@yandy0725/pi-memory`。OIDC、provenance、
`--no-git-checks` 与 frozen lockfile 安装保持不变。

`docs/guides/release.md` 只保留 pi 的版本 bump、全量验证、bundled 冒烟、提交 main 与创建 Release。删除 core
Release 步骤、core registry 验收、两个包独立发布关系，以及“core 新内容必须为未来公共发布 bump”的版本身份
章节。发布 pi 时携带的是当前工作区 core，不存在等待 core 上架的步骤。

### D6：删除公共 core 的安装与产品入口

根 README 的 core 一格改为“内部 workspace 包”，不再把它列为可安装的 npm 产品。`memory-core/README*.md`
保留内部职责、仓内 import/开发说明与最小用法，删除 `npm i @yandy0725/memory-core`，明确使用者通过适配层
获得 core。

pi/dsh README 与 pi 参考文档中的 core npmjs 链接改为本仓 GitHub/相对文档链接。架构、依赖、测试和发布指南
统一描述内部包与 bundled 形态；历史 spec 不改写。

### D7：删除只为独立 core 发布保留的仓库配置

删除 dependabot 对 `@yandy0725/memory-core` 的专用 ignore 及其独立发布注释；内部 `workspace:*` 不需要
registry 更新 PR。删除 `pnpm-workspace.yaml` 中为避免 core 发布后本地安装产生 `minimumReleaseAgeExclude`
噪声而加入的 `@yandy0725/*` 排除项。保留 `linkWorkspacePackages: true`，但注释只解释仓内链接与 bundled
精确版本。

### D8：npm deprecation 是经授权的外部收尾操作

仓内变更不能改变 npm 上已发布版本的状态。实现与验证完成后，另行征得用户明确授权，再使用 npm CLI 对
`@yandy0725/memory-core` 已有版本写 deprecation 说明：独立发布已经结束，包转为 simple-memory 适配层内部
依赖，既有 npm 版本仍可安装但不再更新。

不读取、打印或复制凭据文件；只允许 npm CLI 使用用户已有的登录态。若没有可用登录态或 registry 拒绝操作，
停止并报告，不尝试绕过。

## 验证与反假绿

实现按测试先行更新脚本合同：先让“只接受适配层”和精简后的 CI/清单断言在旧结构上失败，再删实现分支。

最终至少运行：

- `pnpm install --frozen-lockfile`；
- `pnpm run check`、`pnpm run typecheck`、`pnpm run lint`、`pnpm test`；
- 构建 core/dsh，两个适配层分别以 `MEMORY_CORE_FROM_DIST=1` 跑测试；
- Node 当前环境下 `pnpm run smoke:bundle pi-memory` 与 `pnpm run smoke:bundle dsh-memory`；
- 实际 pack 清单证明适配层仍带 nested core，core dist/types/package.json 与适配层 LICENSE 均存在；
- 静态搜索确认当前文档与可执行配置不再有 core 独立 Release、公共安装、registry 验收或 core pack-smoke 路径；
- 核对 CI matrix 的 Node 22.19 档只选择 pi，Node 24 档选择两个适配层。

保留的 bundled 负例仍需真实失败：缺 `bundleDependencies`、缺 nested core dist、版本不一致、workspace 协议未
转换、宿主包混入 tarball。不能以“core 已 private”为理由删除这些变异测试。

## 留给建造者

- 具体编辑顺序、测试拆分和提交拆分可自行决定，但保持主工作树不动，所有改动在隔离分支中完成。
- 可以在不改变覆盖的前提下精简脚本注释与测试夹具；不得借此删除三条解析路径或宿主 peer 检查。
- 本地没有 Node 22.19.0 多版本运行条件时，明确把该 matrix 档留给 CI，不伪称本地已验证。
- npm deprecation 的具体说明文案与执行授权在外部操作前单独确认，不在仓内实现阶段擅自执行。
