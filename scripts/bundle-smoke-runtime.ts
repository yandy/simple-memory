// 由 scripts/bundle-smoke.ts 拷进干净目录后执行。
// 用法: node bundle-smoke-runtime.ts <expected-core-version> <package-label> <entry>
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertBundledCorePath } from "./bundled-core-path.ts";

type CoreModule = typeof import("@yandy0725/memory-core") & { coreEntry: string };

const [expectedCoreVersion, label, entry] = process.argv.slice(2);
assert.ok(
	expectedCoreVersion && label && entry,
	"usage: node bundle-smoke-runtime.ts <expected-core-version> <package-label> <entry>",
);

// core 的解析交给适配层自己：pnpm 的 isolated 布局不会把传递依赖提升到安装根。
// 在适配层目录放临时 JS shim，Node 就会按用户加载适配层时的同一条依赖路径解析。
// 它位于 node_modules 内，不能用 .ts：Node 不会对依赖树里的 TypeScript 做类型剥离。
const installer = process.cwd();
const packageDir = join(installer, "node_modules", ...label.split("/"));
const shimPath = join(packageDir, "bundle-smoke-core-shim.js");
writeFileSync(
	shimPath,
	'export * from "@yandy0725/memory-core";\nexport const coreEntry = import.meta.resolve("@yandy0725/memory-core");\n',
);
let core: CoreModule;
try {
	core = (await import(pathToFileURL(shimPath).href)) as CoreModule;
} catch (error: unknown) {
	throw new Error(
		`${label}: 按适配层自己的依赖解析不到 @yandy0725/memory-core（${error instanceof Error ? error.message : String(error)}）`,
	);
} finally {
	rmSync(shimPath, { force: true });
}

const { DEFAULT_CONFIG, MemoryStore } = core;
const corePath = resolve(fileURLToPath(core.coreEntry));
assertBundledCorePath(corePath, packageDir);

// core 的 exports 不包含 ./package.json，从实际入口向上找包根，读取安装后的真实 bundled 清单。
let coreRoot = dirname(corePath);
while (!existsSync(join(coreRoot, "package.json"))) {
	const parent = dirname(coreRoot);
	assert.notEqual(parent, coreRoot, `@yandy0725/memory-core 的包根找不到（入口 ${corePath}）`);
	coreRoot = parent;
}
const installed = JSON.parse(await readFile(join(coreRoot, "package.json"), "utf8")).version as string;
assert.equal(
	installed,
	expectedCoreVersion,
	`${label}: 安装后的 bundled core 版本必须精确等于仓内 memory-core/package.json`,
);

// 真跑一次读写：解析成功不等于产物可用，漏带 dist 或空包会在这里暴露。
assert.equal(
	DEFAULT_CONFIG.memoryDir,
	join(process.env.XDG_DATA_HOME!, "simple-memory"),
	"默认数据根必须跟随 XDG_DATA_HOME",
);
const memoryDir = await mkdtemp(join(tmpdir(), "bundle-smoke-memory-"));
const store = new MemoryStore({
	memoryDir,
	indexMaxLines: DEFAULT_CONFIG.memIndexMaxLines,
	indexMaxBytes: DEFAULT_CONFIG.memIndexMaxBytes,
	lock: DEFAULT_CONFIG.lock,
});
await store.addEntry({
	name: "bundle-smoke",
	description: "bundled core smoke",
	body: "written by bundle-smoke-runtime.ts",
});
assert.equal((await store.readEntry("bundle-smoke"))?.body.trim(), "written by bundle-smoke-runtime.ts");
assert.match(await store.readIndex(), /^- \[bundle-smoke\]\(.+\.md\) — bundled core smoke$/m);

// dsh 的 JS 入口就是用户加载的产物，直接 import 可同时验证 dist 里的 core import。
// pi 的 TS 入口由宿主加载器编译，这里只验证它确实存在于安装后的 tarball 中。
const entryPath = join(packageDir, entry);
assert.ok(existsSync(entryPath), `${label}: tarball 里没有入口 ${entry}`);
let entryNote = "TS 入口（由宿主加载器编译）";
if (entry.endsWith(".js")) {
	const mod = await import(pathToFileURL(entryPath).href);
	const exported = Object.keys(mod);
	assert.ok(exported.length > 0, `${label}: 入口 ${entry} 没有任何导出`);
	entryNote = `入口导出 ${exported.join(", ")}`;
}

const coreLocation = relative(installer, corePath) || corePath;
console.log(`${label}: bundled @yandy0725/memory-core@${installed} OK（${entryNote}；解析到 ${coreLocation}）`);
