#!/usr/bin/env node
/**
 * bundled 发布物的运行时闸门：只把目标适配层打成 tarball，在干净目录里离线安装，
 * 再从适配层自己的解析路径导入 core，核对 bundled 路径、精确版本、store 读写与宿主入口。
 * 不打 core tarball、不做依赖覆盖，也不安装宿主 peer；core 只能来自适配层发布物。
 *
 * 用法：node scripts/bundle-smoke.ts [pi-memory|dsh-memory ...]
 *       （默认两个适配层都跑；dsh-memory 需要先构建，prepack 会构建 memory-core）
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE } from "./memory-core-deps-policy.ts";
import { parsePackJson, type PackManifest } from "./pack-json.ts";
import { assertPackManifest } from "./pack-manifest-contract.ts";

const TARGETS = ["pi-memory", "dsh-memory"];
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targets = process.argv.slice(2);
const selected = targets.length > 0 ? targets : TARGETS;
for (const target of selected) {
	if (!TARGETS.includes(target)) {
		throw new Error(`unknown adapter: ${target}（用法：node scripts/bundle-smoke.ts [pi-memory|dsh-memory ...]）`);
	}
}

const coreVersion = JSON.parse(readFileSync(join(repoRoot, "memory-core", "package.json"), "utf8")).version as string;
interface RunOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}

const run = (command: string, args: string[], options: RunOptions = {}): string =>
	execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });

/** 只 pack 适配层；core 由其 prepack 构建，并由 bundleDependencies 放进同一份 tarball。 */
function packAdapter(target: string, packDir: string): PackManifest {
	const output = run("pnpm", ["-C", join(repoRoot, target), "pack", "--pack-destination", packDir, "--json"]);
	return parsePackJson(output);
}

function tarballPath(manifest: PackManifest, packDir: string): string {
	return isAbsolute(manifest.filename) ? manifest.filename : join(packDir, manifest.filename);
}

interface AdapterPackage {
	name?: string;
	pi?: { extensions?: string[] };
	main?: string;
	exports?: Record<string, { default?: string }>;
}

for (const target of selected) {
	const dir = join(repoRoot, target);
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as AdapterPackage;
	const label = manifest.name ?? target;
	// 入口取宿主的加载点：pi 走 pi.extensions[0]，dsh 走 main / exports["."].default。
	const entry = manifest.pi?.extensions?.[0] ?? manifest.main ?? manifest.exports?.["."]?.default;
	if (entry === undefined) {
		throw new Error(`${label}: package.json 没有 pi.extensions / main / exports["."]，无法验证运行时入口`);
	}

	const work = await mkdtemp(join(tmpdir(), `bundle-smoke-${target}-`));
	const packDir = join(work, "pack");
	const installDir = join(work, "install");
	mkdirSync(packDir, { recursive: true });
	mkdirSync(installDir, { recursive: true });

	const packed = packAdapter(target, packDir);
	assertPackManifest(packed, target, coreVersion);

	writeFileSync(
		join(installDir, "package.json"),
		`${JSON.stringify({ name: "bundle-smoke", private: true, type: "module" }, null, "\t")}\n`,
	);
	run(
		"pnpm",
		[
			"add",
			tarballPath(packed, packDir),
			"--offline",
			"--ignore-scripts",
			"--config.auto-install-peers=false",
			"--config.strict-peer-dependencies=false",
		],
		{ cwd: installDir },
	);

	// ESM 解析跟随脚本位置。运行探针及其纯路径助手都拷进干净目录，避免碰到仓内 workspace 链接。
	for (const script of ["bundle-smoke-runtime.ts", "bundled-core-path.ts", "memory-core-deps-policy.ts"]) {
		copyFileSync(join(repoRoot, "scripts", script), join(installDir, script));
	}
	const reported = run("node", [join(installDir, "bundle-smoke-runtime.ts"), coreVersion, label, entry, target], {
		cwd: installDir,
		// core 的默认数据根在模块加载时求值；每个适配层使用独立的临时 XDG 数据根。
		env: { ...process.env, XDG_DATA_HOME: join(work, "xdg") },
	});
	for (const line of reported.trim().split("\n")) console.log(line);
}

console.log(`bundled 离线运行时冒烟通过：${selected.join(", ")} 都解析到各自内置的 ${CORE}@${coreVersion}`);
