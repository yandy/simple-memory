# 依赖管理

## 宿主提供的包必须写进 `peerDependencies`

宿主提供的包（`@earendil-works/*`、`@deepseek-ai/*`、`typebox`）不得写进 `dependencies`：pi 加载扩展时
会扫描并告警，装下来的副本还会旁路扩展加载器的模块映射，造成重复运行时模块。

宿主依赖检查由 `pnpm run check` 执行（CI 的 `test` job）：

- 源码 import 了宿主包，就必须在 `peerDependencies` 声明；
- `typebox` 系按宿主约定用 `*`；
- `@earendil-works/*` / `@deepseek-ai/*` 的范围由本仓自定，脚本只要求声明存在；
- `dsh-memory` 的九个 `@deepseek-ai/*` peer 全部 `optional: true`：某个 profile 缺其中一个时插件保持
  inactive（fiber pending），而不是让整个安装失败。

## 宿主包版本：peer 写下限，dev 钉精确

两个适配层的 devDependencies 都用**精确版本**（不带 `~`/`^`）钉住宿主包，peer 只写下限；dev 取的正是
peer 下限，CI 跑在冒烟也会跑的那一档上，不给「声明支持、实际没测」留缝。具体版本以各包 `package.json`
为准，本文不复制。

钉精确不是疏忽：宿主 API 会破坏性变更，而代码是照着某一档写的。两条硬约束：

- **代码真正依赖的 API 边界可能早于策略下限**：升级前按源码里的 import 与类型收窄逐项核对，别只看
  peer 范围。
- **升级必然连带改代码与测试**（`createAgentSession` 的选项、事件形状、按旧形状写的 fake 事件），所以
  升级是一次独立变更；dependabot 对宿主包整包忽略。

`dsh-memory` 另有一条更硬的规则：**运行时零宿主 import** —— out-of-tree 插件无法静态解析宿主包，所以
`@deepseek-ai/*` 只出现在 `src/host-types.ts` 且只以 `import type` 出现。执行点是
`grep -rn "@deepseek-ai" dsh-memory/dist --include="*.js"` 零命中（`.d.ts` 命中不算）。因此也不导出
schemastery `Config`（那需要运行时 import），行 config 由 `src/row-config.ts` 自己校验。

## `@yandy0725/memory-core`：源码 / 仓内 dist / bundled dist

core 是 private 的内部 workspace 包，不是仓外安装入口。适配层把当前工作区的那一份内置进 tarball；
三条解析路径互不冒充：

| 时机 | 解析到 | 由什么保证 |
|------|--------|----------------|
| 开发（`pnpm test` / `typecheck`） | `../memory-core/src/index.ts` | `vitest.config.ts` 的 `resolve.alias` + `tsconfig.json` 的 `paths` |
| 构建 / `test-dist` | 仓内 `memory-core/dist` | `tsconfig.build.json` 清空 `paths` + 包 `exports` + `MEMORY_CORE_FROM_DIST=1` |
| 用户安装适配层 | tarball 内 `node_modules/@yandy0725/memory-core/dist` | `dependencies` 的 `workspace:*` + `bundleDependencies` + 离线安装冒烟 |

推论：

- core **只写进 `dependencies`**，值精确为 `workspace:*`；不写 `devDependencies` —— workspace 已经会链接，
  重复声明只会制造第二份副本，让两条路径悄悄漂移。也不写 `^x.y.z`：registry 范围会让安装去拉一份与仓内
  代码无关的 core，而且不再随包内置。
- `bundleDependencies` 必须精确列出 core 一项：漏了 tarball 里就没有 core，混进宿主包会把
  `@earendil-works/*` / `@deepseek-ai/*` 这类必须由宿主提供的包一起打进发布物。
- 两个适配层现有的 `prepack` 先构建仓内 core 再同步 LICENSE：手工 `pnpm pack`、`smoke:bundle` 与
  `pnpm publish` 共用同一条路径，不依赖调用者记得先去别的目录 build（`--ignore-scripts` 会跳过它们，
  那不是认可的打包/发布路径）。
- 构建配置不得继承源码别名，否则会绕过仓内 dist 契约，让 `test-dist` 无法覆盖实际构建路径。
- `memory-core/package.json` 的 `version` 是 workspace 打包元数据：打包器把 `workspace:*` 转换成这个精确版本，
  pack 与 bundled 冒烟用它核对内置的确是当前工作区那一份；core 不独立发布。

单宿主策略键不进 core 的配置契约：像 `dream.nudgeAfterSessions` 只属于 pi 的配置；`sync.pushDebounceMs`
因为在两个宿主上都有消费者（写入后去抖发布）才能进 `MemoryConfig`，而退出兜底的推送不设键。

执行点：

- `pnpm run check`（`test` job）—— 其中的 memory-core 依赖检查静态核对上面的声明，以及开发期源码 /
  构建期仓内 dist 两条解析路径和锁文件的 `link:../memory-core`。
- `pnpm run smoke:bundle`（`bundle-smoke` job；可带 `pi-memory` / `dsh-memory` 目录名只跑一个）—— 只打
  适配层 tarball，离线装进干净目录，断言 core 解析在适配层包内、版本精确等于仓内版本、能真读写。

两者互不冒充；`test-dist` 另用 `MEMORY_CORE_FROM_DIST=1` 覆盖仓内 dist。

## 依赖自动更新

`.github/dependabot.yml` 周更、限 5 个 PR、dev 依赖 minor/patch 成组；刻意的 `ignore` 只有两类：
`@earendil-works/*` 与 `@deepseek-ai/*`（都钉精确版本，见上）。要动这些版本走独立变更，顺手删 `ignore`
条目不算。core 是内部 `workspace:*` 依赖，不需要 registry 更新 PR，也没有专用 ignore。
