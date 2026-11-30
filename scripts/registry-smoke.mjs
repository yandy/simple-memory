#!/usr/bin/env node
/**
 * 运行时解析闸门：适配层在**用户机器上**拿到的 `@yandy0725/memory-core` 来自 registry，
 * 而不是本仓的 workspace 符号链接（规范：docs/guides/dependencies.md
 * 「memory-core：开发走仓内源码，运行走 registry」）。
 *
 * 做法：把适配层打成 tarball，装进一个干净目录（依赖只从 registry 拉），然后断言
 * 解析到的 memory-core 落在该目录内、版本满足适配层声明的范围，并真跑一次 store 读写。
 * 仓内的 `pnpm test` 永远走 alias → 源码，这条路径只有真装一次才看得见。
 *
 * 用法：node scripts/registry-smoke.mjs [--workspace-core] [pi-memory|dsh-memory ...]
 *       （默认两个适配层都跑；需要先 `pnpm -F @yandy0725/memory-core -F @yandy0725/dsh-memory run build`）
 *
 * `--workspace-core` 是 PR 用的仓内路径：core 也取仓内 tarball，在干净目录里同时安装 core 与适配层，
 * 输出会明确写成 workspace，绝不冒充 registry 验证。默认路径仍只从 registry 拉 core。
 *
 * 未发布的适配层（`private: true`），或「核心无可用版本且适配层自己也没发布」的发布进行中状态，只打
 * notice 跳过 —— 那时这条路径客观上无法验证。但适配层已发布、而声明的范围在 registry 上不存在，仍然
 * 硬失败（那是真的装不起来）。发布 core 之后 rerun 本 job，它会真的跑一遍。
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packedFilePaths, parsePackJson } from "./pack-json.mjs";

const CORE = "@yandy0725/memory-core";
const REGISTRY = "https://registry.npmjs.org";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const workspaceCore = args.includes("--workspace-core");
const adapters = args.filter((arg) => arg !== "--workspace-core");
const targets = adapters.length > 0 ? adapters : ["pi-memory", "dsh-memory"];
const workspaceCoreVersion = workspaceCore
	? JSON.parse(readFileSync(join(repoRoot, "memory-core", "package.json"), "utf8")).version
	: null;

const run = (command, args, options = {}) =>
	execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });

/** `pnpm view <spec> version --json` 的返回值：单个版本是字符串，多个是数组。 */
function publishedVersions(spec) {
	try {
		const out = run("pnpm", ["view", spec, "version", "--json", `--registry=${REGISTRY}`]).trim();
		if (out === "") return [];
		const parsed = JSON.parse(out);
		return Array.isArray(parsed) ? parsed : [parsed];
	} catch {
		return [];
	}
}

/**
 * 把单个包打成 tarball 并返回它的 pack 清单。pnpm 的 `--json` 输出会混入生命周期脚本的 stdout，
 * 解析交给 scripts/pack-json.mjs；`filename` 是绝对路径，与 npm 只给文件名不同。
 */
function packWorkspacePackage(dir, packDir) {
	return parsePackJson(run("pnpm", ["-C", join(repoRoot, dir), "pack", "--pack-destination", packDir, "--json"]));
}

function tarballPath(manifest, packDir) {
	return isAbsolute(manifest.filename) ? manifest.filename : join(packDir, manifest.filename);
}

/** 适配层对核心包的运行时依赖范围；缺失或不指向 registry 都是硬错误（由静态闸门先一步拦住）。 */
function coreRange(manifest, label) {
	const range = manifest.dependencies?.[CORE];
	if (range === undefined) {
		throw new Error(`${label}: dependencies 里没有 "${CORE}"，没有可验证的运行时依赖`);
	}
	return range;
}

let skipped = 0;

/** `pnpm view <spec> version` 有结果 = 已发布。只用来区分「发布进行中」与「真的配错了」。 */
function isPublished(spec) {
	try {
		return run("pnpm", ["view", spec, "version", `--registry=${REGISTRY}`]).trim() !== "";
	} catch {
		return false;
	}
}

for (const target of targets) {
	const dir = join(repoRoot, target);
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	const label = manifest.name ?? target;
	const range = coreRange(manifest, label);
	const versions = workspaceCoreVersion === null ? publishedVersions(`${CORE}@${range}`) : [workspaceCoreVersion];

	if (!workspaceCore && versions.length === 0) {
		if (manifest.private === true) {
			skipped += 1;
			console.log(
				`::notice::${label}: registry 上还没有满足 "${CORE}@${range}" 的版本，跳过运行时冒烟` +
					`（本包 private: true，尚未发布；发布前这个条件会变成失败）`,
			);
			continue;
		}
		// 适配层自己也没发布 = 发布进行中：这条路径此刻**无法**验证（核心还没上 registry），
		// 报失败只会让人把「还没发」当成「代码错」。发布 core 之后 rerun 本 job，它会真的跑一遍。
		// 但适配层已发布、而声明的范围在 registry 上不存在，那是真错（例如改了范围忘了发 core）——
		// 下面仍然硬失败。
		const ownSpec = `${manifest.name}@${manifest.version}`;
		if (!isPublished(ownSpec)) {
			skipped += 1;
			console.log(
				`::notice::${label}: registry 上还没有满足 "${CORE}@${range}" 的版本，且 ${ownSpec} 也未发布` +
					" —— 发布进行中，无法验证运行时路径。先发 memory-core，再 rerun 本 job（docs/guides/release.md）",
			);
			continue;
		}
		throw new Error(
			`${label}: registry 上查不到满足 "${CORE}@${range}" 的版本，而 ${ownSpec} 已发布 —— 这份声明装不起来。` +
				"先按 docs/guides/release.md 发布 memory-core。",
		);
	}

	const work = await mkdtemp(join(tmpdir(), `registry-smoke-${target}-`));
	const packDir = join(work, "pack");
	const installDir = join(work, "install");
	mkdirSync(packDir, { recursive: true });
	mkdirSync(installDir, { recursive: true });

	const packed = packWorkspacePackage(target, packDir);
	const corePacked = workspaceCore ? packWorkspacePackage("memory-core", packDir) : null;
	const packedFiles = packedFilePaths(packed, `${target} tarball`);
	// 入口取宿主的加载点：pi 走 `pi.extensions[0]`，dsh 走 `main` / `exports["."]`。
	const entry = manifest.pi?.extensions?.[0] ?? manifest.main ?? manifest.exports?.["."]?.default;
	if (entry === undefined) throw new Error(`${label}: package.json 没有 pi.extensions / main / exports["."]，无法验证运行时入口`);
	if (!packedFiles.includes(entry.replace(/^\.\//, ""))) {
		throw new Error(
			`${label}: tarball 里没有入口 ${entry}（先跑 ` +
				`pnpm -F @yandy0725/memory-core -F @yandy0725/${target} run build，` +
				`构建产物不入库，dist/ 不会自己出现）`,
		);
	}

	writeFileSync(
		join(installDir, "package.json"),
		`${JSON.stringify({ name: "registry-smoke", private: true, type: "module" }, null, "\t")}\n`,
	);
	if (corePacked) {
		// workspace 模式必须把 core 钉在仓内 tarball 上：只把它作为另一个直接依赖装进来时，
		// pnpm 仍会按适配层的 caret 范围去 registry 解析（workspace 版本高于 registry 时立刻暴露），
		// 断言到的就是已发布版本，这条闸门会变成假绿。覆盖必须写在 pnpm-workspace.yaml：
		// 本仓用的 pnpm 12 收敛到那里的统一配置，`package.json` 的 `pnpm.overrides` 不再生效。
		writeFileSync(
			join(installDir, "pnpm-workspace.yaml"),
			`overrides:\n  '${CORE}': file:${tarballPath(corePacked, packDir)}\n`,
		);
	}
	// --legacy-peer-deps：宿主包由宿主提供，冒烟只需要 memory-core 这条运行时依赖（装上
	// @earendil-works/* 会拉进几百 MB，且与本次验证无关）。
	// 干净目录里只装适配层 tarball：core 由上面的 override 指向仓内 tarball；宿主的 peer 包不装，
	// 所以显式关掉 peer 自动安装与 peer 严格性；minimum-release-age 归零 —— 本脚本常在刚发完
	// core 之后跑，那时新版本会被默认的 1 天门槛拦住。
	const installPackages = [tarballPath(packed, packDir)];
	run(
		"pnpm",
		[
			"add",
			...installPackages,
			`--registry=${REGISTRY}`,
			"--ignore-scripts",
			"--config.auto-install-peers=false",
			"--config.strict-peer-dependencies=false",
			"--config.minimum-release-age=0",
		],
		{ cwd: installDir },
	);

	// Node 的 ESM 解析跟随**脚本自身位置**，所以断言脚本必须拷进干净目录再跑（同 scripts/pack-smoke.mjs）。
	const probe = join(installDir, "registry-smoke-runtime.mjs");
	copyFileSync(join(repoRoot, "scripts", "registry-smoke-runtime.mjs"), probe);
	const reported = run(
		"node",
		[probe, JSON.stringify(versions), label, entry, workspaceCore ? "workspace" : "registry"],
		// XDG_DATA_HOME 指向临时目录：core 的默认数据根在模块加载时求值，不设就会碰真实数据根。
		{ cwd: installDir, env: { ...process.env, XDG_DATA_HOME: join(work, "xdg") } },
	);
	for (const line of reported.trim().split("\n")) console.log(line);
}

if (workspaceCore) {
	console.log(
		`workspace 运行时冒烟通过：${targets.join(", ")} 都能从仓内 tarball 解析到 ${CORE}` +
			"（这是仓内发布形态验证，registry 路径未验证）",
	);
} else {
	console.log(
		skipped === 0
			? `registry 运行时冒烟通过：${targets.join(", ")} 都能从 registry 解析到 ${CORE}`
			: `registry 运行时冒烟结束：${targets.length - skipped} 个适配层通过，${skipped} 个因未发布跳过`,
	);
}
