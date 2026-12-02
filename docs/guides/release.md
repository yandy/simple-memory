# 发布新版本

只有 `pi-memory` 通过 GitHub Actions 发布到 npm，触发条件是创建 tag 格式为 `pi-memory-v*` 的 GitHub Release。
`publish.yml` 先校验 tag，再用 `require-lockfile` 安装依赖（即 `pnpm install --frozen-lockfile`），运行
`pnpm run smoke:bundle pi-memory`，最后执行：

```bash
pnpm -F @yandy0725/pi-memory publish --provenance --access public --no-git-checks
```

认证使用 OIDC trusted publishing：workflow 里没有 token，`id-token: write` 与 npmjs 上配置的 trusted
publisher 完成认证，因此也不需要 `actions/setup-node` 的 `registry-url`。

`memory-core` 是 private 的内部 workspace 包，没有独立 Release 或 registry 验收步骤。`pi-memory` 的
`prepack` 构建当前工作区的 core，并把它内置进 tarball；发布 pi 就携带当时的仓内 core，不需要等待任何 core
上架。`dsh-memory` 也是 private，不创建 npm Release，其 bundled 契约由 CI 覆盖。

本文件不复制当前版本号：`pi-memory/package.json` 是唯一真相源，下面的 `<新版本号>` 一律替换成实际要发的版本。

## 步骤

```bash
# 1. 直接编辑版本号并提交；pnpm version 是 change-intent 发布流，不是 npm version 语义
$EDITOR pi-memory/package.json
git add pi-memory/package.json
git commit -m "pi-memory v<新版本号>"
COMMIT=$(git rev-parse HEAD)

# 2. 全量校验
pnpm install --frozen-lockfile && pnpm run check && pnpm run typecheck && pnpm run lint && pnpm test
pnpm -F @yandy0725/memory-core -F @yandy0725/dsh-memory run build
pnpm run smoke:bundle pi-memory

# 3. 推送并创建 Release；--target 必须是完整 SHA
git push origin main
gh release create pi-memory-v<新版本号> --target "$COMMIT" \
  --title "pi-memory v<新版本号>" --notes ""
```

bundled 冒烟只打 pi 适配层 tarball，在干净目录离线安装，断言 core 从适配层包内解析、版本与仓内清单一致，
并执行真实 store 读写。发布 workflow 会再跑同一条闸门。

## 注意事项

- LICENSE 不需要手工准备：pi 的 `prepack` 会从仓库根复制进包目录，`postpack` 删除；它还负责构建仓内 core。
  `pnpm publish --ignore-scripts` 会跳过这些步骤，不是认可的发布路径。
- 只改版本号时只 add `pi-memory/package.json`；改依赖声明时同时 add `pnpm-lock.yaml`。
- `pnpm run smoke:bundle` 的参数是包目录名（`pi-memory` / `dsh-memory`，省略表示两个都跑），不要写成
  `-- pi-memory`：pnpm 会把字面 `--` 一起转给脚本，而脚本只接受目录名。
- `gh release create` 会自动创建对应名称的 tag，无需手动 `git tag`。
- `--target` 指定 tag 指向的 commit，必须给完整 SHA；缩写会失败，报错信息还可能误导成 tag 非法。
- tag 必须带 `pi-memory-` 前缀，不能是 `v1.0.0`；publish workflow 会拒绝其它前缀。
