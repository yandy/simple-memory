// 策略模块的单元测试：只覆盖 core 的 dependencies / bundleDependencies / devDependencies 三条规则。
// 其余检查（锁文件链接、源码 alias、tsconfig paths、build 清空 paths）由 memory-core-deps.ts
// 直接跑真实仓库文件，不在这里重复。
import assert from "node:assert/strict";
import test from "node:test";
import { coreDependencyProblems } from "./memory-core-deps-policy.ts";

const CORE = "@yandy0725/memory-core";

interface TestPackage {
	dependencies: Record<string, string>;
	bundleDependencies?: string[];
	devDependencies?: Record<string, string>;
}

/** 一份完整合规的片段，各用例只改动其中一项。 */
function validPkg(): TestPackage {
	return {
		dependencies: { [CORE]: "workspace:*" },
		bundleDependencies: [CORE],
	};
}

/** 断言问题列表里恰好有一条提到某个字段。 */
function assertProblemAbout(problems: string[], field: string, hint: string): void {
	assert.equal(problems.length, 1, `期望恰好 1 条问题（${hint}），实际：${JSON.stringify(problems)}`);
	assert.match(problems[0], new RegExp(field), `问题文案应提到 ${field}，实际：${problems[0]}`);
}

test("有效的 workspace:* 与只含 core 的 bundled 数组没有问题", () => {
	assert.deepEqual(coreDependencyProblems(validPkg(), "@yandy0725/pi-memory"), []);
});

test("旧 caret 范围产生 dependencies 错误", () => {
	const pkg = validPkg();
	pkg.dependencies[CORE] = "^2.4.0";
	const problems = coreDependencyProblems(pkg, "@yandy0725/pi-memory");
	assertProblemAbout(problems, "dependencies", "旧 caret");
	assert.match(problems[0], /workspace:\*/);
});

test("缺少 bundleDependencies 产生 bundled 错误", () => {
	const pkg = validPkg();
	delete pkg.bundleDependencies;
	assertProblemAbout(coreDependencyProblems(pkg, "@yandy0725/dsh-memory"), "bundleDependencies", "缺 bundled");
});

test("bundleDependencies 混入宿主包产生错误", () => {
	const pkg = validPkg();
	pkg.bundleDependencies = [CORE, "@earendil-works/pi-ai"];
	const problems = coreDependencyProblems(pkg, "@yandy0725/pi-memory");
	assertProblemAbout(problems, "bundleDependencies", "混入宿主包");
	assert.match(problems[0], /@earendil-works\/pi-ai/);
});

test("devDependencies 重复声明 core 产生错误", () => {
	const pkg = validPkg();
	pkg.devDependencies = { [CORE]: "workspace:*" };
	assertProblemAbout(coreDependencyProblems(pkg, "@yandy0725/pi-memory"), "devDependencies", "重复声明");
});

test("问题文案带上是哪个包的标签", () => {
	const pkg = validPkg();
	pkg.dependencies = {};
	const problems = coreDependencyProblems(pkg, "@yandy0725/dsh-memory");
	assert.equal(problems.length, 1);
	assert.match(problems[0], /^@yandy0725\/dsh-memory: /);
});
