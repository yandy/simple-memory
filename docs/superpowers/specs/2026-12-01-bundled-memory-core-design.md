# 适配层内置仓内 memory-core：设计

## 意图与原因

`memory-core` 继续作为独立公共 npm 包，服务 monorepo 以外的直接使用者和本仓的适配层；但两种消费者的
交付方式分开：

- 仓外直接使用者继续安装、升级独立的 `@yandy0725/memory-core`。
- 仓内适配层在开发、构建和发布时只使用当前工作区里的 core；pi/dsh 的发布物自带 core，不在安装或运行时
  回退到公共 npm 上的副本。

当前 pi/dsh 把 core 声明为 registry caret 范围，发布 pi 使用新 core API 前必须真的先发布 core，并等待
registry 可见后重跑闸门。目标是解除这条发布顺序耦合，而不是取消 core 的公共产品身份。

## 目标

- core 与适配层都能独立创建 Release、独立发布；任意一方都不要求另一方先上架。
- 适配层 tarball 携带本次仓内构建的 core，用户只安装适配层 tarball 即可运行。
- 保留三条互不冒充的验证路径：开发走 core 源码，仓内构建走 core dist，适配层安装后走 bundled core。
- 保留 pi 的 TS 源码入口、dsh 的现有 JS dist 入口以及两者的宿主 peer 依赖策略。
- 缺少 bundled core、bundled 版本不对、安装器试图从 registry 补 core 都必须硬失败。

## 非目标

- 不把 core 改成 private，不停止 core 的独立公开发布。
- 不引入 Changesets、`pnpm change` / `pnpm version -r` 或固定版本组；版本 bump 与独立 Release 形态保持不变。
- 不使用 `pnpm -r publish` 把独立发布改成整仓发布。
- 不改变 core 或适配层的公开 API、磁盘格式、prompt、宿主事件与工具语义。
- 不把 `@earendil-works/*`、`@deepseek-ai/*`、`typebox` 等宿主依赖打进适配层。

## 反目标

以下结果即使让安装暂时成功，也视为失败：

- 适配层安装时静默下载公共 npm 上的 core，导致仓内代码与实际交付代码不一致。
- tarball 没有 core，但因为开发机或 CI 的 workspace 链接、缓存、hoist 而假绿。
- 以已经公开发布的 core 版本号携带不同内容，造成同版本不同产物。
- 为了 bundled dependencies 把 workspace 改成 `nodeLinker: hoisted`，削弱依赖声明检查。

## 约束

- 保持 pnpm 默认 isolated 布局；不新增 `.npmrc`，不钉 registry，不改变用户的 registry 偏好。
- 适配层对 core 的源码引用仍只有包名 `@yandy0725/memory-core`；不把 core 源码复制进适配层，不改写为仓内
  相对路径。
- core 仍只在适配层的 `dependencies` 中声明，不重复写进 `devDependencies`。
- core 的公开 API 只从 `src/index.ts` 出；bundled 后仍经 core 自己的 `exports` 进入 `dist/index.js`。
- core 当前没有运行时第三方依赖；将来若增加，bundled tarball 的传递依赖、许可证与体积必须另行评审。
- `pnpm pack/publish --ignore-scripts` 会跳过构建与 LICENSE 生命周期，仍不是认可的发布路径。
- dsh 的本地安装单元是构建后打出的适配层 tarball，不是源码目录。目录安装不运行 pack 生命周期，既不能转换
  `workspace:*`，也不能生成 bundled core；修改代码后必须重新构建、pack 并安装新 tarball。

## 方案比较

| 方案 | 取舍 | 结论 |
|------|------|------|
| A. `workspace:*` + `bundleDependencies` | 保留适配层源码与 import 形态；tarball 多带一份 core；需要打包内容、离线安装和解析路径闸门 | **采用** |
| B. 构建时用 bundler 合并 core 与适配层 | 可产出单文件 JS，但 pi 的 TS 宿主入口、source map、类型和调试形态都要改变 | 排除：为发布解耦付出不相称的运行时形态变化 |
| C. 保持 core 为外部依赖，用递归发布和 registry 等待自动化 | 改动较少，但仓内适配层仍依赖公共 npm，不能满足已选方向 | 排除 |

pnpm 官方文档说明 `workspace:*` 在 pack/publish 时转换成目标 workspace 的当前版本，
`bundleDependencies` 可把依赖放进发布物。针对本仓钉住的 pnpm 12.23.0，已核对其对应提交
`2939f3827a5cfc0de8d1c4b678c7fae58a04cb9e`：

- `pnpm11/releasing/commands/src/publish/packApi.ts` 只拒绝 PnP linker，明确允许 isolated；
- `pnpm11/releasing/commands/test/publish/pack.ts` 包含 isolated linker 打包 workspace 符号链接及其传递依赖的
  上游测试。

这些事实证明机制存在，但不代替本仓真实 tarball、离线安装与运行时验收。

## 决定

### D1：适配层声明工作区依赖并显式内置

`pi-memory/package.json` 与 `dsh-memory/package.json` 使用：

```json
{
  "dependencies": {
    "@yandy0725/memory-core": "workspace:*"
  },
  "bundleDependencies": ["@yandy0725/memory-core"]
}
```

`workspace:*` 让仓内安装只能选 workspace；打包后发布清单中的范围变为当前仓内 core 的精确版本。
这里不使用 `workspace:^`：适配层与其内置 core 是同一次验证的组合，不需要表达独立升级范围。
`bundleDependencies` 必须是显式数组，不能依赖打包器猜测哪些依赖该内置。

`linkWorkspacePackages: true` 可以保留，用于其他普通 workspace 范围；core 这条路径不再依赖它才能成立。

### D2：解析路径改为源码 / 仓内 dist / bundled dist

| 时机 | 解析位置 | 保证方式 |
|------|----------|----------|
| `pnpm test` / `typecheck` | `../memory-core/src/index.ts` | 保留 vitest alias 与 tsconfig paths |
| 适配层构建、`test-dist` | 当前 workspace 的 `memory-core/dist` | 保留 `paths: {}`、包 exports 与 `MEMORY_CORE_FROM_DIST=1` |
| 用户安装适配层 | 适配层 tarball 内的 `node_modules/@yandy0725/memory-core/dist` | `bundleDependencies` + 干净目录离线安装 + 解析路径断言 |
| 仓外单独安装 core | registry 上的独立 core 包 | 保留 core 独立发布与既有 pack/registry 验收 |

适配层发布清单中仍可出现 core 的精确 `dependencies` 条目；关键契约是该依赖已经随 tarball 提供，安装器
不需要也不能回退到 registry。

### D3：打包入口自己保证 core dist 已构建

两个适配层的 pack/publish 生命周期都要先构建当前 workspace 的 core，再执行现有 LICENSE 同步；不能依赖
调用者记得先在另一个目录跑 build。推荐把 core build 加进两个适配层现有的 `prepack`，使手工
`pnpm pack`、冒烟脚本与 `pnpm publish` 共用同一条路径。

core 自身的 `prepublishOnly` 与 `prepack/postpack` 职责不变。适配层入口不因内置 core 新增代码 bundler。

### D4：静态闸门改为约束 bundled 契约

保留脚本名 `check:memory-core-deps`，修改其规则：

- 每个适配层都必须声明 `dependencies[core] === "workspace:*"`；
- `bundleDependencies` 必须且只需包含 core；宿主包不得借此进入 bundled 列表；
- `devDependencies` 仍不得重复声明 core；
- `pnpm-lock.yaml` 仍必须解析为 `link:../memory-core`，防止冻结安装使用 registry 副本；
- vitest alias、tsconfig paths、`MEMORY_CORE_FROM_DIST` 与 build 配置清空 paths 的检查继续保留。

错误文案不得再声称 `workspace:` 经 pnpm pack/publish 后无法被用户解析。新的失败原因是缺少内置声明或
工作区链接，而不是协议本身不可发布。

### D5：pack 清单必须证明 core 真在 tarball 内

扩展现有 pack 断言，使其覆盖 pi，并在 bundled 冒烟中同样覆盖 dsh。适配层 tarball 至少包含：

- 适配层自己的入口与实现；
- `node_modules/@yandy0725/memory-core/package.json`；
- `node_modules/@yandy0725/memory-core/dist/index.js` 与对应类型声明；
- core 的公开入口与 LICENSE 所要求的文本。

同时断言：

- 内置 core 的版本等于打包时 `memory-core/package.json` 的版本；
- 适配层发布清单中的 core 精确版本等于同一版本；
- 不把 core 的 `tests/`、`docs/` 或宿主包带进 tarball；
- 不是仅有 `bundleDependencies` 字段而实际漏文件。

### D6：两种冒烟合并为 bundled 安装冒烟

现有 `smoke:workspace` 与 `smoke:registry` 对适配层验证的是两种外部 core 来源；新契约下二者合并为一个
`smoke:bundle`，PR 与 main 都执行同一套验证：

1. 构建 core 与目标适配层，并只打目标适配层 tarball；不再额外打包、安装或 override core。
2. 在干净目录只添加适配层 tarball，关闭 peer 自动安装，并使用 pnpm 离线模式；若安装器还需要从 registry
   获取 core，这一步直接失败。
3. 从适配层目录内放置临时 shim，由适配层自己解析 core，避免安装根的 isolated 布局造成假红。
4. 对安装根和适配层包根使用 realpath 后比较：core 必须位于适配层包内的 bundled `node_modules`，不能只是
   干净目录里的另一个独立安装包。
5. 断言 bundled core 版本等于仓内 core 版本，执行现有真实 store 读写；dsh 继续 import 实际 JS 入口，pi
   继续验证 TS 宿主入口随包发布。

脚本与 CI job 的名称、输出都改为 bundled 语义，删除 registry 版本查询、“发布进行中跳过”与 core 上架后
rerun 的逻辑。core 独立包的 registry 验收不因此被删除或冒充。

### D7：发布顺序闸门删除，独立 Release 保留

删除 `scripts/assert-publish-order.mjs` 及 `publish.yml` 中对应步骤。`memory-core-v*` 与 `pi-memory-v*`
仍分别发布选中的包，但不再有先后要求，也不需要等待另一个包的 registry 可见性。

发布前验证统一为当前包的代码、类型、lint、测试及相应 pack/bundled 冒烟。core 发布后的 registry 版本、
shasum 与 latest 验收仍只针对 core。pi 发布后必须从公共 registry 安装实际发布版本，在 `mktemp` 创建的干净
目录中复用 bundled runtime 探针，断言 realpath 包含关系、实际 bundled 清单版本与真实 store 读写；在线安装不能
用逻辑路径或外部 core 冒充 bundled 产物。发布前冒烟与发布后验收基于同一个 commit，但不假定两次 pack 的 tarball
字节相同。

### D8：仓内 core 的版本号仍必须诚实

不提前发布 core 不代表可以复用同号不同内容：

- 只改适配层、core 内容不变：不需要 bump core。
- 适配层要携带尚未公开发布的 core 变更：先在仓内 bump `memory-core/package.json` 到新的未发布版本，再让
  适配层携带它；**bump 不等于必须立即 publish**。
- 同一 core 版本后来公开发布时，其内容必须与已经随适配层发布的该版本一致；若 core 又发生变化，再次 bump。
- 只改 workspace 包自己的版本号仍不要求锁文件产生版本 diff；`workspace:*` 声明变化则必须更新锁文件。

发布文档要把“先发布 core”替换为上述版本身份规则，而不是删除 core 的版本管理。

### D9：dsh 本地安装与重装都经过 tarball

dsh 的支持路径是从仓库根目录先构建 core 与 dsh 适配层，再 pack `dsh-memory`，最后把生成的 `.tgz` 交给
`dsh plugin --profile <profile> add`。不得文档化或依赖 `file:/abs/path/to/dsh-memory` 直接安装源码目录：这种
路径不会执行适配层的 `prepack`，会保留只在 workspace 内可解析的协议，也没有 nested core。

tarball 是安装时的快照。开发或修改代码后的重装必须重新构建并 pack，再把新 tarball 交给 dsh；仅重建源码目录里的
`dist/` 不会更新已安装的副本。真实验收使用隔离的 `DSH_HOME` 和真实 dsh CLI 安装 tarball，并加载实际 JS 入口；
不能读取或复用用户现有的 profile、凭据或配置。dsh 仍保持 private，不因此新增 Release 路径。

### D10：用户文档只描述新契约

更新 `docs/guides/architecture.md`、`docs/guides/dependencies.md`、`docs/guides/release.md` 及所有仍描述
“适配层运行时从 registry 获取 core”的 README/reference。文档只写当前行为，不写迁移叙事或版本演进。
历史设计文档保留原样。

## 验证与反假绿

实现时先让新检查在旧清单或缺文件的 tarball 上失败，再接入新实现。至少验证：

- 根 `typecheck`、`lint`、`test` 与三条静态检查；
- 两个适配层的 `MEMORY_CORE_FROM_DIST=1` 测试；
- pi/dsh tarball 的 bundled 文件、精确版本、LICENSE 与禁止文件清单；
- 只给适配层 tarball 的干净目录**离线**安装，无 core override、无额外 core 安装；
- bundled core 的真实解析位置、版本、store 读写与 dsh JS 入口；
- core 独立 tarball 的现有 pack-smoke 仍通过；
- PR 与 main 使用同一 bundled 冒烟，不再有因 core 尚未发布而跳过适配层验证的路径。

关键负例需要实际变异验证：删掉 `bundleDependencies`、从 tarball 删除 bundled core、改变 bundled core 版本，
对应闸门必须分别失败。

## 留给建造者

- 可以用新文件名表达 bundled 语义，但根脚本、CI job、文档与错误提示必须一起改，不留下旧的 registry-core
  假契约。
- realpath 比较必须兼容 pnpm 的虚拟存储与符号链接，不能直接拿逻辑路径和真实路径混比。
- 离线安装仍需保留当前 peer 处理参数；不能为了离线成功安装或内置宿主 peer。
- 保留串行根脚本、LF、LICENSE 单一来源与冻结安装约束。
- 若真实打包揭示上游行为与本设计不符，停止实施并回到设计，不得用 hoist、额外 registry 安装或 override
  悄悄补齐。
