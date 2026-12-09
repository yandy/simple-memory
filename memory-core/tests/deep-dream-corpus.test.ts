import type { Dirent } from "node:fs";
import { mkdir, readdir as fsReaddir, open as fsOpen, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	assertDeepDreamCorpusUnchanged,
	collectDeepDreamCorpus,
	type DeepDreamCorpus,
} from "../src/deep-dream/corpus.js";
import { serializeEntryFile } from "../src/store/entry-file.js";
import {
	addDeepDreamEntry,
	addDeepDreamProject,
	createDeepDreamFixture,
	deepDreamEntryMeta,
	listDeepDreamTree,
	writeDeepDreamRaw,
	type DeepDreamFixture,
} from "./helpers/deep-dream.js";
import { createReservedNameFixture, removeReservedNameFixture } from "./helpers/reserved-name.js";

/**
 * `vi.spyOn` 对 `node:fs/promises` 不可用（ESM 命名空间不可配置），所以用整模块 mock + `importOriginal`
 * 透传真实实现，只把 `readdir` / `open` 包成 spy：除被点名的调用外全部照旧走真实 fs。
 *
 * 两条注入点各管一件事：注入 errno 是「读不出来必须中止」的**唯一**可移植造法（chmod 000 在 win32 上造不出
 * 「存在但读不了」，以 root 跑测试时 POSIX 上也不生效）；`open` 被点名时可以在「`lstat` 已经通过、字节还没读」
 * 的那个确定窗口里把路径换掉。
 */
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return { ...actual, readdir: vi.fn(actual.readdir), open: vi.fn(actual.open) };
});

interface OnceSpy {
	mockImplementationOnce(fn: (...args: never[]) => Promise<unknown>): void;
	mockReset(): void;
	mockImplementation(fn: (...args: never[]) => Promise<unknown>): void;
}

const readdirSpy = vi.mocked(fsReaddir) as unknown as OnceSpy;
const openSpy = vi.mocked(fsOpen) as unknown as OnceSpy;

/** 收尾必须装回真实实现：`mockImplementationOnce` 若没被消费（断言提前失败）留着会污染后续用例。 */
async function restoreRealFs(): Promise<void> {
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	readdirSpy.mockReset();
	readdirSpy.mockImplementation(actual.readdir as unknown as (...args: never[]) => Promise<unknown>);
	openSpy.mockReset();
	openSpy.mockImplementation(actual.open as unknown as (...args: never[]) => Promise<unknown>);
}

function errnoError(code: string): NodeJS.ErrnoException {
	const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

const BUDGET = 240_000;

/**
 * Windows 保留名 entry 只写在这些项目目录里。
 * `afterEach` 必须先把保留名文件经 `\\?\` 前缀摘掉，再递归删夹具：win32 宿主上普通路径的 `rm` 命中的是设备，
 * 直接 `rm(root, { recursive: true })` 会失败并指出 EBUSY/EPERM，而不是测试想要的那个结论。
 */
const RESERVED_NAME_PROJECT_DIRS = [join("git", "reserved"), join("local", "reserved")] as const;

let fixture: DeepDreamFixture;
let root: string;

beforeEach(async () => {
	fixture = await createDeepDreamFixture();
	root = fixture.root;
});

afterEach(async () => {
	await restoreRealFs();
	for (const dir of RESERVED_NAME_PROJECT_DIRS) await removeReservedNameFixture(join(root, dir), "con.md");
	await fixture.cleanup();
});

function collect(options: { maxCorpusBytes?: number; platform?: NodeJS.Platform } = {}): Promise<DeepDreamCorpus> {
	return collectDeepDreamCorpus(root, { maxCorpusBytes: BUDGET, ...options });
}

/** 取到 rejection 本身再断言：错误文案是契约的一部分，`toThrow` 的字符串包含匹配看不出多余/缺失的细节。 */
async function rejection(promise: Promise<unknown>): Promise<Error> {
	const error = await promise.then(
		() => null,
		(err: unknown) => err,
	);
	expect(error, "expected the collection to reject").toBeInstanceOf(Error);
	return error as Error;
}

/**
 * 把一个 entry 路径在**确定**的窗口里换掉：`open` 被点名时先执行 `swap`，再走真实 `open`。
 * 这个顺序恰好就是「`lstat` 已经通过、内容还没读」，不依赖任何时序运气；返回的计数器记录
 * 实现从 handle 上真正发起过几次 `readFile` —— 「没读到链接目标的字节」是断言，不是承诺。
 */
async function swapOnOpen(swap: () => Promise<void>): Promise<{ reads: () => number }> {
	let reads = 0;
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	openSpy.mockImplementationOnce(async (path: never, flags: never) => {
		await swap();
		const handle = await actual.open(path, flags);
		return {
			stat: () => handle.stat(),
			readFile: () => {
				reads += 1;
				return handle.readFile();
			},
			close: () => handle.close(),
		};
	});
	return { reads: () => reads };
}

const SOURCE_CHANGED = "deep-dream sources changed since collection; re-run the analysis to analyse the current memory set";

describe("collectDeepDreamCorpus: 来源范围", () => {
	it("只收集 git/ 与 local/ 下的一层项目目录", async () => {
		const alpha = await addDeepDreamProject(root, "git", "github.com__acme__alpha");
		await addDeepDreamEntry(alpha, "alpha-rule.md", { meta: { name: "Alpha rule" }, body: "alpha body" });
		const beta = await addDeepDreamProject(root, "local", "home__yandy__beta");
		await addDeepDreamEntry(beta, "beta-rule.md", { meta: { name: "Beta rule" }, body: "beta body" });

		// 项目目录里这些都不是 entry：索引文件、锁文件、非 .md、再下一层目录
		await addDeepDreamEntry(alpha, "MEMORY.md", { meta: { name: "Index" } });
		await writeDeepDreamRaw(alpha, ".lock", "{}");
		await writeDeepDreamRaw(alpha, "notes.txt", "not an entry");
		const nested = join(alpha, "nested-project");
		await mkdir(nested, { recursive: true });
		await addDeepDreamEntry(nested, "deep.md");

		// 根下这些目录根本不参与枚举
		const staged = join(root, ".sync", "repo", "git", "staged");
		await mkdir(staged, { recursive: true });
		await addDeepDreamEntry(staged, "staged.md");
		await mkdir(join(root, ".backups", "git", "alpha"), { recursive: true });
		await mkdir(join(root, "sessions"), { recursive: true });
		await writeDeepDreamRaw(join(root, "sessions"), "session.md", "");
		await mkdir(join(root, "deep-dream"), { recursive: true });
		await writeDeepDreamRaw(join(root, "deep-dream"), "CANDIDATES.md", "");

		const corpus = await collect();

		expect(corpus.projects.map((p) => p.label)).toEqual([
			"git/github.com__acme__alpha",
			"local/home__yandy__beta",
		]);
		expect(corpus.projects.map((p) => p.entries.map((e) => e.file))).toEqual([["alpha-rule.md"], ["beta-rule.md"]]);
		for (const marker of [
			"MEMORY.md",
			".lock",
			"notes.txt",
			"nested-project",
			"deep.md",
			".sync",
			".backups",
			"sessions",
			"CANDIDATES",
		]) {
			expect(corpus.serialized).not.toContain(marker);
		}
	});

	it("DT_UNKNOWN 的项目 Dirent 仍通过 lstat 识别并完整收集", async () => {
		const project = await addDeepDreamProject(root, "git", "alpha");
		await addDeepDreamEntry(project, "a.md", { body: "unknown-dirent-body" });
		// NFS/FUSE 可以让所有类型谓词都返回 false；真实目录类型只能由候选路径自己的 lstat 决定。
		const unknown = {
			name: "alpha",
			isSymbolicLink: () => false,
			isDirectory: () => false,
		} as unknown as Dirent;
		readdirSpy.mockImplementationOnce(async () => [unknown]);

		const corpus = await collect();

		expect(corpus.projects.map((item) => item.label)).toEqual(["git/alpha"]);
		expect(corpus.projects[0].entries[0].body).toBe("unknown-dirent-body");
	});

	it("候选项目的 lstat 读取失败会中止，而不是把项目当成空目录", async () => {
		await mkdir(join(root, "git"), { recursive: true });
		const vanished = {
			name: "vanished",
			isSymbolicLink: () => false,
			isDirectory: () => true,
		} as unknown as Dirent;
		readdirSpy.mockImplementationOnce(async () => [vanished]);

		const error = await rejection(collect());

		expect(error.message).toContain("Cannot read deep-dream project git/vanished:");
		expect(error.message).toContain("ENOENT");
	});

	it("按标签排序分配 P001… / E001…，编码过的目录名不反向解码", async () => {
		// 建目录的顺序与排序相反：顺序必须由名字决定，不是由 readdir 的返回顺序决定。
		const zebra = await addDeepDreamProject(root, "git", "Zebra");
		await addDeepDreamEntry(zebra, "rule.md");
		const encoded = await addDeepDreamProject(root, "git", "github.com__acme__my_app");
		await addDeepDreamEntry(encoded, "b.md");
		await addDeepDreamEntry(encoded, "a.md");
		await addDeepDreamEntry(encoded, "c.md");
		const local = await addDeepDreamProject(root, "local", "home__yandy__zzz");
		await addDeepDreamEntry(local, "only.md");

		const corpus = await collect();

		expect(corpus.projects.map((p) => p.id)).toEqual(["P001", "P002", "P003"]);
		// 码位序（`Z` 在 `g` 之前），不受 locale 影响
		expect(corpus.projects.map((p) => p.label)).toEqual([
			"git/Zebra",
			"git/github.com__acme__my_app",
			"local/home__yandy__zzz",
		]);
		const middle = corpus.projects[1];
		expect(middle.dir).toBe(join(root, "git", "github.com__acme__my_app"));
		expect(middle.entries.map((e) => e.file)).toEqual(["a.md", "b.md", "c.md"]);
		expect(middle.entries.map((e) => e.id)).toEqual(["P002-E001", "P002-E002", "P002-E003"]);
		expect(middle.entries.every((e) => e.projectId === "P002")).toBe(true);
		expect([...corpus.entriesById.keys()]).toEqual(["P001-E001", "P002-E001", "P002-E002", "P002-E003", "P003-E001"]);
	});

	it("只有索引文件的项目不算项目，项目 ID 不跳号", async () => {
		const indexed = await addDeepDreamProject(root, "git", "aaa-only-index");
		await addDeepDreamEntry(indexed, "MEMORY.md");
		const zeta = await addDeepDreamProject(root, "git", "zzz-with-entry");
		await addDeepDreamEntry(zeta, "rule.md");
		const local = await addDeepDreamProject(root, "local", "home__yandy__proj");
		await addDeepDreamEntry(local, "rule.md");

		const corpus = await collect();

		expect(corpus.projects.map((p) => p.label)).toEqual(["git/zzz-with-entry", "local/home__yandy__proj"]);
		expect(corpus.projects.map((p) => p.id)).toEqual(["P001", "P002"]);
	});

	it("按 win32 口径过滤保留名 entry", async () => {
		const project = await addDeepDreamProject(root, "git", "reserved");
		// win32 宿主上普通路径的 `con.md` 命中的是设备而不是文件：保留名必须经 `\\?\` 前缀创建。
		await createReservedNameFixture(project, "con.md", serializeEntryFile(deepDreamEntryMeta("con"), "正文。"));
		await addDeepDreamEntry(project, "normal.md");

		try {
			// 这一半在任一宿主上都可执行：win32 口径只按名字判可见性，从不用普通路径打开 `con.md`。
			const win32 = await collect({ platform: "win32" });
			expect(win32.projects[0].entries.map((e) => e.file)).toEqual(["normal.md"]);
		} finally {
			await removeReservedNameFixture(project, "con.md");
		}
	});

	// win32 宿主上不给这条断言：即使 `con.md` 是经 `\\?\` 建出来的真实文件，收集器也只能拿普通路径去打开
	// 它 —— 命中的是设备，所以「POSIX 视角能读到保留名」在 win32 宿主上不可能成立。
	it.skipIf(process.platform === "win32")("按 linux 口径把保留名 entry 当普通文件读入", async () => {
		const project = await addDeepDreamProject(root, "git", "reserved");
		await createReservedNameFixture(project, "con.md", serializeEntryFile(deepDreamEntryMeta("con"), "正文。"));
		await addDeepDreamEntry(project, "normal.md");

		try {
			const posix = await collect({ platform: "linux" });
			expect(posix.projects[0].entries.map((e) => e.file)).toEqual(["con.md", "normal.md"]);
			expect(posix.projects[0].entries[0].body).toBe("正文。");
		} finally {
			await removeReservedNameFixture(project, "con.md");
		}
	});

	it("根或 git/、local/ 不存在时得到空语料而不是报错", async () => {
		const corpus = await collect();
		expect(corpus.projects).toEqual([]);
		expect(corpus.entriesById.size).toBe(0);
		expect(corpus.serialized).toBe('{\n  "projects": []\n}');
		expect(corpus.root).toBe(root);
		expect(corpus.byteLength).toBe(Buffer.byteLength(corpus.serialized, "utf8"));
		expect(corpus.maxCorpusBytes).toBe(BUDGET);

		expect((await collectDeepDreamCorpus(join(root, "absent"), { maxCorpusBytes: BUDGET })).projects).toEqual([]);
	});
});

describe("collectDeepDreamCorpus: 序列化", () => {
	it("serialized 是确定性 pretty JSON，含完整元数据与正文", async () => {
		const project = await addDeepDreamProject(root, "git", "github.com__acme__alpha");
		const meta = {
			name: "Use the real database in integration tests",
			description: "集成测试必须连真实数据库",
			type: "feedback" as const,
			created: "2026-11-18",
			modified: "2026-11-19T08:30:00.000Z",
		};
		const body = "第一段。\n\n## 细节\n\n- 要点一\n- 要点二";
		await addDeepDreamEntry(project, "always-real-db.md", { meta, body });

		const corpus = await collect();

		const expected = {
			projects: [
				{
					id: "P001",
					label: "git/github.com__acme__alpha",
					entries: [{ id: "P001-E001", file: "always-real-db.md", meta, body }],
				},
			],
		};
		expect(JSON.parse(corpus.serialized)).toEqual(expected);
		// 键序与缩进都是契约：prompt 与指纹都建立在同一份字节上
		expect(corpus.serialized).toBe(JSON.stringify(expected, null, 2));
		expect(corpus.byteLength).toBe(Buffer.byteLength(corpus.serialized, "utf8"));

		const again = await collect();
		expect(again.serialized).toBe(corpus.serialized);
		expect(again.fingerprint).toBe(corpus.fingerprint);
		expect(again.entriesById.get("P001-E001")?.rawHash).toBe(corpus.entriesById.get("P001-E001")?.rawHash);
	});
});

describe("collectDeepDreamCorpus: 失败而不是隐瞒缺口", () => {
	it("frontmatter 解析不出的 entry 让整轮失败", async () => {
		const project = await addDeepDreamProject(root, "git", "bad");
		await writeDeepDreamRaw(project, "broken.md", "no frontmatter here\n");

		const error = await rejection(collect());

		expect(error.message).toBe("Cannot parse deep-dream entry git/bad/broken.md: missing or invalid frontmatter");
	});

	it("不是合法 UTF-8 的 entry 让整轮失败", async () => {
		const project = await addDeepDreamProject(root, "git", "bad");
		await writeDeepDreamRaw(project, "bad-utf8.md", Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a]));

		const error = await rejection(collect());

		expect(error.message).toBe("Cannot read deep-dream entry git/bad/bad-utf8.md: not valid UTF-8");
	});

	it("目录枚举失败时上抛，不当作空目录", async () => {
		const project = await addDeepDreamProject(root, "git", "alpha");
		await addDeepDreamEntry(project, "a.md");
		// 第一次 readdir 枚举的是 <root>/git
		readdirSpy.mockImplementationOnce(() => Promise.reject(errnoError("EIO")));

		const error = await rejection(collect());

		expect(error.message).toBe(`Cannot enumerate deep-dream project directory ${join(root, "git")}: EIO: simulated`);
	});

	it("entry 打开失败时上抛，不跳过这条记忆", async () => {
		const project = await addDeepDreamProject(root, "git", "bad");
		await addDeepDreamEntry(project, "a.md");
		openSpy.mockImplementationOnce(() => Promise.reject(errnoError("EIO")));

		const error = await rejection(collect());

		expect(error.message).toBe("Cannot read deep-dream entry git/bad/a.md: EIO: simulated");
	});

	it.skipIf(process.platform === "win32")("拒绝作为符号链接的 git/ 根", async () => {
		// 链接目标里是一条**完全合法**的 entry：如果实现跟了这条链接，它会静默变成「正常项目」而不报错。
		const escaped = await addDeepDreamProject(join(root, "outside"), "git", "escaped");
		await addDeepDreamEntry(escaped, "secret.md");
		await symlink(join(root, "outside", "git"), join(root, "git"), "dir");

		const error = await rejection(collect());

		expect(error.message).toBe(
			`Refusing to read deep-dream project directory ${join(root, "git")}: it is a symbolic link`,
		);
	});

	it.skipIf(process.platform === "win32")("拒绝作为符号链接的 local/ 根", async () => {
		const escaped = await addDeepDreamProject(join(root, "outside"), "local", "escaped");
		await addDeepDreamEntry(escaped, "secret.md");
		await symlink(join(root, "outside", "local"), join(root, "local"), "dir");

		const error = await rejection(collect());

		expect(error.message).toBe(
			`Refusing to read deep-dream project directory ${join(root, "local")}: it is a symbolic link`,
		);
	});

	it("lstat 通过之后、读内容之前被换成另一个文件：拒绝且一个字节都不从 handle 读", async () => {
		const project = await addDeepDreamProject(root, "git", "alpha");
		const entryPath = await addDeepDreamEntry(project, "a.md", { meta: { name: "Alpha" }, body: "真正的正文。" });
		// 替换目标接的是一条**合法** entry：如果实现没校验身份，它会静默进语料而不是失败。
		const other = await addDeepDreamEntry(project, "b.md", { meta: { name: "Beta" }, body: "换进去的正文。" });
		const replacement = await readFile(other);

		// 替换文件先落在**独立路径**上，再 `rename` 覆盖：它的 inode 在旧文件仍存在时分配，所以
		// 必然与旧 inode 不同。`rm` + `writeFile` 在同一条路径上会被文件系统立刻复用刚释放的 inode
		// （CI 的 runner 上实测如此），身份校验于是正确地认为「还是同一个文件」，断言就靠运气了。
		const staged = join(project, "replacement.staged");
		await writeFile(staged, replacement);

		const counter = await swapOnOpen(async () => {
			await rename(staged, entryPath);
		});

		const error = await rejection(collect());

		expect(error.message).toBe(
			"Refusing to read deep-dream entry git/alpha/a.md: it changed between the lstat check and the read",
		);
		expect(counter.reads()).toBe(0);
	});

	it.skipIf(process.platform === "win32")("lstat 通过之后、读内容之前被换成指向根外的链接：拒绝且不读链接目标", async () => {
		const project = await addDeepDreamProject(root, "git", "alpha");
		const entryPath = await addDeepDreamEntry(project, "a.md", { meta: { name: "Alpha" }, body: "真正的正文。" });
		// 根外（不在 git/、local/ 之下）的一条合法 entry：跟了链接就会把它的字节送进 prompt
		await mkdir(join(root, "outside"), { recursive: true });
		const secret = join(root, "outside", "secret.md");
		await writeFile(secret, serializeEntryFile(deepDreamEntryMeta("secret"), "SECRET-OUTSIDE-BODY"));

		const counter = await swapOnOpen(async () => {
			await rm(entryPath);
			await symlink(secret, entryPath, "file");
		});

		const error = await rejection(collect());

		expect(error.message).toBe(
			"Refusing to read deep-dream entry git/alpha/a.md: it changed between the lstat check and the read",
		);
		expect(counter.reads()).toBe(0);
	});

	it.skipIf(process.platform === "win32")("拒绝符号链接的项目目录", async () => {
		const real = await addDeepDreamProject(root, "local", "real");
		await addDeepDreamEntry(real, "a.md");
		await addDeepDreamProject(root, "git", "placeholder");
		await symlink(real, join(root, "git", "linked"), "dir");

		const error = await rejection(collect());

		expect(error.message).toBe("Refusing to read deep-dream project git/linked: it is a symbolic link");
	});

	it.skipIf(process.platform === "win32")("拒绝符号链接的 entry 文件", async () => {
		const project = await addDeepDreamProject(root, "git", "alpha");
		const real = await addDeepDreamEntry(project, "real-source.md");
		await symlink(real, join(project, "link.md"), "file");

		const error = await rejection(collect());

		// 排序后 link.md 在前：符号链接在读之前就被拒绝，绝不去读它指向的内容
		expect(error.message).toBe("Refusing to read deep-dream entry git/alpha/link.md: it is a symbolic link");
	});
});

describe("collectDeepDreamCorpus: 预算", () => {
	it.each([
		[0, "0"],
		[-1, "-1"],
		[Number.NaN, "NaN"],
		[Number.POSITIVE_INFINITY, "Infinity"],
		[-Number.POSITIVE_INFINITY, "-Infinity"],
		[1.5, "1.5"],
		["120000", "120000"],
	])("拒绝无效预算 %o（在碰磁盘之前）", async (value, shown) => {
		const error = await rejection(collectDeepDreamCorpus(root, { maxCorpusBytes: value as number }));

		expect(error.message).toBe(`Invalid deepDream.maxCorpusBytes: expected a positive integer, got ${shown}`);
	});

	it("恰好等于预算时通过，少一个字节也照常收集同一份完整语料", async () => {
		const project = await addDeepDreamProject(root, "git", "alpha");
		await addDeepDreamEntry(project, "a.md", { body: "中文正文，用来让字节数与字符数不同。" });

		const full = await collect();
		expect(full.byteLength).toBe(Buffer.byteLength(full.serialized, "utf8"));
		expect(full.byteLength).toBeGreaterThan(0);

		const exact = await collect({ maxCorpusBytes: full.byteLength });
		expect(exact.serialized).toBe(full.serialized);
		expect(exact.fingerprint).toBe(full.fingerprint);
		expect(exact.byteLength).toBe(full.byteLength);

		const over = await collect({ maxCorpusBytes: full.byteLength - 1 });
		expect(over.serialized).toBe(full.serialized);
		expect(over.fingerprint).toBe(full.fingerprint);
		expect(over.byteLength).toBe(full.byteLength);
		expect(over.maxCorpusBytes).toBe(full.byteLength - 1);
	});
});

describe("collectDeepDreamCorpus: 只读", () => {
	it("收集过程不建锁、不建备份、不建索引、不写源文件", async () => {
		const project = await addDeepDreamProject(root, "git", "alpha");
		await addDeepDreamEntry(project, "a.md");
		const local = await addDeepDreamProject(root, "local", "home__yandy__beta");
		await addDeepDreamEntry(local, "b.md");
		const before = await listDeepDreamTree(root);

		await collect();

		expect(await listDeepDreamTree(root)).toEqual(before);
		const tree = before.join("\n");
		expect(tree).not.toContain(".lock");
		expect(tree).not.toContain(".backups");
		expect(tree).not.toContain("MEMORY.md");
		expect(tree).not.toContain("deep-dream");
	});
});

describe("assertDeepDreamCorpusUnchanged", () => {
	async function corpusWithOneEntry(): Promise<{ corpus: DeepDreamCorpus; projectDir: string }> {
		const projectDir = await addDeepDreamProject(root, "git", "alpha");
		await addDeepDreamEntry(projectDir, "a.md", { meta: { name: "Alpha" }, body: "第一段。" });
		return { corpus: await collect(), projectDir };
	}

	it("字节完全一致时通过", async () => {
		const { corpus } = await corpusWithOneEntry();
		await expect(assertDeepDreamCorpusUnchanged(corpus)).resolves.toBeUndefined();
	});

	it("以 win32 口径收集的语料在完全未变化时也通过复核", async () => {
		const projectDir = await addDeepDreamProject(root, "local", "reserved");
		await addDeepDreamEntry(projectDir, "normal.md", { meta: { name: "Normal" }, body: "第一段。" });
		// 保留名只在 win32 口径下不可见：拿它做夹具，「复核用错了平台」立刻表现为指纹差异
		await createReservedNameFixture(
			projectDir,
			"con.md",
			serializeEntryFile(deepDreamEntryMeta("con"), "保留名正文。"),
		);

		try {
			const corpus = await collect({ platform: "win32" });
			expect(corpus.projects[0].entries.map((e) => e.file)).toEqual(["normal.md"]);
			// POSIX 宿主上这里就是「非宿主平台」口径：复核若把 con.md 重新算进来，指纹立刻不符
			await expect(assertDeepDreamCorpusUnchanged(corpus)).resolves.toBeUndefined();
		} finally {
			await removeReservedNameFixture(projectDir, "con.md");
		}
	});

	// win32 宿主上不给这半边：linux 口径要用普通路径打开 `con.md`，那是设备而不是文件，断言不可能成立。
	it.skipIf(process.platform === "win32")("以 linux 口径收集的语料在完全未变化时也通过复核", async () => {
		const projectDir = await addDeepDreamProject(root, "local", "reserved");
		await addDeepDreamEntry(projectDir, "normal.md", { meta: { name: "Normal" }, body: "第一段。" });
		await createReservedNameFixture(
			projectDir,
			"con.md",
			serializeEntryFile(deepDreamEntryMeta("con"), "保留名正文。"),
		);

		try {
			const corpus = await collect({ platform: "linux" });
			expect(corpus.projects[0].entries.map((e) => e.file)).toEqual(["con.md", "normal.md"]);
			await expect(assertDeepDreamCorpusUnchanged(corpus)).resolves.toBeUndefined();
		} finally {
			await removeReservedNameFixture(projectDir, "con.md");
		}
	});

	it("新增 entry 后失败", async () => {
		const { corpus, projectDir } = await corpusWithOneEntry();
		await addDeepDreamEntry(projectDir, "b.md");
		await expect(assertDeepDreamCorpusUnchanged(corpus)).rejects.toThrow(SOURCE_CHANGED);
	});

	it("删除 entry 后失败", async () => {
		const { corpus, projectDir } = await corpusWithOneEntry();
		await rm(join(projectDir, "a.md"));
		await expect(assertDeepDreamCorpusUnchanged(corpus)).rejects.toThrow(SOURCE_CHANGED);
	});

	it("改名但字节不变时失败（ID 与内容哈希都没变，只有文件名变了）", async () => {
		const { corpus, projectDir } = await corpusWithOneEntry();
		const raw = await readFile(join(projectDir, "a.md"), "utf8");
		await writeDeepDreamRaw(projectDir, "renamed.md", raw);
		await rm(join(projectDir, "a.md"));

		const next = await collect();
		expect(next.projects[0].entries.map((e) => e.id)).toEqual(["P001-E001"]);
		expect(next.entriesById.get("P001-E001")?.rawHash).toBe(corpus.entriesById.get("P001-E001")?.rawHash);
		await expect(assertDeepDreamCorpusUnchanged(corpus)).rejects.toThrow(SOURCE_CHANGED);
	});

	it("只改正文就失败", async () => {
		const { corpus, projectDir } = await corpusWithOneEntry();
		await addDeepDreamEntry(projectDir, "a.md", { meta: { name: "Alpha" }, body: "改过的正文。" });
		await expect(assertDeepDreamCorpusUnchanged(corpus)).rejects.toThrow(SOURCE_CHANGED);
	});

	it("只把 LF 换成 CRLF 也失败（语义视图不变，原始字节变了）", async () => {
		const { corpus, projectDir } = await corpusWithOneEntry();
		const raw = await readFile(join(projectDir, "a.md"), "utf8");
		await writeDeepDreamRaw(projectDir, "a.md", raw.replace(/\n/g, "\r\n"));

		const next = await collect();
		// 解析器归一 CRLF：序列化结果与正文逐字相同，只有原始字节指纹变了
		expect(next.serialized).toBe(corpus.serialized);
		expect(next.projects[0].entries[0].body).toBe(corpus.projects[0].entries[0].body);
		expect(next.fingerprint).not.toBe(corpus.fingerprint);
		await expect(assertDeepDreamCorpusUnchanged(corpus)).rejects.toThrow(SOURCE_CHANGED);
	});
});
