import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEEP_DREAM_MAX_CANDIDATES,
	type DeepDreamCandidate,
	type DeepDreamKind,
	gateDeepDreamCandidates,
	parseDeepDreamCandidates,
} from "../src/deep-dream/candidates.js";
import { collectDeepDreamCorpus, type DeepDreamCorpus } from "../src/deep-dream/corpus.js";
import {
	addDeepDreamEntry,
	addDeepDreamProject,
	createDeepDreamFixture,
	type DeepDreamFixture,
} from "./helpers/deep-dream.js";

/**
 * 解析与证据闸门的用例。
 *
 * 语料一律来自真实临时目录 + 真实 entry 文件（`collectDeepDreamCorpus`），因为闸门要拿
 * `entriesById` 反查项目归属：手写一个假 Map 会把「同一项目多条证据」「虚构 ID」这两条
 * 真正要拦的错都测成装饰。
 */

const BUDGET = 240_000;

let fixture: DeepDreamFixture;

beforeEach(async () => {
	fixture = await createDeepDreamFixture();
});

afterEach(async () => {
	await fixture.cleanup();
});

/** 建 `projectCount` 个 git 项目，每个 `entriesPerProject` 条 entry；ID 由收集器分配。 */
async function buildCorpus(projectCount: number, entriesPerProject = 1): Promise<DeepDreamCorpus> {
	for (let project = 0; project < projectCount; project += 1) {
		const dir = await addDeepDreamProject(fixture.root, "git", `project-${project}`);
		for (let entry = 0; entry < entriesPerProject; entry += 1) {
			await addDeepDreamEntry(dir, `entry-${entry}.md`, { body: `项目 ${project} 的第 ${entry} 条经验。` });
		}
	}
	return collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
}

/** 前 `projectCount` 个项目各自第一条 entry 的 ID —— 「每个项目一条代表性证据」。 */
function supportOf(corpus: DeepDreamCorpus, projectCount: number): string[] {
	return corpus.projects.slice(0, projectCount).map((project) => project.entries[0].id);
}

/** 一条合法候选；用例只覆盖自己关心的字段。 */
function candidate(overrides: Partial<DeepDreamCandidate> = {}): DeepDreamCandidate {
	return {
		id: "C01",
		title: "统一提交信息风格",
		rule: "提交信息以简洁的动作描述开头。",
		kind: "convention",
		rationale: "多个项目都记录了这条约定，且与具体仓库无关。",
		evidence: ["P001-E001", "P002-E001"],
		...overrides,
	};
}

function payload(candidates: unknown[]): string {
	return JSON.stringify({ candidates });
}

describe("parseDeepDreamCandidates: accepted encodings", () => {
	it("parses raw JSON and keeps exactly the six contract fields", () => {
		const valid = candidate();
		// 模型常会自报支持数；那个数字不被采信，也不进入结果对象。
		const { candidates, invalid } = parseDeepDreamCandidates(
			JSON.stringify({ candidates: [{ ...valid, support: 9, projects: 3 }] }),
		);

		expect(invalid).toBe(0);
		expect(candidates).toEqual([valid]);
		expect(Object.keys(candidates[0]).sort()).toEqual([
			"evidence",
			"id",
			"kind",
			"rationale",
			"rule",
			"title",
		]);
	});

	it("parses a single ```json code fence with whitespace around it", () => {
		const valid = candidate();
		const text = ["", "", "```json", JSON.stringify({ candidates: [valid] }, null, 2), "```", "", ""].join("\n");

		expect(parseDeepDreamCandidates(text)).toEqual({ candidates: [valid], invalid: 0 });
	});

	it("accepts an empty candidate list", () => {
		expect(parseDeepDreamCandidates(payload([]))).toEqual({ candidates: [], invalid: 0 });
	});
});

describe("parseDeepDreamCandidates: whole-round failures", () => {
	const valid = candidate();
	const json = JSON.stringify({ candidates: [valid] }, null, 2);

	it("rejects prose before or after the JSON", () => {
		for (const text of [`Here are the candidates:\n${json}`, `${json}\nLet me know if you need more.`, "done"]) {
			expect(() => parseDeepDreamCandidates(text)).toThrow(/not valid JSON/);
		}
	});

	it("rejects prose around a fenced block, a bare fence, and two fenced blocks", () => {
		for (const text of [
			`Here you go:\n\`\`\`json\n${json}\n\`\`\``,
			`\`\`\`\n${json}\n\`\`\``,
			`\`\`\`json\n${json}\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``,
		]) {
			// 两种拒绝路径都算整轮失败：语言标记不对走 fenced-block 分支，两段代码块被当成
			// 一整段非 JSON 内容。
			expect(() => parseDeepDreamCandidates(text)).toThrow(/not valid JSON|fenced block/);
		}
	});

	it("rejects a malformed top-level shape", () => {
		for (const text of ["[]", "{}", '{"candidates":{}}', '{"candidates":null}', '{"candidates":"C01"}', "null", "3"]) {
			expect(() => parseDeepDreamCandidates(text)).toThrow(/candidates/);
		}
	});

	it("rejects more than 8 candidates as a whole-round error, before per-candidate checks", () => {
		// 第 9 个是重复 ID：它在单条层面本可被跳过，但数量超限必须整轮失败。
		const nine = [...Array.from({ length: DEEP_DREAM_MAX_CANDIDATES }, (_, index) => candidate({ id: idAt(index) })), candidate()];
		expect(() => parseDeepDreamCandidates(payload(nine))).toThrow(/9 candidates.*8/);
	});

	it("accepts exactly 8 candidates", () => {
		const eight = Array.from({ length: DEEP_DREAM_MAX_CANDIDATES }, (_, index) => candidate({ id: idAt(index) }));
		expect(parseDeepDreamCandidates(payload(eight))).toEqual({ candidates: eight, invalid: 0 });
	});
});

/** `C01`…`C08`：合法 ID 集合与上限是同一个常量。 */
function idAt(index: number): string {
	return `C${String(index + 1).padStart(2, "0")}`;
}

describe("parseDeepDreamCandidates: per-candidate skips", () => {
	it("skips non-objects and ids outside C01…C08", () => {
		const invalid: unknown[] = [
			null,
			"candidate",
			42,
			[],
			candidate({ id: "C00" }),
			candidate({ id: "C09" }),
			candidate({ id: "c01" }),
			candidate({ id: "C1" }),
			candidate({ id: "C010" }),
			candidate({ id: "" }),
		];
		for (const raw of invalid) {
			const parsed = parseDeepDreamCandidates(payload([raw, candidate()]));

			expect(parsed.invalid).toBe(1);
			expect(parsed.candidates).toEqual([candidate()]);
		}
	});

	it("skips duplicate ids after the first occurrence", () => {
		const first = candidate({ id: "C01" });
		const duplicate = candidate({ id: "C01", title: "同 ID 的第二条" });
		const parsed = parseDeepDreamCandidates(payload([first, duplicate]));

		expect(parsed.invalid).toBe(1);
		expect(parsed.candidates).toEqual([first]);
	});

	it("skips kinds outside the four exact values", () => {
		const invalid: unknown[] = [
			candidate({ kind: "habit" as DeepDreamKind }),
			candidate({ kind: "Experience" as DeepDreamKind }),
			candidate({ kind: "" as DeepDreamKind }),
			{ ...candidate(), kind: null },
			{ ...candidate(), kind: 7 },
		];
		const { kind: _kind, ...withoutKind } = candidate();
		for (const raw of [...invalid, withoutKind]) {
			const parsed = parseDeepDreamCandidates(payload([raw, candidate()]));

			expect(parsed.invalid).toBe(1);
			expect(parsed.candidates).toEqual([candidate()]);
		}
	});

	it("skips empty, blank and overlong text fields instead of truncating them", () => {
		const cases: unknown[] = [
			candidate({ title: "" }),
			candidate({ title: "   " }),
			candidate({ title: "a".repeat(101) }),
			candidate({ rule: "" }),
			candidate({ rule: "a".repeat(1201) }),
			candidate({ rationale: "" }),
			candidate({ rationale: "a".repeat(601) }),
			{ ...candidate(), title: 42 },
			{ ...candidate(), rule: null },
			{ ...candidate(), rationale: undefined },
		];
		for (const raw of cases) {
			const parsed = parseDeepDreamCandidates(payload([raw, candidate()]));

			expect(parsed.invalid).toBe(1);
			expect(parsed.candidates).toEqual([candidate()]);
		}
	});

	it("measures field limits in UTF-16 code units", () => {
		// 一个 astral 字符占 2 个 code unit：50 个刚好 100，51 个就是 102。
		const atLimit = candidate({ title: "😀".repeat(50) });
		const overLimit = candidate({ id: "C02", title: "😀".repeat(51) });
		const parsed = parseDeepDreamCandidates(payload([atLimit, overLimit]));

		expect(parsed.invalid).toBe(1);
		expect(parsed.candidates).toEqual([atLimit]);
	});

	it("accepts the exact field limits", () => {
		const atLimit = candidate({
			title: "a".repeat(100),
			rule: "a".repeat(1200),
			rationale: "a".repeat(600),
		});
		expect(parseDeepDreamCandidates(payload([atLimit]))).toEqual({ candidates: [atLimit], invalid: 0 });
	});

	it("skips empty, oversized and ill-typed evidence arrays", () => {
		const cases: unknown[] = [
			candidate({ evidence: [] }),
			candidate({ evidence: ["P001-E001", "P002-E001", "P003-E001", "P004-E001", "P005-E001", "P006-E001"] }),
			{ ...candidate(), evidence: "P001-E001" },
			{ ...candidate(), evidence: null },
			candidate({ evidence: ["P001-E001", ""] }),
			candidate({ evidence: ["P001-E001", "   "] }),
			{ ...candidate(), evidence: ["P001-E001", 3] },
			{ ...candidate(), evidence: [null] },
		];
		for (const raw of cases) {
			const parsed = parseDeepDreamCandidates(payload([raw]));

			expect(parsed.invalid).toBe(1);
			expect(parsed.candidates).toEqual([]);
		}
		// 5 条证据在解析层是允许的；项目数是否够由闸门判断。
		const five = candidate({ evidence: ["P001-E001", "P002-E001", "P003-E001", "P004-E001", "P005-E001"] });
		expect(parseDeepDreamCandidates(payload([five]))).toEqual({ candidates: [five], invalid: 0 });
	});

	it("keeps valid siblings and counts every skipped candidate", () => {
		const raws = [
			candidate({ evidence: [] }),
			candidate({ id: "C07", kind: "habit" as DeepDreamKind }),
			candidate({ id: "C03" }),
			null,
			candidate({ id: "C04", title: "b".repeat(101) }),
		];
		const parsed = parseDeepDreamCandidates(payload(raws));

		expect(parsed.invalid).toBe(4);
		expect(parsed.candidates).toEqual([candidate({ id: "C03" })]);
	});
});

describe("gateDeepDreamCandidates: project support", () => {
	it("keeps a 2/2 candidate when the corpus has exactly two projects", async () => {
		const corpus = await buildCorpus(2);
		const kept = candidate({ evidence: supportOf(corpus, 2) });

		expect(gateDeepDreamCandidates([kept], corpus)).toEqual({ candidates: [kept], dropped: 0 });
	});

	it("drops a 1/2 candidate when the corpus has exactly two projects", async () => {
		const corpus = await buildCorpus(2);
		const thin = candidate({ evidence: supportOf(corpus, 1) });

		expect(gateDeepDreamCandidates([thin], corpus)).toEqual({ candidates: [], dropped: 1 });
	});

	it("requires three distinct projects as soon as the corpus has three", async () => {
		const corpus = await buildCorpus(3);
		const twoOfThree = candidate({ evidence: supportOf(corpus, 2) });
		const threeOfThree = candidate({ id: "C02", evidence: supportOf(corpus, 3) });

		expect(gateDeepDreamCandidates([twoOfThree, threeOfThree], corpus)).toEqual({
			candidates: [threeOfThree],
			dropped: 1,
		});
	});

	it("keeps three distinct supports in a larger corpus", async () => {
		const corpus = await buildCorpus(5);
		const kept = candidate({ evidence: supportOf(corpus, 3) });

		expect(gateDeepDreamCandidates([kept], corpus)).toEqual({ candidates: [kept], dropped: 0 });
	});

	it("drops every candidate when fewer than two projects exist", async () => {
		const corpus = await buildCorpus(1);
		const only = candidate({ evidence: supportOf(corpus, 1) });

		expect(gateDeepDreamCandidates([only], corpus)).toEqual({ candidates: [], dropped: 1 });
	});
});

describe("gateDeepDreamCandidates: evidence authenticity", () => {
	it("drops fabricated evidence ids", async () => {
		const corpus = await buildCorpus(2);
		const [first] = supportOf(corpus, 2);
		const fabricated = candidate({ evidence: [first, "P002-E999"] });
		const unknownProject = candidate({ id: "C02", evidence: [first, "P999-E001"] });
		const realIdOnly = candidate({ id: "C03", evidence: [first] });

		expect(gateDeepDreamCandidates([fabricated, unknownProject, realIdOnly], corpus)).toEqual({
			candidates: [],
			dropped: 3,
		});
	});

	it("drops candidates that cite the same project more than once", async () => {
		const corpus = await buildCorpus(3, 2);
		const entries = (projectIndex: number, entryIndex: number) => corpus.projects[projectIndex].entries[entryIndex].id;
		const twins = candidate({
			evidence: [entries(0, 0), entries(0, 1), entries(1, 0), entries(2, 0)],
		});
		const repeated = candidate({ id: "C02", evidence: [entries(0, 0), entries(0, 0), entries(1, 0)] });

		expect(gateDeepDreamCandidates([twins, repeated], corpus)).toEqual({ candidates: [], dropped: 2 });
	});

	it("drops evidence beyond five entries even when the projects are distinct", async () => {
		const corpus = await buildCorpus(6);
		const oversized = candidate({ evidence: supportOf(corpus, 6) });

		expect(gateDeepDreamCandidates([oversized], corpus)).toEqual({ candidates: [], dropped: 1 });
	});

	it("ignores a model-claimed support count", async () => {
		const corpus = await buildCorpus(3);
		const claimed = Object.assign(candidate({ evidence: supportOf(corpus, 1) }), { support: 3, projects: 3 });

		expect(gateDeepDreamCandidates([claimed], corpus)).toEqual({ candidates: [], dropped: 1 });
	});
});

describe("gateDeepDreamCandidates: reviewer restrictions and siblings", () => {
	it("rejects ids the reviewer added on top of the first-round draft", async () => {
		const corpus = await buildCorpus(2);
		const evidence = supportOf(corpus, 2);
		const drafted = candidate({ id: "C01", evidence });
		const added = candidate({ id: "C02", evidence });

		expect(gateDeepDreamCandidates([drafted, added], corpus, { draftIds: new Set(["C01"]) })).toEqual({
			candidates: [drafted],
			dropped: 1,
		});
	});

	it("rejects candidates citing entries the review saw only as summaries", async () => {
		// 三条证据分别来自三个项目，本身足以通过门槛；只有中间那条是审核轮看到的摘要。
		const corpus = await buildCorpus(3);
		const evidence = supportOf(corpus, 3);
		const citesSummary = candidate({ evidence });
		const draftIds = new Set(["C01"]);

		const summarized = { draftIds, summaryOnlyIds: new Set([evidence[1]]) };
		expect(gateDeepDreamCandidates([citesSummary], corpus, summarized)).toEqual({ candidates: [], dropped: 1 });
		expect(gateDeepDreamCandidates([citesSummary], corpus, { draftIds, summaryOnlyIds: new Set() })).toEqual({
			candidates: [citesSummary],
			dropped: 0,
		});
	});

	it("keeps a valid candidate when its sibling is dropped", async () => {
		const corpus = await buildCorpus(3);
		const bad = candidate({ evidence: supportOf(corpus, 2) });
		const good = candidate({ id: "C02", evidence: supportOf(corpus, 3) });

		expect(gateDeepDreamCandidates([bad, good], corpus)).toEqual({ candidates: [good], dropped: 1 });
	});

	it("returns an empty result for an empty candidate list", async () => {
		const corpus = await buildCorpus(2);

		expect(gateDeepDreamCandidates([], corpus)).toEqual({ candidates: [], dropped: 0 });
	});

	it("preserves the input order of surviving candidates", async () => {
		const corpus = await buildCorpus(3);
		const evidence = supportOf(corpus, 3);
		const third = candidate({ id: "C03", evidence });
		const first = candidate({ id: "C01", evidence });

		expect(gateDeepDreamCandidates([third, first], corpus).candidates.map((entry) => entry.id)).toEqual(["C03", "C01"]);
	});
});
