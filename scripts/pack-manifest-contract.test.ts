// pack 契约的单元测试：只覆盖 `assertPackManifest()` 对 pack 清单（`pnpm pack --json` 的形状）的判断。
// 真实 tarball 由 CI 与本地 `node scripts/pack-manifest-contract.ts <pack-json> <pkg>` 覆盖，这里只喂
// 最小夹具，让每种失败原因都能单独出现一次。
//
// 包名与版本刻意写成字面量：契约模块把 core 名字或前缀写错时，这些用例必须红，而不是跟着一起漂。
import assert from "node:assert/strict";
import test from "node:test";
import { assertPackManifest } from "./pack-manifest-contract.ts";
import type { PackManifest } from "./pack-json.ts";

const CORE = "@yandy0725/memory-core";
const CORE_VERSION = "2.5.0";
const CORE_DIR = `node_modules/${CORE}/`;

/** bundled core 在 tarball 里必须齐的最小文件集（不含 LICENSE：根 LICENSE 覆盖整份发布物）。 */
const BUNDLED_CORE_FILES = [
	`${CORE_DIR}package.json`,
	`${CORE_DIR}dist/index.js`,
	`${CORE_DIR}dist/index.d.ts`,
	`${CORE_DIR}src/index.ts`,
];

/** pi 以 TS 源码发布，入口由 `pi.extensions` 指向 index.ts。 */
const PI_FILES = [
	"index.ts",
	"README.md",
	"README.zh.md",
	"package.json",
	"LICENSE",
	"src/index.ts",
	...BUNDLED_CORE_FILES,
];

/** dsh 以编译产物发布，入口是 dist/index.js，另外必须带 cordis patch 配置。 */
const DSH_FILES = [
	"dist/index.js",
	"dist/index.d.ts",
	"cordis.patch.yml",
	"README.md",
	"README.zh.md",
	"package.json",
	"LICENSE",
	"src/index.ts",
	...BUNDLED_CORE_FILES,
];

const CORE_FILES = ["dist/index.js", "dist/index.d.ts", "src/index.ts", "README.md", "LICENSE"];

interface TestPublishManifest {
	[key: string]: unknown;
	dependencies?: Record<string, string>;
	bundleDependencies?: string[];
}

/** 最小 pack 清单：只保留契约真正读的 `files` / `manifest` / `filename`。 */
function packOf(files: string[], manifest: TestPublishManifest = {}): PackManifest {
	return {
		name: "demo",
		version: "1.0.0",
		filename: "/tmp/demo-1.0.0.tgz",
		integrity: "sha512-demo",
		size: 1,
		files: files.map((path) => ({ path })),
		manifest,
	};
}

/** pnpm 打完包后写进发布清单的形状：`workspace:*` 已换成精确版本，bundled 数组保留。 */
function bundledManifest(): TestPublishManifest {
	return { dependencies: { [CORE]: CORE_VERSION }, bundleDependencies: [CORE] };
}

const without = (files: string[], ...removed: string[]): string[] => files.filter((path) => !removed.includes(path));
const plus = (files: string[], ...extra: string[]): string[] => [...files, ...extra];

test("合法的 pi tarball 通过", () => {
	assertPackManifest(packOf(PI_FILES, bundledManifest()), "pi-memory", CORE_VERSION);
});

test("合法的 dsh tarball 通过", () => {
	assertPackManifest(packOf(DSH_FILES, bundledManifest()), "dsh-memory", CORE_VERSION);
});

test("合法的 core tarball 通过", () => {
	assertPackManifest(packOf(CORE_FILES), "memory-core");
});

test("core 把 docs/ 打进 tarball 失败", () => {
	assert.throws(() => assertPackManifest(packOf(plus(CORE_FILES, "docs/index.md")), "memory-core"), /docs\//);
});

test("core 缺 dist/index.d.ts 失败", () => {
	assert.throws(
		() => assertPackManifest(packOf(without(CORE_FILES, "dist/index.d.ts")), "memory-core"),
		/dist\/index\.d\.ts/,
	);
});

test("pi 缺 TS 入口 index.ts 失败", () => {
	assert.throws(
		() => assertPackManifest(packOf(without(PI_FILES, "index.ts"), bundledManifest()), "pi-memory", CORE_VERSION),
		/index\.ts/,
	);
});

test("dsh 缺 JS 入口 dist/index.js 失败", () => {
	assert.throws(
		() => assertPackManifest(packOf(without(DSH_FILES, "dist/index.js"), bundledManifest()), "dsh-memory", CORE_VERSION),
		/dist\/index\.js/,
	);
});

test("dsh 缺 cordis.patch.yml 失败", () => {
	assert.throws(
		() =>
			assertPackManifest(packOf(without(DSH_FILES, "cordis.patch.yml"), bundledManifest()), "dsh-memory", CORE_VERSION),
		/cordis\.patch\.yml/,
	);
});

test("缺 README 失败", () => {
	assert.throws(
		() => assertPackManifest(packOf(without(PI_FILES, "README.md"), bundledManifest()), "pi-memory", CORE_VERSION),
		/README\.md/,
	);
});

test("缺根 LICENSE 失败", () => {
	assert.throws(
		() => assertPackManifest(packOf(without(DSH_FILES, "LICENSE"), bundledManifest()), "dsh-memory", CORE_VERSION),
		/LICENSE/,
	);
});

test("适配层一个 src/*.ts 都没有时失败", () => {
	const files = PI_FILES.filter((path) => !path.startsWith("src/"));
	assert.throws(() => assertPackManifest(packOf(files, bundledManifest()), "pi-memory", CORE_VERSION), /src\//);
});

test("缺 bundled core 的 dist/index.js 失败", () => {
	assert.throws(
		() =>
			assertPackManifest(
				packOf(without(PI_FILES, `${CORE_DIR}dist/index.js`), bundledManifest()),
				"pi-memory",
				CORE_VERSION,
			),
		/node_modules\/@yandy0725\/memory-core\/dist\/index\.js/,
	);
});

test("缺 bundled core 的 dist/index.d.ts 失败", () => {
	assert.throws(
		() =>
			assertPackManifest(
				packOf(without(DSH_FILES, `${CORE_DIR}dist/index.d.ts`), bundledManifest()),
				"dsh-memory",
				CORE_VERSION,
			),
		/node_modules\/@yandy0725\/memory-core\/dist\/index\.d\.ts/,
	);
});

test("缺 bundled core 的 package.json 失败", () => {
	assert.throws(
		() =>
			assertPackManifest(
				packOf(without(PI_FILES, `${CORE_DIR}package.json`), bundledManifest()),
				"pi-memory",
				CORE_VERSION,
			),
		/node_modules\/@yandy0725\/memory-core\/package\.json/,
	);
});

test("bundled core 版本与仓内版本不同时失败", () => {
	const manifest = bundledManifest();
	manifest.dependencies![CORE] = "2.4.0";
	assert.throws(
		() => assertPackManifest(packOf(PI_FILES, manifest), "pi-memory", CORE_VERSION),
		(error: unknown) => error instanceof Error && /2\.4\.0/.test(error.message) && /2\.5\.0/.test(error.message),
	);
});

test("发布清单依赖不是精确版本时失败", () => {
	const manifest = bundledManifest();
	manifest.dependencies![CORE] = "^2.5.0";
	assert.throws(() => assertPackManifest(packOf(DSH_FILES, manifest), "dsh-memory", CORE_VERSION), /精确版本/);
});

test("发布清单残留 workspace 协议时失败", () => {
	const manifest = bundledManifest();
	manifest.dependencies![CORE] = "workspace:*";
	assert.throws(() => assertPackManifest(packOf(PI_FILES, manifest), "pi-memory", CORE_VERSION), /workspace:\*/);
});

test("发布清单没有 core 依赖时失败", () => {
	const manifest = bundledManifest();
	delete manifest.dependencies;
	assert.throws(() => assertPackManifest(packOf(DSH_FILES, manifest), "dsh-memory", CORE_VERSION), /dependencies/);
});

test("bundleDependencies 混入宿主包时失败", () => {
	const manifest = bundledManifest();
	manifest.bundleDependencies = [CORE, "@earendil-works/pi-ai"];
	assert.throws(
		() => assertPackManifest(packOf(PI_FILES, manifest), "pi-memory", CORE_VERSION),
		/@earendil-works\/pi-ai/,
	);
});

test("缺 bundleDependencies 时失败", () => {
	const manifest = bundledManifest();
	delete manifest.bundleDependencies;
	assert.throws(() => assertPackManifest(packOf(PI_FILES, manifest), "pi-memory", CORE_VERSION), /bundleDependencies/);
});

test("bundled core 的 nested tests/ 泄漏失败", () => {
	assert.throws(
		() =>
			assertPackManifest(
				packOf(plus(PI_FILES, `${CORE_DIR}tests/store.test.ts`), bundledManifest()),
				"pi-memory",
				CORE_VERSION,
			),
		/tests\//,
	);
});

test("bundled core 的 nested docs/ 泄漏失败", () => {
	assert.throws(
		() =>
			assertPackManifest(
				packOf(plus(DSH_FILES, `${CORE_DIR}docs/index.md`), bundledManifest()),
				"dsh-memory",
				CORE_VERSION,
			),
		/docs\//,
	);
});

test("适配层自己的 tests/ 泄漏失败", () => {
	assert.throws(
		() => assertPackManifest(packOf(plus(PI_FILES, "tests/index.test.ts"), bundledManifest()), "pi-memory", CORE_VERSION),
		/tests\//,
	);
});

test("宿主包被带进 tarball 时失败", () => {
	assert.throws(
		() =>
			assertPackManifest(
				packOf(plus(PI_FILES, "node_modules/@earendil-works/pi-ai/package.json"), bundledManifest()),
				"pi-memory",
				CORE_VERSION,
			),
		/@earendil-works\/pi-ai/,
	);
});

test("适配层缺 expectedCoreVersion 时失败", () => {
	assert.throws(() => assertPackManifest(packOf(PI_FILES, bundledManifest()), "pi-memory"), /expectedCoreVersion/);
});

test("未知包名失败", () => {
	assert.throws(() => assertPackManifest(packOf(CORE_FILES), "unknown-memory"), /unknown package/);
});
