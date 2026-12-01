# 发布新版本

发布通过 GitHub Actions 完成，触发条件是创建 GitHub Release（tag 格式 `memory-core-v*` 或
`pi-memory-v*`）。`publish.yml` 收到 `release: published` 后先用 `require-lockfile` 装依赖（即
`pnpm install --frozen-lockfile`），再执行
`pnpm -F @yandy0725/<包名> publish --provenance --access public --no-git-checks`。认证是 OIDC
trusted publishing：workflow 里**没有任何 token**（`id-token: write` + 仓库在 npmjs 上配置的 trusted
publisher），所以也不需要 `actions/setup-node` 的 `registry-url`。

`memory-core` 的发布物由它自己的 `prepublishOnly: pnpm run build` 构建。`pi-memory` 与 `dsh-memory` 在
publish 之前先跑一次 bundled 冒烟（`pnpm run smoke:bundle <包目录>`），把这一版 tarball 装进干净目录离线
验一遍：core 必须在包内、版本与仓内一致、能真读写。

## 两个包各自独立发布

`memory-core` 与 `pi-memory` 各自创建 Release、各自发布，互不等待。适配层 tarball 携带的就是本次工作区
构建的 core（`bundleDependencies`），用户只装适配层即可运行，安装器不需要也不应该去 registry 上补这份
依赖。因此：

- 发布某个包之前，只需要把**这个包自己**的代码、类型、lint、测试与对应冒烟跑绿；
- 不需要等另一个包在 registry 上可见，也没有「另一个包没上架就让 main 变红」的闸门；
- core 的公共身份不变：仓外直接使用者仍然单独安装、单独升级 `@yandy0725/memory-core`。

## 版本身份：core 有新内容就必须换版本号

core 的版本号标识的是「这份内容」，不是「已经发布」：

- 只改适配层、core 内容不变：不动 core 的版本号。
- 适配层要携带尚未公开发布的 core 变更：先在仓内 bump `memory-core/package.json` 到新的未发布版本，再让
  适配层携带它。**bump 不等于必须立刻 publish** —— 可以先发带新 core 的适配层，core 稍后独立发布。
- 同一个 core 版本后来公开发布时，内容必须与已经随适配层发布的那一份一致；core 内容之后再变，就再 bump。
- 不允许用已发布的版本号携带不同内容：同号不同产物会让仓外使用者、适配层内置的那一份与 registry 上的
  那一份悄悄分叉。
- 只改 workspace 包自己的 `version` 不产生 `pnpm-lock.yaml` 的 diff；改 `workspace:*` 之类的依赖声明则要
  把锁文件一起提交。

本文件不复制当前版本号：`memory-core/package.json` 是唯一真相源，下面写的 `<新版本号>` 一律替换成实际要发的
版本。

## 步骤

### 发 `memory-core`

```bash
# 1. 改 core 的版本号（直接编辑；`pnpm version` 是 change-intent 发布流，不是 npm version 语义）
$EDITOR memory-core/package.json
git add memory-core/package.json
git commit -m "memory-core v<新版本号>"
COMMIT=$(git rev-parse HEAD)

# 2. 全量校验；tarball 形状由 CI 的 pack-smoke 覆盖（assert-pack-manifest + 干净目录 pack-smoke）
pnpm install --frozen-lockfile && pnpm run typecheck && pnpm run lint && pnpm test
git push origin main

# 3. 创建 GitHub Release（gh 自动创建 tag；--target 必须是完整 SHA）
gh release create memory-core-v<新版本号> --target "$COMMIT" \
  --title "memory-core v<新版本号>" --notes ""
```

然后按「验收」一节确认该版本在 registry 上真的可查、latest 已翻过去、shasum 对得上。

### 发 `pi-memory`

```bash
# 1. 升 pi-memory 版本并提交
$EDITOR pi-memory/package.json
git add pi-memory/package.json
git commit -m "pi-memory v<新版本号>"
COMMIT=$(git rev-parse HEAD)

# 2. 全量校验 + bundled 运行时闸门
#    只打适配层 tarball，离线安装，断言解析到的 core 在包内且版本与仓内一致
pnpm install --frozen-lockfile && pnpm run typecheck && pnpm run lint && pnpm test
pnpm -F @yandy0725/memory-core -F @yandy0725/dsh-memory run build
pnpm run smoke:bundle pi-memory

# 3. 推送并创建 Release
git push origin main
gh release create pi-memory-v<新版本号> --target "$COMMIT" \
  --title "pi-memory v<新版本号>" --notes ""
```

`dsh-memory` 目前是 `private: true`，不发 Release；它的 bundled 契约由 CI 的 `bundle-smoke` 覆盖。

## 验收：不要只看 workflow 绿

npm 的 publish 成功不等于 registry 立刻可查（会先返回「being processed」）。`memory-core` 按这三步确认：

```bash
# 1. 把 <新版本号> 换成刚发的版本，轮询版本文档到 200
curl -s -o /tmp/v.json -w "%{http_code}\n" https://registry.npmjs.org/@yandy0725%2Fmemory-core/<新版本号>
# 2. 把 dist.shasum 与 publish job 日志里 pnpm 打印的 tarball 摘要逐字比对；
#    日志里没有摘要行就跳过这步，以第 1、3 步加一次干净目录安装为准
node -e 'console.log(require("/tmp/v.json").dist.shasum)'
# 3. 确认 dist-tags.latest 已翻到新版本
curl -s https://registry.npmjs.org/@yandy0725%2Fmemory-core | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)["dist-tags"]))'
```

`pi-memory` 发布后必须验收公共 registry 上刚发布的实际版本。发布前 bundled 冒烟与发布后验收基于同一个
commit，但发布会再次 pack，不声称两次 tarball 字节相同。在发布 commit 对应的仓库根目录执行：

```bash
# 探针与期望的 core 版本都取自发布 commit；安装目录必须是全新目录
test "$(git rev-parse HEAD)" = "$COMMIT"
REPO=$PWD
CORE_VERSION=$(node -p 'require("./memory-core/package.json").version')
PI_ACCEPT=$(mktemp -d)
cd "$PI_ACCEPT"
printf '{"name":"pi-accept","private":true,"type":"module"}\n' > package.json
pnpm add @yandy0725/pi-memory@<新版本号> \
  --config.auto-install-peers=false --config.strict-peer-dependencies=false

# runtime 的真实路径断言还依赖这两个模块；三者都必须复制到干净安装目录
cp "$REPO/scripts/bundle-smoke-runtime.mjs" \
  "$REPO/scripts/bundled-core-path.mjs" \
  "$REPO/scripts/memory-core-deps-policy.mjs" .
XDG_DATA_HOME="$PI_ACCEPT/xdg" node ./bundle-smoke-runtime.mjs \
  "$CORE_VERSION" @yandy0725/pi-memory ./index.ts
```

这里刻意在线安装 registry 产物；即使安装器补装了外部 core，runtime 也会通过 realpath 包含关系拒绝它。探针
直接读取实际解析到的 bundled `package.json` 核对版本，并执行真实 store 读写，不能用逻辑路径下的单次
`require()` 代替。core 自己的 registry 版本、shasum 与 latest 验收仍按上面的独立流程执行。

## 注意事项

- LICENSE 不需要手工准备：`prepack` 会从仓库根复制进包目录（`postpack` 删掉），见
  [architecture.md](./architecture.md) 的「LICENSE 只有根目录一份」。适配层的 `prepack` 还负责构建仓内
  core —— `pnpm publish --ignore-scripts` 会把这两件事一起跳过，发出去的包既没有许可证文本、内置 core 也
  可能没有 `dist/`。
- `pnpm version` 是 change-intent 发布流，**不要**用它 bump 单包版本号；直接改 `package.json` 的
  `version`，然后手动提交。
- 只改版本号时只 add `package.json`；改依赖声明时同时 add `pnpm-lock.yaml`。
- `pnpm run smoke:bundle` 的参数是包目录名（`pi-memory` / `dsh-memory`，省略表示两个都跑），不要写成
  `-- pi-memory`：pnpm 会把字面 `--` 一起转给脚本，而脚本只接受目录名。
- `gh release create` 会自动创建对应名称的 tag，无需手动 `git tag`。
- `--target` 指定 tag 指向的 commit，**必须给完整 SHA**（缩写会失败，报错信息还会误导成 tag 非法）。
- tag 格式必须带包名前缀（`memory-core-v1.0.0`），不能是 `v1.0.0`：`publish.yml` 靠 tag 前缀判断发哪个 workspace。
