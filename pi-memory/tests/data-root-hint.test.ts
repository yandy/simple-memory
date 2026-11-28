import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectDirName, projectIdentity } from "@yandy0725/memory-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DataRootHintOpts, detectMemoryRootMoveHint } from "../src/data-root-hint";

/**
 * Windows 数据根迁移提示：默认根从 `<home>\.local\share\simple-memory` 换成了
 * `%LOCALAPPDATA%\simple-memory`，得告诉升级上来的 Windows 用户把旧目录搬过去。
 *
 * 两条硬约束：
 * - **只提示、不动数据**：探测过程不得创建、修改或删除任何文件（用户可能只是想看看状态）；
 * - **该沉默时必须沉默**：非 Windows、没有旧目录、或者旧根就是新根（用户设了 `XDG_DATA_HOME`）
 *   都返回 `null`。
 *
 * 平台一律显式传 `win32`，路径一律用 `join()` 拼：同一份用例要在 ubuntu 与 windows 两个 runner
 * 上都绿，不能依赖 runner 自己的平台语义。
 */
let base: string;
let cwd: string;
let previousRoot: string;
let newRoot: string;
let previousDir: string;
let newDir: string;

/** 与实现同一条路径推导：非 git 目录 → `local/<绝对路径>`。 */
async function resolvedProjectSubpath(dir: string): Promise<string> {
	const { kind, key } = await projectIdentity(dir, "win32");
	return join(kind, projectDirName(key, { platform: "win32" }));
}

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), "mem-dataroot-"));
	cwd = join(base, "proj");
	await mkdir(cwd, { recursive: true });
	previousRoot = join(base, ".local", "share", "simple-memory");
	newRoot = join(base, "AppData", "Local", "simple-memory");
	const sub = await resolvedProjectSubpath(cwd);
	previousDir = join(previousRoot, sub);
	newDir = join(newRoot, sub);
});

afterEach(async () => {
	await rm(base, { recursive: true, force: true });
});

const opts = (over: Partial<DataRootHintOpts> = {}): DataRootHintOpts => ({
	newDir,
	newRoot,
	previousRoot,
	cwd,
	platform: "win32",
	...over,
});

/**
 * 递归列出 base 下的全部条目：相对路径 + 类型 + `mtimeMs` + 大小。
 * 带上 mtime 与大小，才能同时抓到「新建/删除条目」与「原地改写内容」两类写盘。
 */
async function snapshotTree(root: string): Promise<string[]> {
	const out: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			const st = await stat(full);
			out.push(`${full.slice(root.length)} ${entry.isDirectory() ? "dir" : "file"} ${st.mtimeMs} ${st.size}`);
			if (entry.isDirectory()) await walk(full);
		}
	};
	await walk(root);
	return out.sort();
}

describe("detectMemoryRootMoveHint", () => {
	it("returns the hint when the new dir is missing and the previous one exists", async () => {
		await mkdir(previousDir, { recursive: true });
		await writeFile(join(previousDir, "MEMORY.md"), "# Memory Index\n", "utf8");
		// 新根已存在（别的项目先迁过来了）：这时要搬的才是本项目的子目录，整根的搬法见下一条用例。
		await mkdir(newRoot, { recursive: true });

		const hint = await detectMemoryRootMoveHint(opts());

		expect(hint).toContain(previousDir);
		expect(hint).toContain(`-LiteralPath '${previousDir}' '${newDir}'`);
	});

	it("returns null on every non-Windows platform", async () => {
		await mkdir(previousDir, { recursive: true });
		expect(await detectMemoryRootMoveHint(opts({ platform: "linux" }))).toBeNull();
		expect(await detectMemoryRootMoveHint(opts({ platform: "darwin" }))).toBeNull();
	});

	// 设了 XDG_DATA_HOME 的人：旧根就是新根，任何提示都是错的。
	it("returns null when the previous root is the current root", async () => {
		await mkdir(previousDir, { recursive: true });
		expect(await detectMemoryRootMoveHint(opts({ newRoot: previousRoot, newDir: previousDir }))).toBeNull();
	});

	it("moves the whole root when the new root does not exist yet", async () => {
		await mkdir(previousDir, { recursive: true });

		const hint = await detectMemoryRootMoveHint(opts());

		expect(hint).toContain(`New-Item -ItemType Directory -Force -Path '${dirname(newRoot)}'`);
		expect(hint).toContain(`Move-Item -LiteralPath '${previousRoot}' '${newRoot}'`);
	});

	it("moves only this project's subdir when the new root already exists", async () => {
		await mkdir(previousDir, { recursive: true });
		await mkdir(newRoot, { recursive: true });

		const hint = await detectMemoryRootMoveHint(opts());

		expect(hint).toContain(`Move-Item -LiteralPath '${previousDir}' '${newDir}'`);
		expect(hint).toContain(`New-Item -ItemType Directory -Force -Path '${dirname(newDir)}'`);
		expect(hint).not.toContain(`Move-Item -LiteralPath '${previousRoot}'`);
	});

	it("aims at the configured root, not the default one", async () => {
		await mkdir(previousDir, { recursive: true });
		const customRoot = join(base, "somewhere-else");
		const customDir = join(customRoot, await resolvedProjectSubpath(cwd));

		const hint = await detectMemoryRootMoveHint(opts({ newRoot: customRoot, newDir: customDir }));

		expect(hint).toContain(`Move-Item -LiteralPath '${previousRoot}' '${customRoot}'`);
	});

	// `memoryDir` 配在旧根里面：`Move-Item <旧根> <旧根>/sub` 会被 PowerShell 直接拒绝
	// （目录不能移进自己的子目录），所以这里只解释、不给命令。
	it("explains instead of printing an impossible command when the configured root sits inside the previous root", async () => {
		await mkdir(previousDir, { recursive: true });
		const insideRoot = join(previousRoot, "sub");
		const insideDir = join(insideRoot, await resolvedProjectSubpath(cwd));

		const hint = await detectMemoryRootMoveHint(opts({ newRoot: insideRoot, newDir: insideDir }));

		// 开头保持一致，`/memory` 照样显示得出来。
		expect(hint).toContain(`Note: found memories from the previous Windows data root at ${previousDir}`);
		expect(hint).toContain(insideRoot);
		expect(hint).toContain(previousRoot);
		expect(hint).not.toContain("Move-Item");
		expect(hint).not.toContain("New-Item");
	});

	// 新根在旧根里、但本项目目录不在（改写过的配置）：整根搬法同样会被拒绝，只能搬子目录。
	it("moves only this project's subdir when the configured root sits inside the previous root", async () => {
		await mkdir(previousDir, { recursive: true });
		const insideRoot = join(previousRoot, "sub");
		const outsideDir = join(base, "elsewhere", await resolvedProjectSubpath(cwd));

		const hint = await detectMemoryRootMoveHint(opts({ newRoot: insideRoot, newDir: outsideDir }));

		expect(hint).toContain(`Move-Item -LiteralPath '${previousDir}' '${outsideDir}'`);
		expect(hint).not.toContain(`Move-Item -LiteralPath '${previousRoot}'`);
	});

	// 用户名含单引号（C:\Users\O'Brien）时，命令必须仍可照抄：PowerShell 单引号里 ' 写成 ''。
	it("doubles single quotes so the command stays copy-pasteable", async () => {
		await mkdir(previousDir, { recursive: true });
		const quoted = join(base, "it's-new");

		const hint = await detectMemoryRootMoveHint(opts({ newRoot: quoted, newDir: join(quoted, "x") }));

		expect(hint).toContain("it''s-new");
		expect(hint).not.toContain("it's-new");
	});

	// 旧根自己含单引号：`from` 一侧同样要转义。
	it("doubles single quotes in the source path", async () => {
		const quotedRoot = join(base, "it's-old", "simple-memory");
		const quotedPreviousDir = join(quotedRoot, await resolvedProjectSubpath(cwd));
		await mkdir(quotedPreviousDir, { recursive: true });
		const targetRoot = join(base, "AppData", "Local", "simple-memory");

		const hint = await detectMemoryRootMoveHint(
			opts({
				previousRoot: quotedRoot,
				newRoot: targetRoot,
				newDir: join(targetRoot, await resolvedProjectSubpath(cwd)),
			}),
		);

		// 注意行的 `from` 是散文里原样的路径，转义只发生在引号字符串里，所以这里只钉命令行。
		expect(hint).toContain(`Move-Item -LiteralPath '${join(base, "it''s-old", "simple-memory")}' '${targetRoot}'`);
	});

	// 目标目录在提示与粘贴之间出现：命令自带执行的 Test-Path 守卫，不许静默嵌套。
	it("guards the move against a target that appeared after the hint was built", async () => {
		await mkdir(previousDir, { recursive: true });
		await mkdir(newRoot, { recursive: true });

		const hint = await detectMemoryRootMoveHint(opts());

		const lines = hint?.split("\n") ?? [];
		// 守卫必须在 New-Item 之后、Move-Item 之前，否则拿不到「父目录已建、目标目录已存在」的状态。
		const guard = lines.findIndex((line) => line.startsWith("  if (Test-Path -LiteralPath "));
		const move = lines.findIndex((line) => line.startsWith("  Move-Item -LiteralPath "));
		expect(guard).toBeGreaterThan(0);
		expect(move).toBe(guard + 1);
		expect(lines[guard]).toBe(
			`  if (Test-Path -LiteralPath '${newDir}') { throw 'target already exists — rerun /memory for a fresh command' }`,
		);
		expect(lines[move]).not.toContain("-Force");
	});

	it("returns null when neither dir exists", async () => {
		expect(await detectMemoryRootMoveHint(opts())).toBeNull();
	});

	it("returns null when only the new dir exists", async () => {
		await mkdir(newDir, { recursive: true });
		expect(await detectMemoryRootMoveHint(opts())).toBeNull();
	});

	// 两边都存在：没有可搬的东西。这条钉的是 `existsSync(newDir)` 的提前返回 —— 删了它会落到
	// 「新根已存在、搬子目录」分支，给出一条把 newDir 搬进它自己里头的命令。
	it("returns null when both the previous and the new project dir exist", async () => {
		await mkdir(previousDir, { recursive: true });
		await mkdir(newDir, { recursive: true });
		expect(await detectMemoryRootMoveHint(opts())).toBeNull();
	});

	it("returns null when the previous root exists but not this project's subdir", async () => {
		await mkdir(join(previousRoot, "local", "some__other__project"), { recursive: true });
		expect(await detectMemoryRootMoveHint(opts())).toBeNull();
	});

	// 探测只许 existsSync，不许 mkdir / 不许碰 MemoryStore。
	it("creates and modifies nothing while probing", async () => {
		await mkdir(previousDir, { recursive: true });
		await writeFile(join(previousDir, "MEMORY.md"), "# Memory Index\n", "utf8");
		const before = await snapshotTree(base);

		await detectMemoryRootMoveHint(opts());

		expect(await snapshotTree(base)).toEqual(before);
	});
});
