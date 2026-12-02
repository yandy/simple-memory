import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { assertInstalledAdapterFiles } from "./bundle-smoke-runtime.ts";

type Target = "pi-memory" | "dsh-memory";
const CORE_DIR = join("node_modules", "@yandy0725", "memory-core");

function write(packageDir: string, path: string): void {
	const file = join(packageDir, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, path.endsWith(".json") ? "{}\n" : "");
}

function fixture(t: TestContext, target: Target): string {
	const root = mkdtempSync(join(tmpdir(), "installed-adapter-contract-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const packageDir = join(root, "package");
	const files = [
		"README.md",
		"LICENSE",
		"package.json",
		join(CORE_DIR, "package.json"),
		join(CORE_DIR, "dist", "index.js"),
		join(CORE_DIR, "dist", "index.d.ts"),
		target === "pi-memory" ? "src/config.ts" : "src/index.ts",
		...(target === "pi-memory" ? ["index.ts"] : ["dist/index.js", "dist/index.d.ts", "cordis.patch.yml"]),
	];
	for (const path of files) write(packageDir, path);
	return packageDir;
}

function assertFailure(packageDir: string, target: Target, expected: string): void {
	assert.throws(
		() => assertInstalledAdapterFiles(packageDir, target),
		(error: unknown) => error instanceof Error && error.message.includes(expected),
	);
}

test("合法的 pi 与 dsh 安装树通过", (t) => {
	for (const target of ["pi-memory", "dsh-memory"] as const) {
		assertInstalledAdapterFiles(fixture(t, target), target);
	}
});

test("每个必需文件缺失都失败", (t) => {
	for (const target of ["pi-memory", "dsh-memory"] as const) {
		const packageDir = fixture(t, target);
		const adapterFiles = [
			"README.md",
			"LICENSE",
			"package.json",
			...(target === "pi-memory" ? ["index.ts"] : ["dist/index.js", "dist/index.d.ts", "cordis.patch.yml"]),
		];
		for (const path of [...adapterFiles, join(CORE_DIR, "package.json"), join(CORE_DIR, "dist", "index.d.ts")]) {
			rmSync(join(packageDir, path));
			assertFailure(packageDir, target, path);
			write(packageDir, path);
		}
	}
});

test("pi 的 src 只有非 TypeScript 文件时失败", (t) => {
	const packageDir = fixture(t, "pi-memory");
	rmSync(join(packageDir, "src/config.ts"));
	write(packageDir, "src/README.txt");
	assertFailure(packageDir, "pi-memory", ".ts");
});

test("dsh 的 src 为空时失败", (t) => {
	const packageDir = fixture(t, "dsh-memory");
	rmSync(join(packageDir, "src/index.ts"));
	assertFailure(packageDir, "dsh-memory", "src/");
});

test("目录不能冒充必需文件", (t) => {
	const packageDir = fixture(t, "pi-memory");
	for (const path of ["LICENSE", join(CORE_DIR, "dist", "index.d.ts")]) {
		rmSync(join(packageDir, path));
		mkdirSync(join(packageDir, path));
		assertFailure(packageDir, "pi-memory", path);
		rmSync(join(packageDir, path), { recursive: true, force: true });
		write(packageDir, path);
	}
});

test("目录项不算 src 文件", (t) => {
	const pi = fixture(t, "pi-memory");
	rmSync(join(pi, "src/config.ts"));
	mkdirSync(join(pi, "src/empty.ts"));
	assertFailure(pi, "pi-memory", "src/");

	const dsh = fixture(t, "dsh-memory");
	rmSync(join(dsh, "src/index.ts"));
	mkdirSync(join(dsh, "src/empty"));
	assertFailure(dsh, "dsh-memory", "src/");
});

test("适配层或 bundled core 携带 tests/docs 时失败", (t) => {
	for (const target of ["pi-memory", "dsh-memory"] as const) {
		const packageDir = fixture(t, target);
		for (const path of ["tests", "docs", join(CORE_DIR, "tests"), join(CORE_DIR, "docs")]) {
			write(packageDir, join(path, "unexpected.txt"));
			assertFailure(packageDir, target, path);
			rmSync(join(packageDir, path), { recursive: true, force: true });
		}
	}
});

test("适配层夹带其它依赖时失败", (t) => {
	const packageDir = fixture(t, "pi-memory");
	for (const [path, evidence] of [
		[join("node_modules", "@earendil-works", "pi-ai"), "pi-ai"],
		[join("node_modules", "extra"), "extra"],
	]) {
		write(packageDir, join(path, "package.json"));
		assertFailure(packageDir, "pi-memory", evidence);
		rmSync(join(packageDir, path), { recursive: true, force: true });
	}
});
