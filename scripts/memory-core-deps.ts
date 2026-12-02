#!/usr/bin/env node
/**
 * 校验适配层（`pi-memory` / `dsh-memory`）对 `@yandy0725/memory-core` 的三条解析路径
 * 没有互相串线（规范：docs/guides/dependencies.md、
 * docs/superpowers/specs/2026-12-01-bundled-memory-core-design.md）：
 *
 * 1. **静态声明**：`dependencies` 里精确写 `"workspace:*"`，`bundleDependencies` 精确等于
 *    `["@yandy0725/memory-core"]`，且 `devDependencies` 不重复声明 —— 规则与文案都在
 *    `memory-core-deps-policy.ts`（有单元测试），这里只负责读真实清单喂进去。
 * 2. **开发时**（源码）：`vitest.config.ts` 的 alias 与 `tsconfig.json` 的 `paths` 都指向
 *    `../memory-core/src/index.ts`，所以 `pnpm test` / `pnpm run typecheck` 不需要先 build。
 * 3. **构建时**（仓内 dist）：`tsconfig.build.json` 不得再带这条 `paths` —— 产物必须经包
 *    `exports` 解析到 `memory-core/dist`，否则 `dist/` 可能是对着另一份源码编出来的。
 * 4. **锁文件链接**：`pnpm-lock.yaml` 里适配层的 core 必须解析到 `link:../memory-core`，
 *    冻结安装不能装到 registry 上的另一份副本 —— 否则 `test-dist` 会安静地测那份副本。
 *
 * 用户安装时走的是第三条路：适配层 tarball 里内置的 core（bundled dist），由 pack 清单与
 * bundled 安装冒烟单独覆盖，不在本脚本里冒充。
 *
 * 每条各自挡一种会静默通过的改法，所以都写成硬失败；错误文案里带上怎么改。
 *
 * 用法：pnpm run check
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE, coreDependencyProblems, type CoreDependencyPackage } from "./memory-core-deps-policy.ts";
import { workspaceDirs } from "./workspace-packages.ts";

/** 开发期指向仓内源码的落点（相对 workspace 目录）。 */
const SOURCE_ENTRY = "../memory-core/src/index.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 去掉 JSONC 的行注释与尾逗号，让手写注释的 tsconfig 也能被解析。 */
function parseJsonc(text: string): unknown {
	let out = "";
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i += 1) {
		const char = text[i];
		if (inString) {
			out += char;
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			out += char;
			continue;
		}
		if (char === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i += 1;
			out += "\n";
			continue;
		}
		out += char;
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function readJsonc(path: string): unknown {
	try {
		return parseJsonc(readFileSync(path, "utf8"));
	} catch (error: unknown) {
		throw new Error(`无法解析 ${path}：${error instanceof Error ? error.message : String(error)}`);
	}
}

interface AdapterPackage extends CoreDependencyPackage {
	name?: string;
}

interface TypeScriptConfig {
	compilerOptions?: {
		paths?: Record<string, string[]>;
	};
}

/** 锁文件里某个 importer 段落（到下一个同级 key 或文件结束）。 */
function lockImporter(text: string, name: string): string | null {
	const header = `\n  ${name}:\n`;
	const start = text.indexOf(header);
	if (start === -1) return null;
	const rest = text.slice(start + header.length);
	const end = rest.search(/\n  \S+:/);
	return end === -1 ? rest : rest.slice(0, end);
}

export function checkMemoryCoreDeps(): void {
	const workspaces = workspaceDirs().filter((name) => name !== "memory-core");
	const problems: string[] = [];
	let checked = 0;

	/** `pnpm-lock.yaml` 可选：仓库必须用它，所以缺文件同样算失败。 */
	let lockText: string | null = null;
	try {
		lockText = readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8");
	} catch {
		problems.push("没有 pnpm-lock.yaml：无法校验适配层是否链接到仓内 memory-core。");
	}

	for (const workspace of workspaces) {
		const dir = join(repoRoot, workspace);
		if (!existsSync(dir)) continue;
		const pkg = readJsonc(join(dir, "package.json")) as AdapterPackage;
		const label = pkg.name ?? workspace;
		checked += 1;

		// 1. 静态声明：workspace 依赖 + 内置清单。
		problems.push(...coreDependencyProblems(pkg, label));

		// 4. 冻结安装必须把 core 解析成 workspace 链接，而不是 registry 上碰巧同版本的副本。
		if (lockText !== null) {
			const block = lockImporter(lockText, workspace);
			const linked =
				block !== null && new RegExp(`'?${CORE.replace("/", "\\/")}'?:[\\s\\S]*?version: link:../memory-core`).test(block);
			if (!linked) {
				problems.push(
					`${label}: pnpm-lock.yaml 里 "${CORE}" 没有解析到 "link:../memory-core"。` +
						`冻结安装会继续装 registry 上那个版本，test-dist 就会测已发布的 core（而不是本次构建的 dist）。` +
						`跑一次 pnpm install --lockfile-only 让它重新链接。`,
				);
			}
		}

		// 2. 开发期：仓内源码。
		const vitestConfig = join(dir, "vitest.config.ts");
		if (!existsSync(vitestConfig)) {
			problems.push(`${label}: 没有 vitest.config.ts，无法把 "${CORE}" 指向仓内源码`);
		} else {
			const text = readFileSync(vitestConfig, "utf8");
			if (!text.includes(SOURCE_ENTRY)) {
				problems.push(
					`${label}: vitest.config.ts 的 resolve.alias 没有把 "${CORE}" 指到 "${SOURCE_ENTRY}"，` +
						`测试会打到 registry 上的版本，而不是仓内源码。`,
				);
			}
			if (!text.includes("MEMORY_CORE_FROM_DIST")) {
				problems.push(
					`${label}: vitest.config.ts 缺少 MEMORY_CORE_FROM_DIST 开关。` +
						`CI 的 test-dist job 靠它关掉 alias，让同一套测试打到包 exports → memory-core/dist。`,
				);
			}
		}

		const tsconfig = join(dir, "tsconfig.json");
		if (!existsSync(tsconfig)) {
			problems.push(`${label}: 没有 tsconfig.json，无法把 "${CORE}" 指到仓内源码`);
		} else if ((readJsonc(tsconfig) as TypeScriptConfig)?.compilerOptions?.paths?.[CORE]?.[0] !== SOURCE_ENTRY) {
			problems.push(
				`${label}: tsconfig.json 的 compilerOptions.paths["${CORE}"] 不是 ["${SOURCE_ENTRY}"]，` +
					`typecheck 会去读 node_modules 里的 memory-core/dist（可能没 build、也可能是旧版本）。`,
			);
		}

		// 3. 构建期：包 exports（对齐随适配层内置的 dist），不跟源码。
		const buildConfig = join(dir, "tsconfig.build.json");
		if (
			existsSync(buildConfig) &&
			(readJsonc(buildConfig) as TypeScriptConfig)?.compilerOptions?.paths?.[CORE] !== undefined
		) {
			problems.push(
				`${label}: tsconfig.build.json 继承来的 paths 把 "${CORE}" 指向了 "${SOURCE_ENTRY}"。` +
					`构建必须经包 exports 解析仓内 dist（写成 "paths": {}），否则产物会绕过 test-dist 验证的解析路径。`,
			);
		}
	}

	if (problems.length > 0) {
		console.error("memory-core 依赖声明检查失败（规范：docs/guides/dependencies.md）：");
		for (const problem of problems) console.error(`  - ${problem}`);
		console.error(`\n共 ${problems.length} 项问题。`);
		process.exit(1);
	}

	console.log(
		`memory-core 依赖声明检查通过：${checked} 个适配层 workspace 都是「开发走仓内源码、构建走仓内 dist、用户安装走随包内置的 bundled dist」。`,
	);
}
