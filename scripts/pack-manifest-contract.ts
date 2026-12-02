/**
 * 发布物内容的契约：给定一份 `pnpm pack --json` 清单，判断这个 tarball 是否真的能被装起来。
 *
 * 三个包各有一条契约，全部集中在这里；直接执行本文件时，CLI 只解析参数、读期望版本、
 * 调用本函数、打印结果，不维护第二份规则：
 *
 * - `memory-core`：发布的是编译产物，必须有 `dist/index.js` 与 `dist/index.d.ts`；
 * - `pi-memory`：以 TS 源码发布（pi 的扩展加载器剥类型），`pi.extensions` 指向的 `index.ts` 必须在，
 *   且必须真带 `.ts`；
 * - `dsh-memory`：以编译产物发布，`main`/`exports` 指向 `dist/index.js`，另外必须带
 *   `dsh.bundle.patch` 指向的 `cordis.patch.yml`。
 *
 * 两个适配层还要多一条：core 必须真的随包内置。多一层校验，是因为「开发机 / CI 的 workspace 链接
 * 让扩展照样跑通」与「用户装到的 tarball 里没有 core」可以同时成立 —— 前者的绿灯会被误读成后者。
 *
 * 关于版本：pack 清单只有文件路径，没有文件内容，所以这里看不到 bundled core 自己的
 * `package.json`。可用的证据是打包器写进**发布清单**的那两条：`dependencies[core]`（打包器把
 * `workspace:*` 换成它复制进 tarball 的那份 core 的版本）与 `bundleDependencies`（到底内置了谁）。
 * 真正的文件级核对 —— 装完之后读 bundled `package.json` 的版本 —— 由 bundled 安装冒烟负责。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CORE } from "./memory-core-deps-policy.ts";
import { packedFilePaths, parsePackJson, type PackManifest } from "./pack-json.ts";

/** bundled core 在 tarball 里的位置：适配层发布物的 `node_modules/` 下只允许有它。 */
const BUNDLED_CORE_DIR = `node_modules/${CORE}/`;

/** 精确版本（含预发布后缀）；打包器把 `workspace:*` 换成的就是这种形状。 */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** bundled core 至少要带的东西：入口、类型、发布清单。core LICENSE 由根 LICENSE 覆盖整份发布物。 */
const BUNDLED_CORE_REQUIRED = [
	`${BUNDLED_CORE_DIR}package.json`,
	`${BUNDLED_CORE_DIR}dist/index.js`,
	`${BUNDLED_CORE_DIR}dist/index.d.ts`,
];

/** tests/ 与 docs/ 的内容与体积都不该进用户机器 —— 适配层自己的和内置 core 的都算。 */
const ADAPTER_FORBIDDEN = ["tests/", "docs/", `${BUNDLED_CORE_DIR}tests/`, `${BUNDLED_CORE_DIR}docs/`];

interface PackContract {
	required: string[];
	atLeastOne?: string[];
	forbiddenPrefixes: string[];
	requiresTypeScriptSources?: boolean;
	bundledCore: boolean;
}

const CONTRACTS: Record<string, PackContract | undefined> = {
	"memory-core": {
		required: ["dist/index.js", "dist/index.d.ts", "src/index.ts", "README.md", "LICENSE"],
		forbiddenPrefixes: ["tests/", "docs/"],
		bundledCore: false,
	},
	"pi-memory": {
		// LICENSE 在 prepack 时由 scripts/sync-license.ts 从仓库根生成，不是提交的文件，
		// 所以只有打一次 tarball 才能发现「脚本没跑 / 生成到别处」。
		required: ["index.ts", "README.md", "package.json", "LICENSE"],
		/** `pi.extensions` 指向 index.ts，src/ 里是它的实现；少一个都装不起来。 */
		atLeastOne: ["src/"],
		forbiddenPrefixes: ADAPTER_FORBIDDEN,
		/** 以 TS 源码发布就必须真带 .ts：编译产物不存在于这个包里。 */
		requiresTypeScriptSources: true,
		bundledCore: true,
	},
	"dsh-memory": {
		required: ["dist/index.js", "dist/index.d.ts", "cordis.patch.yml", "README.md", "package.json", "LICENSE"],
		atLeastOne: ["src/"],
		forbiddenPrefixes: ADAPTER_FORBIDDEN,
		bundledCore: true,
	},
};

/** 报错用的 tarball 标签：有 filename 就用它，没有就退回归属的包名。 */
const tarballLabel = (pack: PackManifest, pkg: string): string => pack?.filename ?? `${pkg} 的 pack 清单`;

/**
 * 校验一份 `pnpm pack --json` 清单是否符合该包的发布契约；不符合时抛出带具体路径/版本的 `Error`，
 * 通过则返回 `undefined`（不做 I/O，不执行命令）。
 *
 * @param pack `pnpm pack --json` 解析后的完整清单
 * @param pkg 这份 tarball 属于哪个包
 * @param expectedCoreVersion 仓内 `memory-core/package.json` 的版本；适配层必填
 */
export function assertPackManifest(pack: PackManifest, pkg: string, expectedCoreVersion?: string): void {
	const contract = CONTRACTS[pkg];
	if (!contract) {
		throw new Error(`unknown package: ${pkg}（已知：${Object.keys(CONTRACTS).join(", ")}）`);
	}

	const tarball = tarballLabel(pack, pkg);
	const files = packedFilePaths(pack, tarball);
	const has = (path: string): boolean => files.includes(path);

	for (const path of contract.required) {
		if (!has(path)) throw new Error(`${pkg}: tarball 里没有 ${path}（${tarball}）`);
	}
	for (const prefix of contract.atLeastOne ?? []) {
		if (!files.some((path) => path.startsWith(prefix))) {
			throw new Error(`${pkg}: tarball 里一个 ${prefix}* 都没有（${tarball}）`);
		}
	}
	if (contract.requiresTypeScriptSources && !files.some((path) => path.endsWith(".ts"))) {
		throw new Error(`${pkg}: tarball 里没有任何 .ts 源码，装上就是个加载不了的包（${tarball}）`);
	}

	for (const prefix of contract.forbiddenPrefixes) {
		if (files.some((path) => path.startsWith(prefix))) {
			throw new Error(`${pkg}: ${prefix} 被打进了 tarball（${tarball}）`);
		}
	}

	if (contract.bundledCore) assertBundledCore(pack, pkg, files, tarball, expectedCoreVersion);
}

/** 适配层专属：core 必须随包内置、版本与仓内一致、且不夹带别的 node_modules。 */
function assertBundledCore(
	pack: PackManifest,
	pkg: string,
	files: string[],
	tarball: string,
	expectedCoreVersion?: string,
): void {
	if (typeof expectedCoreVersion !== "string" || expectedCoreVersion === "") {
		throw new Error(`${pkg}: 校验 bundled core 需要 expectedCoreVersion（仓内 memory-core/package.json 的版本）`);
	}

	for (const path of BUNDLED_CORE_REQUIRED) {
		if (!files.includes(path)) {
			throw new Error(
				`${pkg}: tarball 里没有 ${path}，core 没有真的随包内置（${tarball}）。` +
					`检查 bundleDependencies 与 prepack 里对 @yandy0725/memory-core 的 build。`,
			);
		}
	}

	// `node_modules/` 下只允许有 bundled core：宿主包（@earendil-works/* / @deepseek-ai/* / typebox）
	// 必须由宿主提供，打进发布物会让扩展旁路宿主的模块映射。
	for (const path of files) {
		if (path.startsWith("node_modules/") && !path.startsWith(BUNDLED_CORE_DIR)) {
			throw new Error(`${pkg}: tarball 里的 ${path} 不该被内置（${tarball}）：node_modules/ 下只允许 ${BUNDLED_CORE_DIR}`);
		}
	}

	const manifest = pack?.manifest;
	if (!manifest || typeof manifest !== "object") {
		throw new Error(`${pkg}: pack 清单里没有发布用的 manifest，无法确认 core 的版本（${tarball}）`);
	}

	const declared = manifest.dependencies?.[CORE];
	if (declared === undefined) {
		throw new Error(
			`${pkg}: 发布清单的 dependencies 里没有 ${CORE}（${tarball}）。` +
				`它必须是 dependencies 里的工作区依赖，并由 bundleDependencies 内置。`,
		);
	}
	if (declared.includes("workspace:")) {
		throw new Error(
			`${pkg}: 发布清单里 ${CORE} 仍写着 "${declared}"（${tarball}）。` +
				`打包器应把 workspace 范围换成精确版本；原样发布出去，安装器拿到的是解析不了的协议。`,
		);
	}
	if (!EXACT_VERSION.test(declared)) {
		throw new Error(
			`${pkg}: 发布清单里 ${CORE} 是 "${declared}"，不是精确版本（${tarball}）。` +
				`范围会让安装器去 registry 拉一份与仓内代码无关的 core。`,
		);
	}
	if (declared !== expectedCoreVersion) {
		throw new Error(
			`${pkg}: 发布清单里 ${CORE} 是 "${declared}"，仓内 memory-core/package.json 是 ` +
				`"${expectedCoreVersion}"（${tarball}）。内置的 core 必须与仓内这次验证的版本一致。`,
		);
	}

	const bundled = manifest.bundleDependencies;
	if (!Array.isArray(bundled) || bundled.length !== 1 || bundled[0] !== CORE) {
		throw new Error(
			`${pkg}: 发布清单的 bundleDependencies 是 ${JSON.stringify(bundled)}（${tarball}），` +
				`必须精确等于 ${JSON.stringify([CORE])}：多出来的宿主包会被打进发布物，` +
				`少了 core 则 tarball 里没有它。`,
		);
	}
}

// 被其他脚本导入时只暴露纯契约；只有命令行直接执行本文件才读参数与文件。
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [file, pkg] = process.argv.slice(2);
	if (!file || !pkg) {
		throw new Error("usage: node scripts/pack-manifest-contract.ts <pnpm-pack-json> <memory-core|pi-memory|dsh-memory>");
	}

	const repoRoot = fileURLToPath(new URL("..", import.meta.url));
	const coreVersion = JSON.parse(readFileSync(join(repoRoot, "memory-core", "package.json"), "utf8")).version as string;

	// `pnpm pack --json` 的 stdout 会混入生命周期脚本的输出，交给 pack-json.ts 统一解析。
	const pack = parsePackJson(readFileSync(file, "utf8"));
	assertPackManifest(pack, pkg, coreVersion);

	const files = packedFilePaths(pack, file);
	const bundled = pkg === "memory-core" ? "" : `, bundled ${CORE}@${coreVersion}`;
	console.log(`${pack.filename}: ${files.length} files OK (${pkg}${bundled})`);
}
