# 发布新版本

发布通过 GitHub Actions 完成，触发条件是创建 GitHub Release（tag 格式 `memory-core-v*` 或
`pi-memory-v*`）。`publish.yml` 收到 `release: published` 后先用 `require-lockfile` 装依赖（即
`pnpm install --frozen-lockfile`），再执行
`pnpm -F @yandy0725/<包名> publish --provenance --access public --no-git-checks`。认证是 OIDC
trusted publishing：workflow 里**没有任何 token**（`id-token: write` + 仓库在 npmjs 上配置的 trusted
publisher），所以也不需要 `actions/setup-node` 的 `registry-url`。

## 顺序：`memory-core` 必须在 `pi-memory` 之前

`pi-memory` 与 `dsh-memory` 的 `dependencies` 必须指向**当前 `memory-core` 的版本范围**：
`memory-core/package.json` 的 `version` 是唯一真相源，**本文件不复制这个数字** —— 发新 core 时只 bump
版本与范围，不需要回来改文档。下面写的 `<新版本号>` 一律替换成实际要发的版本。

适配层 import 的每个 core 导出都必须存在于它声明的范围里：core 新增公开导出时，先发 core、再把适配层的
`dependencies` 抬到包含它的版本，否则 `registry-smoke` 会在 ESM 层报「没有这个导出」（见下文两种失败形态）。

- **core 不在 registry 上就发 `pi-memory`，得到的是一个装不上的包**：用户会拿到
  `No matching version found for @yandy0725/memory-core@<范围>`。
- 反过来安全：只发 core、不发 `pi-memory`，不影响任何现有用户。
- **只要 workspace 的 `memory-core` 版本没有满足适配层声明的范围，仓内安装就找不到它**：
  `No matching version found for @yandy0725/memory-core@<范围> inside the workspace`。本地/PR 阶段的
  闸门看的是 workspace 版本与范围，与 core 是否已发布无关；把 workspace 版本升到该范围后，安装走的
  是 workspace 链接。
- 锁文件不记 workspace 包自身的版本：只改 `memory-core/package.json` 的 `version` 不会产生
  `pnpm-lock.yaml` 的 diff；改适配层的依赖范围则会（`specifier` 要重新记），那时两个文件一起提交。
- **registry 安装是另一道门**：用户与 `registry-smoke` 只会从 registry 解析，所以还必须先把该版本
  真正发布；否则同一条 `notarget` 会在干净目录里重现。不能靠放宽范围或改锁绕过任何一道。

## 步骤

### 0. 先发 `memory-core` 的新版本

```bash
# 1. 改 core 的版本号（直接编辑；`pnpm version` 是 change-intent 发布流，不是 npm version 语义）
#    不动 pi-memory 的版本号；适配层的依赖范围留在下一步
$EDITOR memory-core/package.json
git add memory-core/package.json
git commit -m "memory-core v<新版本号>"
COMMIT=$(git rev-parse HEAD)

# 2. 此刻 workspace 版本已满足适配层声明的范围；安装验证的是本地 workspace 链接，
#    与 registry 上有没有这一版无关（只改版本号不会产生锁文件 diff）
pnpm install --frozen-lockfile && pnpm run typecheck && pnpm run lint && pnpm test
git push origin main

# 3. 创建 GitHub Release（gh 自动创建 tag；--target 必须是完整 SHA）
gh release create memory-core-v<新版本号> --target "$COMMIT" \
  --title "memory-core v<新版本号>" --notes ""
```

然后按下面「验收」一节确认该版本在 registry 上真的可查、latest 已翻过去、shasum 对得上。

### 1. 再发 `pi-memory`（必须等上一步验收通过）

```bash
# 1. 升 pi-memory 版本并提交（范围没变时只动一个文件）
$EDITOR pi-memory/package.json
git add pi-memory/package.json
git commit -m "pi-memory v<新版本号>"
COMMIT=$(git rev-parse HEAD)

# 2. 全量校验 + 运行时解析闸门（这一次会真的从 registry 装 core 的声明版本）
pnpm install --frozen-lockfile && pnpm run typecheck && pnpm run lint && pnpm test
pnpm -F @yandy0725/memory-core -F @yandy0725/dsh-memory run build
pnpm run smoke:registry pi-memory

# 3. 推送并创建 Release
git push origin main
gh release create pi-memory-v<新版本号> --target "$COMMIT" \
  --title "pi-memory v<新版本号>" --notes ""
```

`memory-core` 带 `prepublishOnly: pnpm run build`，所以发布前一定会重新构建 `dist/`；不要提交 `dist/`。

## `workspace-smoke`（PR）与 `registry-smoke`（main）

PR 的 `workspace-smoke` 把 core 与适配层各自的**仓内 tarball** 装进干净目录，并用 overrides 把 core 钉在仓内 tarball 上（否则适配层的 caret 范围会解析到 registry 上的版本），验证发布形态与实际解析；
它会在输出里明确写「registry 路径未验证」，因此 core 尚未发布时也能把代码、打包和仓内依赖问题先测出来，
不需要为了跑 CI 临时发版。

`registry-smoke` 把适配层的 tarball 装进干净目录、**从 registry** 拉 core 再 `import` 入口，只在 main 上跑。
所以当核心的新版本还没发布时，这条路径**客观上无法验证**，也不会用 workspace 的结果冒充。脚本按
「声明的范围在 registry 上存不存在」与「适配层自己是否已发布」分三种情形：

- **适配层已发布、而 `dependencies` 里的 core 范围在 registry 上不存在** → **硬失败**。两种形态：
  - 范围整个不存在：`No matching version found for @yandy0725/memory-core@<范围>`；
  - 适配层已经 import 了新版 core 才有的导出：`SyntaxError: The requested module
    '@yandy0725/memory-core' does not provide an export named '<导出名>'`。
  两种都是发布前的**闸门**，唯一的修法是发 core 并抬范围：不许降低依赖范围、跳过 job 或删掉 `import`。
- **发布进行中**（核心范围在 registry 上查不到，**且**适配层自己声明的版本也未发布）→ `::notice::` 跳过，
  不报错。不要把它当成代码错，也不要把跳过看成验证通过。
- **范围在 registry 上查得到** → 真装一遍，并断言解析到的 core 带声明的版本范围。

因此顺序固定为：先发 core → 在 registry 上确认新版本可查 → 再升 `pi-memory` 版本并发布。在 core 的新版本
上架之前，main 的 `registry-smoke` job 会一直是红的（硬失败），那是闸门在正常工作；PR 则先由
`workspace-smoke` 验证仓内 tarball，不以它为借口跳过发布后的 registry 验收。

发完 core 之后，***在同一条合并提交的 workflow 上重跑***，那一次它会真的装一遍：

```bash
gh run rerun <run-id> --failed
```

由「失败 / 跳过」变成「通过」之后，再按上面的步骤发 `pi-memory`。顺序不能反：先 `memory-core`，后
`pi-memory`（后者依赖前者的新版本）。

## 验收：不要只看 workflow 绿

npm 的 publish 成功不等于 registry 立刻可查（会先返回「being processed」）。按这三步确认：

```bash
# 1. 把 <新版本号> 换成刚发的版本，轮询版本文档到 200
curl -s -o /tmp/v.json -w "%{http_code}\n" https://registry.npmjs.org/@yandy0725%2Fmemory-core/<新版本号>
# 2. 把 dist.shasum 与 publish job 日志里 pnpm 打印的 tarball 摘要逐字比对；
#    日志里没有摘要行就跳过这步，以第 1、3 步加一次干净目录安装为准
node -e 'console.log(require("/tmp/v.json").dist.shasum)'
# 3. 确认 dist-tags.latest 已翻到新版本
curl -s https://registry.npmjs.org/@yandy0725%2Fmemory-core | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)["dist-tags"]))'
```

## 注意事项

- LICENSE 不需要手工准备：`prepack` 会从仓库根复制进包目录（`postpack` 删掉），见
  [architecture.md](./architecture.md) 的「LICENSE 只有根目录一份」。`pnpm publish --ignore-scripts`
  会跳过它 —— 那样发出去的包没有许可证文本。
- `pnpm version` 是 change-intent 发布流，**不要**用它 bump 单包版本号；直接改 `package.json` 的
  `version`，然后手动提交。
- 只改版本号时只 add `package.json`；改适配层的依赖范围时同时 add `pnpm-lock.yaml`。
- `gh release create` 会自动创建对应名称的 tag，无需手动 `git tag`。
- `--target` 指定 tag 指向的 commit，**必须给完整 SHA**（缩写会失败，报错信息还会误导成 tag 非法）。
- tag 格式必须带包名前缀（`memory-core-v1.0.0`），不能是 `v1.0.0`：`publish.yml` 靠 tag 前缀判断发哪个 workspace。
