import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 只替换 rename（原子发布里唯一可能「半途失败」的一步），其余 fs 能力用真实实现。
// 与 memory-store-retry.test.ts / snapshot-retry.test.ts 同一套局部 mock 手法：
// 报告保留语义必须在**真盘**上验证，只有 errno 由用例注入。
const hoisted = vi.hoisted(() => ({
	rename: vi.fn(),
	writeFile: vi.fn(),
	real: {} as {
		rename: (...args: never[]) => Promise<unknown>;
		writeFile: (...args: never[]) => Promise<unknown>;
	},
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	hoisted.real.rename = actual.rename as never;
	hoisted.real.writeFile = actual.writeFile as never;
	hoisted.rename.mockImplementation(actual.rename);
	hoisted.writeFile.mockImplementation(actual.writeFile);
	return { ...actual, rename: hoisted.rename, writeFile: hoisted.writeFile };
});

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DeepDreamCandidate } from "../src/deep-dream/candidates.js";
import { collectDeepDreamCorpus, type DeepDreamCorpus } from "../src/deep-dream/corpus.js";
import {
	type DeepDreamReportStats,
	deepDreamPaths,
	renderDeepDreamReport,
	writeDeepDreamReportAtomic,
} from "../src/deep-dream/report.js";
import {
	addDeepDreamEntry,
	addDeepDreamProject,
	createDeepDreamFixture,
	type DeepDreamFixture,
} from "./helpers/deep-dream.js";

/**
 * 报告渲染与原子发布的用例。
 *
 * 语料一律来自真实临时目录里的真实 entry：报告里的项目数、entry 数与来源引用必须可回查，
 * 手写的假语料会把「报告引用了不存在的来源」这类要拦的错测成装饰。
 */

const BUDGET = 240_000;
const STAMP = "2026-12-01T10:11:12.000Z";
const FENCE4 = "````";

let fixture: DeepDreamFixture;

beforeEach(async () => {
	fixture = await createDeepDreamFixture();
	hoisted.rename.mockClear().mockImplementation(hoisted.real.rename);
	hoisted.writeFile.mockClear().mockImplementation(hoisted.real.writeFile);
});

afterEach(async () => {
	await fixture.cleanup();
});

const transient = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

/**
 * 让 rename 的前 `times` 次调用以 `code` 失败，之后原样交给真实实现。
 * 不用 `mockImplementationOnce`：没有重试时残留的 once 队列会串到后面的用例里。
 */
function failRename(times: number, code: string): void {
	let left = times;
	hoisted.rename.mockImplementation((...args: never[]) => {
		if (left-- > 0) return Promise.reject(transient(code));
		return hoisted.real.rename(...args);
	});
}

/** 建 `projectCount` 个 git 项目，每个 `entriesPerProject` 条 entry；ID 由真实收集器分配。 */
async function buildCorpus(projectCount: number, entriesPerProject = 1): Promise<DeepDreamCorpus> {
	for (let project = 0; project < projectCount; project += 1) {
		const dir = await addDeepDreamProject(fixture.root, "git", `project-${project}`);
		for (let entry = 0; entry < entriesPerProject; entry += 1) {
			await addDeepDreamEntry(dir, `entry-${entry}.md`, {
				body: `RAW-BODY-MARKER-${project}-${entry} 的原始正文。`,
			});
		}
	}
	return collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
}

/** 一条通过解析与闸门之后的候选；用例只覆盖自己关心的字段。 */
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

function stats(overrides: Partial<DeepDreamReportStats> = {}): DeepDreamReportStats {
	return { drafted: 0, reviewKept: 0, rejectedByReview: 0, rejectedByGate: 0, ...overrides };
}

/** 全量模式：语料没超预算，报告头部与压缩无关。 */
const FULL = { kind: "full" } as const;

/** 压缩模式：测得的语料 3,456,789 字节，预算取默认的 2097152。 */
const DISTILLED = {
	kind: "distilled",
	corpusBytes: 3_456_789,
	maxCorpusBytes: 2_097_152,
	distilledIds: ["P002-E001"],
	summaryOnlyIds: [],
} as const;

describe("deepDreamPaths", () => {
	it("keeps the report and debug sessions under <root>/deep-dream", () => {
		const paths = deepDreamPaths(fixture.root);
		expect(paths).toEqual({
			dir: join(fixture.root, "deep-dream"),
			report: join(fixture.root, "deep-dream", "CANDIDATES.md"),
			sessions: join(fixture.root, "deep-dream", "sessions"),
		});
	});
});

describe("renderDeepDreamReport", () => {
	it("states the ISO time, the real counts, complete coverage and all four stats", async () => {
		const corpus = await buildCorpus(3, 2);
		const report = renderDeepDreamReport({
			generatedAt: STAMP,
			corpus,
			candidates: [candidate()],
			stats: stats({ drafted: 5, reviewKept: 2, rejectedByReview: 2, rejectedByGate: 1 }),
			mode: FULL,
		});

		expect(report).toContain("# Deep Dream Candidates");
		expect(report).toContain(`Generated: ${STAMP}`);
		// 实际数量（3 个非空项目 / 6 条 entry）与完整覆盖说明都来自语料本身。
		expect(report).toMatch(/Analysed 3 non-empty projects and 6 memory entries with complete coverage/);
		expect(report).toContain("nothing was sampled, skipped, or truncated");
		expect(report).toContain("- Drafted: 5");
		expect(report).toContain("- Kept after review: 2");
		expect(report).toContain("- Rejected by review: 2");
		expect(report).toContain("- Rejected by the evidence gate: 1");
	});

	it("renders each candidate with a copy-ready rule block, kind, rationale and real sources", async () => {
		const corpus = await buildCorpus(3, 1);
		const first = candidate({
			id: "C01",
			evidence: ["P001-E001", "P002-E001", "P003-E001"],
		});
		const second = candidate({
			id: "C02",
			title: "先读后改",
			rule: "改动共享文件之前先读一遍当前内容。",
			kind: "discipline",
			rationale: "两个项目都记录了并发改动造成的返工。",
			evidence: ["P001-E001", "P002-E001", "P003-E001"],
		});
		const report = renderDeepDreamReport({
			generatedAt: STAMP,
			corpus,
			candidates: [first, second],
			stats: stats({ drafted: 2, reviewKept: 2 }),
			mode: FULL,
		});

		// 复制块只含规则本身：没有项目路径、没有证据列表，可直接粘进全局规则。
		expect(report).toContain(["```", first.rule, "```"].join("\n"));
		expect(report).toContain("### C01 — 统一提交信息风格");
		expect(report).toContain("- Kind: convention");
		expect(report).toContain(`- Rationale: ${first.rationale}`);
		expect(report).toContain("Cited evidence covers 3 projects:");
		for (const id of first.evidence) expect(report).toContain(id);
		expect(report).toContain("git/project-0");
		expect(report).toContain("entry-0.md");

		expect(report).toContain(["```", second.rule, "```"].join("\n"));
		expect(report).toContain("### C02 — 先读后改");
		expect(report).toContain("- Kind: discipline");
		expect(report).toContain(`- Rationale: ${second.rationale}`);

		// 不复制原始记忆正文：报告是汇总，不是记忆的第二份副本。
		expect(report).not.toContain("RAW-BODY-MARKER");
	});

	it("is deterministic for the same input", async () => {
		const corpus = await buildCorpus(2, 1);
		const input = {
			generatedAt: STAMP,
			corpus,
			candidates: [candidate()],
			stats: stats({ drafted: 1, reviewKept: 1 }),
			mode: FULL,
		};
		expect(renderDeepDreamReport(input)).toBe(renderDeepDreamReport(input));
	});

	it("says no candidate reached the evidence threshold without pretending the run did not happen", async () => {
		const corpus = await buildCorpus(3, 1);
		const report = renderDeepDreamReport({
			generatedAt: STAMP,
			corpus,
			candidates: [],
			stats: stats({ drafted: 4, reviewKept: 0, rejectedByReview: 3, rejectedByGate: 1 }),
			mode: FULL,
		});

		expect(report).toContain("No candidate reached the cross-project evidence threshold");
		expect(report).toContain("- Drafted: 4");
		expect(report).not.toContain("did not run");
		expect(report).not.toContain("No model was called");
	});

	it("explains the insufficient-project case instead of claiming an empty analysis", async () => {
		const corpus = await buildCorpus(1, 1);
		const report = renderDeepDreamReport({
			generatedAt: STAMP,
			corpus,
			candidates: [],
			stats: stats(),
			mode: FULL,
		});

		expect(report).toContain(`Generated: ${STAMP}`);
		expect(report).toMatch(/this memory root has 1 non-empty project and 1 memory entry/);
		expect(report).toContain("cross-project patterns need at least 2 projects");
		expect(report).toContain("No model was called");
		// 没有分析就没有覆盖率声明，也不该复用「零候选」那句话。
		expect(report).not.toContain("complete coverage");
		expect(report).not.toContain("No candidate reached the cross-project evidence threshold");
		expect(report).not.toContain("## Candidates");
	});

	it("lengthens the fence when a rule itself contains triple backticks", async () => {
		const corpus = await buildCorpus(2, 1);
		const rule = "示例用 ```json 代码块说明结构，规则本身照抄。";
		const report = renderDeepDreamReport({
			generatedAt: STAMP,
			corpus,
			candidates: [candidate({ rule })],
			stats: stats({ drafted: 1, reviewKept: 1 }),
			mode: FULL,
		});

		// 规则自带的三连反引号不能当成围栏：它所在块的上下两行都必须是更长的围栏。
		const lines = report.split("\n");
		const ruleLine = lines.indexOf(rule);
		expect(ruleLine).toBeGreaterThan(0);
		expect(lines[ruleLine - 1]).toBe(FENCE4);
		expect(lines[ruleLine + 1]).toBe(FENCE4);

		// 围栏必须成对且等长：被规则里的反引号提前关掉，复制块就漏了后半段。
		const fences = lines.filter((line) => /^`{3,}$/.test(line));
		expect(fences.length).toBeGreaterThan(0);
		expect(fences.length % 2).toBe(0);
		for (let i = 0; i < fences.length; i += 2) expect(fences[i + 1]).toBe(fences[i]);
	});

	it("collapses newlines in title, kind, rationale and generatedAt so they cannot forge report structure", async () => {
		const corpus = await buildCorpus(2, 1);
		const forged = candidate({
			id: "C01",
			title: "x\n### C02 — 伪造",
			kind: "convention",
			// 理由里藏一个裸围栏：归并后它只能待在自己那一行里，不能开出第二个代码块。
			rationale: "前半句\r\n```\r### C03 — 伪造\n- Cited evidence covers 9 projects: 伪造",
		});
		const report = renderDeepDreamReport({
			generatedAt: `${STAMP}\n\n## 伪造的时间段`,
			corpus,
			candidates: [forged],
			stats: stats({ drafted: 1, reviewKept: 1 }),
			mode: FULL,
		});

		// 字段里的换行不能变出新标题、新来源行或新的顶层段落。
		// 断言必须按行锚定：归并成空格后 `### C02` 仍作为同一行的文本存在，
		// 但它再也不能占据行的开头，也就成不了 Markdown 的标题行。
		expect(report).not.toMatch(/^### C02/m);
		expect(report).not.toMatch(/^### C03/m);
		expect(report.split("\n").filter((line) => /^#{2,3} /.test(line))).toEqual([
			"## Candidates",
			"### C01 — x ### C02 — 伪造",
		]);
		expect(report.split("\n").filter((line) => line.startsWith("### "))).toEqual(["### C01 — x ### C02 — 伪造"]);
		expect(report).toContain(
			"- Rationale: 前半句 ``` ### C03 — 伪造 - Cited evidence covers 9 projects: 伪造",
		);
		expect(report).toContain(`Generated: ${STAMP}  ## 伪造的时间段`);
		// 围栏行只剩规则块自己的那一对：字段里的反引号没有另开一个代码块。
		const fences = report.split("\n").filter((line) => /^`{3,}$/.test(line));
		expect(fences).toEqual(["```", "```"]);
		// 规则不经归并，它在围栏内换行也仍是逐字原文。
		expect(report).toContain("- Cited evidence covers 2 projects:");
	});

	it("refuses to cite an entry ID that is not in the corpus", async () => {
		const corpus = await buildCorpus(2, 1);
		expect(() =>
			renderDeepDreamReport({
				generatedAt: STAMP,
				corpus,
				candidates: [candidate({ evidence: ["P999-E001"] })],
				stats: stats({ drafted: 1, reviewKept: 1 }),
				mode: FULL,
			}),
		).toThrow(/P999-E001/);
	});
});

describe("renderDeepDreamReport analysis mode", () => {
	it("states the measured corpus size against the budget and the real split when the run was distilled", async () => {
		const corpus = await buildCorpus(3, 1);
		const report = renderDeepDreamReport({
			generatedAt: STAMP,
			corpus,
			candidates: [candidate({ evidence: ["P001-E001", "P002-E001"] })],
			stats: stats({ drafted: 1, reviewKept: 1 }),
			mode: DISTILLED,
		});

		// 头部逐字：测得的语料字节带千分位，预算是用户配置的原值（不重新排版）。
		expect(report).toContain(
			"Analysed 3 non-empty projects and 3 memory entries. The full corpus (3,456,789 bytes) exceeded the 2097152-byte budget, so this run used distilled mode: every entry was read; the 1 largest entry was represented during analysis by model-written summaries and the other 2 were included in full. Nothing was sampled or skipped. Every cited entry was checked against its full text.",
		);
		// 「全部以全文形式参与分析」在压缩模式下不成立，那句话不能留着。
		expect(report).not.toContain("complete coverage");
		expect(report).not.toContain("included in full; nothing was sampled");

		// 被压缩的 entry 按 ID 与文件名列出，供用户判断要不要拆分它们。
		const lines = report.split("\n");
		const heading = lines.indexOf("## Distilled entries");
		expect(heading).toBeGreaterThan(lines.indexOf("## Candidates"));
		expect(lines.slice(heading + 2)).toEqual(["- `P002-E001` — entry-0.md", ""]);
	});

	it("agrees in number with the distilled count and with the rest", async () => {
		const corpus = await buildCorpus(3, 1);
		const report = renderDeepDreamReport({
			generatedAt: STAMP,
			corpus,
			candidates: [candidate()],
			stats: stats({ drafted: 1, reviewKept: 1 }),
			mode: { ...DISTILLED, distilledIds: ["P001-E001", "P003-E001"] },
		});

		expect(report).toContain(
			"the 2 largest entries were represented during analysis by model-written summaries and the other 1 was included in full.",
		);
	});

	it("lists the entries the review saw only as summaries right after the header", async () => {
		const corpus = await buildCorpus(3, 1);
		const render = (summaryOnlyIds: readonly string[]): string =>
			renderDeepDreamReport({
				generatedAt: STAMP,
				corpus,
				candidates: [candidate()],
				stats: stats({ drafted: 1, reviewKept: 1 }),
				mode: { ...DISTILLED, summaryOnlyIds },
			});

		const lines = render(["P002-E001", "P001-E001"]).split("\n");
		const header = lines.findIndex((line) => line.startsWith("Analysed "));
		expect(lines[header + 1]).toBe("");
		expect(lines[header + 2]).toBe("The review saw these cited entries as summaries only: P002-E001, P001-E001.");
		expect(lines[header + 3]).toBe("");
		// 没有被只以表述呈现的被引用 entry 时，这一行整行不出现。
		expect(render([])).not.toContain("summaries only");
	});

	it("lists the distilled entries in corpus order after the candidates section, even with no candidates", async () => {
		const corpus = await buildCorpus(3, 1);
		const report = renderDeepDreamReport({
			generatedAt: STAMP,
			corpus,
			candidates: [],
			stats: stats({ drafted: 2, reviewKept: 0, rejectedByReview: 2 }),
			// 传进来的顺序与语料顺序相反：小节按语料顺序排，不受调用方数组顺序影响。
			mode: { ...DISTILLED, distilledIds: ["P003-E001", "P001-E001"] },
		});

		const lines = report.split("\n");
		const nothing = lines.indexOf(
			"No candidate reached the cross-project evidence threshold; there is nothing to copy.",
		);
		const heading = lines.indexOf("## Distilled entries");
		expect(nothing).toBeGreaterThan(0);
		expect(heading).toBeGreaterThan(nothing);
		expect(lines.slice(heading + 2)).toEqual(["- `P001-E001` — entry-0.md", "- `P003-E001` — entry-0.md", ""]);
	});

	it("never mentions distillation in full mode", async () => {
		const corpus = await buildCorpus(3, 1);
		for (const candidates of [[candidate()], []]) {
			const report = renderDeepDreamReport({
				generatedAt: STAMP,
				corpus,
				candidates,
				stats: stats({ drafted: 1, reviewKept: 1 }),
				mode: FULL,
			});
			expect(report.toLowerCase()).not.toContain("distilled");
		}
	});

	it("leaves the insufficient-project report identical whatever the mode is", async () => {
		const corpus = await buildCorpus(1, 1);
		const input = { generatedAt: STAMP, corpus, candidates: [], stats: stats() };
		expect(renderDeepDreamReport({ ...input, mode: DISTILLED })).toBe(
			renderDeepDreamReport({ ...input, mode: FULL }),
		);
	});

	it("refuses to list a distilled entry ID that is not in the corpus", async () => {
		const corpus = await buildCorpus(2, 1);
		expect(() =>
			renderDeepDreamReport({
				generatedAt: STAMP,
				corpus,
				candidates: [candidate()],
				stats: stats({ drafted: 1, reviewKept: 1 }),
				mode: { ...DISTILLED, distilledIds: ["P999-E001"] },
			}),
		).toThrow(/P999-E001/);
	});
});

describe("writeDeepDreamReportAtomic", () => {
	const OLD = "# old report\n上一份候选。\n";
	const NEW = "# new report\n完整的新候选。\n";

	it("replaces the report in place and leaves exactly that file behind", async () => {
		const paths = deepDreamPaths(fixture.root);
		await mkdir(paths.dir, { recursive: true });
		await writeFile(paths.report, OLD, "utf8");

		await writeDeepDreamReportAtomic(paths.report, NEW);

		expect(await readFile(paths.report, "utf8")).toBe(NEW);
		expect(await readdir(paths.dir)).toEqual(["CANDIDATES.md"]);
		// 临时文件必须与目标同目录：跨目录 rename 会退化成复制并暴露半成品窗口。
		const [temp, target] = hoisted.rename.mock.calls[0] as [string, string];
		expect(dirname(temp)).toBe(paths.dir);
		expect(target).toBe(paths.report);
	});

	it("keeps the previous bytes and removes only its own temp file when rename fails", async () => {
		const paths = deepDreamPaths(fixture.root);
		await mkdir(paths.dir, { recursive: true });
		await writeFile(paths.report, OLD, "utf8");
		// 外来的 `.tmp` 不是本次运行造的：实现也不许动它（「只清自有 temp」不是「清掉所有 tmp」）。
		const foreign = join(paths.dir, "CANDIDATES.md.foreign.tmp");
		await writeFile(foreign, "FOREIGN-TEMP\n", "utf8");
		failRename(1, "EIO");

		await expect(writeDeepDreamReportAtomic(paths.report, NEW)).rejects.toThrow(/EIO/);

		expect(await readFile(paths.report, "utf8")).toBe(OLD);
		// 外来 temp 原样留着，本次 UUID temp 被清掉 —— 只剩它自己造的那一个被删除。
		expect(await readFile(foreign, "utf8")).toBe("FOREIGN-TEMP\n");
		expect((await readdir(paths.dir)).sort()).toEqual(["CANDIDATES.md", "CANDIDATES.md.foreign.tmp"]);
	});

	it("cancels after the temp write and before rename, preserving old and foreign bytes", async () => {
		const paths = deepDreamPaths(fixture.root);
		await mkdir(paths.dir, { recursive: true });
		await writeFile(paths.report, OLD, "utf8");
		const foreign = join(paths.dir, "CANDIDATES.md.foreign.tmp");
		await writeFile(foreign, "FOREIGN-TEMP\n", "utf8");
		const controller = new AbortController();
		const reason = new Error("cancelled in the temp-write/rename window");
		// 真实临时文件已经完整落盘后才取消：这个窗口不靠定时器或模型 resolve 的时序。
		hoisted.writeFile.mockImplementation(async (...args: never[]) => {
			await hoisted.real.writeFile(...args);
			controller.abort(reason);
		});

		await expect(writeDeepDreamReportAtomic(paths.report, NEW, controller.signal)).rejects.toBe(reason);

		expect(hoisted.rename).not.toHaveBeenCalled();
		expect(await readFile(paths.report, "utf8")).toBe(OLD);
		expect(await readFile(foreign, "utf8")).toBe("FOREIGN-TEMP\n");
		expect((await readdir(paths.dir)).sort()).toEqual(["CANDIDATES.md", "CANDIDATES.md.foreign.tmp"]);
	});

	it("checks cancellation again before retrying a transient rename failure", async () => {
		const paths = deepDreamPaths(fixture.root);
		await mkdir(paths.dir, { recursive: true });
		await writeFile(paths.report, OLD, "utf8");
		const controller = new AbortController();
		const reason = new Error("cancelled before the rename retry");
		let attempts = 0;
		hoisted.rename.mockImplementation((...args: never[]) => {
			attempts += 1;
			if (attempts === 1) {
				controller.abort(reason);
				return Promise.reject(transient("EBUSY"));
			}
			return hoisted.real.rename(...args);
		});

		await expect(writeDeepDreamReportAtomic(paths.report, NEW, controller.signal)).rejects.toBe(reason);

		expect(attempts).toBe(1);
		expect(await readFile(paths.report, "utf8")).toBe(OLD);
		expect(await readdir(paths.dir)).toEqual(["CANDIDATES.md"]);
	});

	it("retries a transient rename failure and publishes the new report", async () => {
		const paths = deepDreamPaths(fixture.root);
		failRename(1, "EBUSY");

		await writeDeepDreamReportAtomic(paths.report, NEW);

		expect(await readFile(paths.report, "utf8")).toBe(NEW);
		expect(await readdir(paths.dir)).toEqual(["CANDIDATES.md"]);
	});
});
