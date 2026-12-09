import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectDeepDreamCorpus, type DeepDreamCorpus } from "../src/deep-dream/corpus.js";
import { buildDeepDreamView, deepDreamEntryBytes } from "../src/deep-dream/view.js";
import {
	addDeepDreamEntry,
	addDeepDreamProject,
	createDeepDreamFixture,
	type DeepDreamFixture,
} from "./helpers/deep-dream.js";

/**
 * 分析视图的用例。
 *
 * 语料一律来自真实临时目录 + 真实 entry 文件（`collectDeepDreamCorpus`）：用例要断言的那个「空表述
 * 时视图与语料逐字节相同」，只有在语料是由收集器真正序列化出来的时候才有意义 —— 手写一份语料等于
 * 自己定义形状，把两边一起写错的可能留给实现。
 */

const BUDGET = 240_000;

let fixture: DeepDreamFixture;

beforeEach(async () => {
	fixture = await createDeepDreamFixture();
});

afterEach(async () => {
	await fixture.cleanup();
});

/**
 * 两个项目、三条 entry：`git/alpha` 的 `a.md` / `b.md` 与 `local/home__yandy__beta` 的 `c.md`，
 * 收集器按标签排序分配出 `P001-E001`、`P001-E002`、`P002-E001`。两条以上 entry 是必需的：
 * 「只替换被压缩的那一条」只有在同一项目里还有一条未压缩 entry 时才看得见。
 */
async function buildCorpus(): Promise<DeepDreamCorpus> {
	const alpha = await addDeepDreamProject(fixture.root, "git", "alpha");
	await addDeepDreamEntry(alpha, "a.md", { meta: { name: "Alpha" }, body: "第一条的完整正文。" });
	await addDeepDreamEntry(alpha, "b.md", { meta: { name: "Beta" }, body: "第二条的完整正文。" });
	const beta = await addDeepDreamProject(fixture.root, "local", "home__yandy__beta");
	await addDeepDreamEntry(beta, "c.md", { meta: { name: "Gamma" }, body: "第三条的完整正文。" });
	return collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
}

/** 取到抛出的错误本身再断言：文案是契约的一部分，`toThrow` 只能看出是否命中一个子串。 */
function thrownBy(build: () => unknown): Error {
	let caught: unknown;
	try {
		build();
	} catch (error) {
		caught = error;
	}
	expect(caught, "expected the build to throw").toBeInstanceOf(Error);
	return caught as Error;
}

describe("buildDeepDreamView: 与语料的关系", () => {
	it("没有表述时视图与语料逐字节相同", async () => {
		const corpus = await buildCorpus();

		const view = buildDeepDreamView(corpus, new Map());

		expect(view.serialized).toBe(corpus.serialized);
		expect(view.byteLength).toBe(corpus.byteLength);
		expect(view.distilledIds.size).toBe(0);
	});

	it("只替换有表述的 entry，标记是唯一新字段，其余照抄语料", async () => {
		const corpus = await buildCorpus();

		const view = buildDeepDreamView(corpus, new Map([["P001-E001", "压缩表述。"]]));

		const parsed = JSON.parse(view.serialized);
		// 项目顺序、ID、file、meta 全由程序从语料带过来，一个都不许变
		expect(parsed.projects.map((project: { id: string; label: string }) => [project.id, project.label])).toEqual(
			corpus.projects.map((project) => [project.id, project.label]),
		);
		const entries = parsed.projects.flatMap((project: { entries: unknown[] }) => project.entries);
		const source = corpus.projects.flatMap((project) => project.entries);
		expect(entries.map((entry: { id: string; file: string }) => [entry.id, entry.file])).toEqual(
			source.map((entry) => [entry.id, entry.file]),
		);
		expect(entries.map((entry: { meta: unknown }) => entry.meta)).toEqual(source.map((entry) => entry.meta));

		const [first, second] = parsed.projects[0].entries;
		expect(first.body).toBe("压缩表述。");
		expect(first.distilled).toBe(true);
		expect(second).not.toHaveProperty("distilled");
		expect(second.body).toBe(source[1].body);

		expect([...view.distilledIds]).toEqual(["P001-E001"]);
		expect(view.byteLength).toBe(Buffer.byteLength(view.serialized, "utf8"));
	});

	it("表述里有语料不存在的 ID 时抛错，并点名那个 ID", async () => {
		const corpus = await buildCorpus();

		const error = thrownBy(() =>
			buildDeepDreamView(
				corpus,
				new Map([
					["P001-E001", "压缩表述。"],
					["P002-E009", "另一次运行留下的表述。"],
				]),
			),
		);

		expect(error.message).toContain("unknown entry id");
		expect(error.message).toContain("P002-E009");
	});

	it("表述里的换行、双引号、反引号与 CJK 都能往返，字节数按 UTF-8 计", async () => {
		const corpus = await buildCorpus();
		const statement = '第一行有双引号 " 与 `反引号`，\n第二行是中文。';

		const view = buildDeepDreamView(corpus, new Map([["P001-E002", statement]]));

		const parsed = JSON.parse(view.serialized);
		expect(parsed.projects[0].entries[1].body).toBe(statement);
		expect(parsed.projects[0].entries[1].distilled).toBe(true);
		expect(view.byteLength).toBe(Buffer.byteLength(view.serialized, "utf8"));
		// CJK 让字节数大于字符数：按 UTF-16 长度量预算会低估真实占用
		expect(view.byteLength).toBeGreaterThan(view.serialized.length);
	});
});

describe("deepDreamEntryBytes", () => {
	it("等于该 entry 在语料形状下的 pretty JSON 字节数", async () => {
		const dir = await addDeepDreamProject(fixture.root, "git", "alpha");
		await addDeepDreamEntry(dir, "cn.md", { meta: { name: "中文条目" }, body: "中文" });
		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
		const entry = corpus.entriesById.get("P001-E001");
		// 收集器分配的 ID 是契约的一部分：拿不到就是夹具坏了，按失败报出来
		if (!entry) throw new Error("expected the collected corpus to contain P001-E001");

		const entryShape = { id: entry.id, file: entry.file, meta: entry.meta, body: entry.body };

		expect(entry.body).toBe("中文");
		expect(deepDreamEntryBytes(entry)).toBe(Buffer.byteLength(JSON.stringify(entryShape, null, 2), "utf8"));
	});
});
