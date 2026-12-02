import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { assertBundledCorePath } from "./bundled-core-path.ts";

const CORE = "@yandy0725/memory-core";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "bundled-core-path-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const installDir = join(root, "install");
	const adapterPackageDir = join(installDir, "node_modules", "@yandy0725", "pi-memory");
	const bundledCore = join(adapterPackageDir, "node_modules", ...CORE.split("/"));
	mkdirSync(join(bundledCore, "dist"), { recursive: true });
	const coreEntry = join(bundledCore, "dist", "index.js");
	writeFileSync(coreEntry, "");

	return { installDir, adapterPackageDir, bundledCore, coreEntry };
}

function assertOutsideBundledCore(corePath: string, adapterPackageDir: string): void {
	assert.throws(
		() => assertBundledCorePath(corePath, adapterPackageDir),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.ok(error.message.includes(realpathSync(corePath)), `错误里没有 core 路径：${error.message}`);
			assert.ok(error.message.includes(realpathSync(adapterPackageDir)), `错误里没有适配层路径：${error.message}`);
			return true;
		},
	);
}

test("适配层包内的 bundled core 及其入口通过", (t) => {
	const { adapterPackageDir, bundledCore, coreEntry } = fixture(t);
	assertBundledCorePath(bundledCore, adapterPackageDir);
	assertBundledCorePath(coreEntry, adapterPackageDir);
});

test("安装根下的独立 core 失败，并报告两条真实路径", (t) => {
	const { installDir, adapterPackageDir } = fixture(t);
	const independentCore = join(installDir, "node_modules", ...CORE.split("/"));
	mkdirSync(independentCore, { recursive: true });
	assertOutsideBundledCore(independentCore, adapterPackageDir);
});

test("仅共享字符串前缀的兄弟目录失败", (t) => {
	const { adapterPackageDir, bundledCore } = fixture(t);
	const sibling = `${bundledCore}-other`;
	mkdirSync(sibling);
	assertOutsideBundledCore(sibling, adapterPackageDir);
});
