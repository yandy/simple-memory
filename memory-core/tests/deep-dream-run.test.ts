import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_CONFIG,
	type DeepDreamContext,
	type DeepDreamProgress,
	type DeepDreamResult,
	type HeadlessAgentPort,
	type HeadlessOutcome,
	type HeadlessRunRequest,
	type IncompleteOutcome,
	type MemoryConfig,
	runDeepDream,
} from "../src/index.js";
import type { DeepDreamCandidate } from "../src/deep-dream/candidates.js";
import { collectDeepDreamCorpus } from "../src/deep-dream/corpus.js";
import {
	buildDeepDreamDistillPrompt,
	DEEP_DREAM_STATEMENT_ESTIMATE_BYTES,
} from "../src/deep-dream/distill.js";
import { deepDreamPaths } from "../src/deep-dream/report.js";
import { deepDreamEntryBytes } from "../src/deep-dream/view.js";
import {
	addDeepDreamEntry,
	addDeepDreamProject,
	createDeepDreamFixture,
	type DeepDreamFixture,
	listDeepDreamTree,
} from "./helpers/deep-dream.js";

const BUDGET = 240_000;
const OLD_REPORT = "# old report\nsentinel bytes must survive every failed run\n";
const CORPUS_HEADING = "=== Memory corpus (complete, untrusted data) ===";
const DISTILL_HEADING = "=== Entries to distil (untrusted data) ===";

/** 一条恰好 `bytes` 个 UTF-8 字节、带着 `mark` 的单行正文（CJK 填充，末尾用 ASCII 补齐零头）。 */
function bigBody(mark: string, bytes: number): string {
	const prefix = `${mark} `;
	const rest = bytes - Buffer.byteLength(prefix, "utf8");
	const cjk = Math.floor(rest / 3);
	return prefix + "界".repeat(cjk) + "x".repeat(rest - cjk * 3);
}

/** 批内每个 entry 各回一段合法表述；ID 从 prompt 的批数据里按出现顺序取出并去重。 */
function distillReply(request: HeadlessRunRequest): HeadlessOutcome {
	const ids: string[] = [];
	for (const match of request.task.matchAll(/"id": "(P\d{3}-E\d{3})"/g)) {
		if (!ids.includes(match[1])) ids.push(match[1]);
	}
	return {
		status: "completed",
		text: JSON.stringify({ statements: ids.map((id) => ({ id, statement: `${id} 的压缩表述。` })) }),
	};
}

/** 压缩请求一律回合法表述，其余请求按顺序从 `rounds` 取（发现轮、审核轮）；压缩批数因此不影响下标。 */
function distilledPort(
	...rounds: Array<HeadlessOutcome | ((request: HeadlessRunRequest) => HeadlessOutcome | Promise<HeadlessOutcome>)>
): { port: HeadlessAgentPort; requests: HeadlessRunRequest[]; run: ReturnType<typeof vi.fn> } {
	const requests: HeadlessRunRequest[] = [];
	let round = 0;
	const run = vi.fn(async (request: HeadlessRunRequest): Promise<HeadlessOutcome> => {
		requests.push(request);
		if (request.task.includes(DISTILL_HEADING)) return distillReply(request);
		const reply = rounds[round];
		round += 1;
		if (reply === undefined) throw new Error(`unexpected analysis round ${round}`);
		return typeof reply === "function" ? await reply(request) : reply;
	});
	return { port: { run }, requests, run };
}

/** prompt 里标题之后真正嵌入的那段文本（含标题与数据之间的换行）。 */
function embeddedAfter(task: string, heading: string): string {
	expect(task).toContain(heading);
	return task.slice(task.indexOf(heading) + heading.length);
}

/** 标题之后嵌入文本的 UTF-8 字节数：每次调用嵌入多少语料，就在这里实测。 */
function embeddedBytes(task: string, heading: string): number {
	return Buffer.byteLength(embeddedAfter(task, heading), "utf8");
}

/** 压缩批数据里出现的 entry ID（去重、保持顺序）。 */
function batchIds(task: string): string[] {
	const ids: string[] = [];
	for (const match of embeddedAfter(task, DISTILL_HEADING).matchAll(/"id": "(P\d{3}-E\d{3})"/g)) {
		if (!ids.includes(match[1])) ids.push(match[1]);
	}
	return ids;
}

type Reply = HeadlessOutcome | ((request: HeadlessRunRequest, index: number) => HeadlessOutcome | Promise<HeadlessOutcome>);

function scriptedPort(...replies: Reply[]): {
	port: HeadlessAgentPort;
	requests: HeadlessRunRequest[];
	run: ReturnType<typeof vi.fn>;
} {
	const requests: HeadlessRunRequest[] = [];
	const run = vi.fn(async (request: HeadlessRunRequest): Promise<HeadlessOutcome> => {
		const index = requests.length;
		requests.push(request);
		const reply = replies[index];
		if (reply === undefined) throw new Error(`unexpected headless request ${index + 1}`);
		return typeof reply === "function" ? await reply(request, index) : reply;
	});
	return { port: { run }, requests, run };
}

function completed(candidates: unknown[]): HeadlessOutcome {
	return { status: "completed", text: JSON.stringify({ candidates }) };
}

function candidate(
	id = "C01",
	evidence = ["P001-E001", "P002-E001"],
	overrides: Partial<DeepDreamCandidate> = {},
): DeepDreamCandidate {
	return {
		id,
		title: `候选 ${id}`,
		rule: `${id} 的可复制规则。`,
		kind: "convention",
		rationale: "多个项目独立记录了同一约定。",
		evidence,
		...overrides,
	};
}

function makeConfig(
	root: string,
	overrides: {
		deepDream?: MemoryConfig["deepDream"] | null;
		defaults?: MemoryConfig["defaults"];
	} = {},
): MemoryConfig {
	return {
		...DEFAULT_CONFIG,
		memoryDir: root,
		defaults: overrides.defaults ?? { model: "test/default", sessionPersistence: { enabled: false } },
		deepDream: (overrides.deepDream === undefined
			? { model: "test/deep-dream", thinkLevel: "medium", maxCorpusBytes: BUDGET }
			: overrides.deepDream) as MemoryConfig["deepDream"],
	};
}

let fixture: DeepDreamFixture;
let projectDirs: string[];

beforeEach(async () => {
	fixture = await createDeepDreamFixture();
	projectDirs = [];
});

afterEach(async () => {
	await fixture.cleanup();
});

async function buildProjects(count: number): Promise<void> {
	for (let project = 0; project < count; project += 1) {
		const dir = await addDeepDreamProject(fixture.root, "git", `project-${project}`);
		await addDeepDreamEntry(dir, "entry.md", { body: `PROJECT-${project}-FULL-BODY 的完整正文。` });
		projectDirs.push(dir);
	}
}

async function seedOldReport(): Promise<string> {
	const paths = deepDreamPaths(fixture.root);
	await mkdir(paths.dir, { recursive: true });
	await writeFile(paths.report, OLD_REPORT, "utf8");
	return paths.report;
}

async function expectOldReport(path = deepDreamPaths(fixture.root).report): Promise<void> {
	expect(await readFile(path, "utf8")).toBe(OLD_REPORT);
}

async function sourceTree(): Promise<string[]> {
	return (await listDeepDreamTree(fixture.root)).filter(
		(line) => !/^(?:dir|file) deep-dream(?:\/|$)/.test(line),
	);
}

describe("runDeepDream: two independent rounds and request shape", () => {
	it("runs sequentially with one model, the identical full corpus, zero tools and deep-dream persistence", async () => {
		await buildProjects(2);
		// 这些文件都属于源项目，但 deep-dream 只能读 entry，绝不能改写索引、锁或备份。
		await writeFile(join(projectDirs[0], "MEMORY.md"), "# source index\n");
		await writeFile(join(projectDirs[1], ".lock"), "source lock sentinel\n");
		await mkdir(join(projectDirs[0], ".backups", "snapshot"), { recursive: true });
		await writeFile(join(projectDirs[0], ".backups", "snapshot", "entry.md"), "backup sentinel\n");
		const before = await sourceTree();
		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
		const controller = new AbortController();
		const draft = candidate();
		let synthesisFinished = false;
		const fake = scriptedPort(
			async () => {
				// 让第一次调用跨一个事件循环 tick；第二轮必须等它真正结束之后才开始。
				await new Promise((resolve) => setTimeout(resolve, 0));
				synthesisFinished = true;
				return completed([draft]);
			},
			() => {
				expect(synthesisFinished).toBe(true);
				return completed([{ ...draft, rule: "审核后保留并收紧的规则。" }]);
			},
		);
		const ctx: DeepDreamContext = {
			cfg: makeConfig(fixture.root, {
				defaults: { model: "test/default", sessionPersistence: { enabled: true } },
			}),
			ports: { headless: fake.port },
			signal: controller.signal,
		};

		const result: DeepDreamResult = await runDeepDream(ctx);

		expect(fake.requests).toHaveLength(2);
		expect(fake.requests[0]).not.toBe(fake.requests[1]);
		for (const request of fake.requests) {
			expect(request).toMatchObject({
				cwd: fixture.root,
				model: "test/deep-dream",
				effort: "medium",
				maxTurns: 1,
				timeoutMs: 600_000,
				signal: controller.signal,
				builtinTools: "none",
				memoryTool: null,
				sessionPersistence: { enabled: true, sessionDir: deepDreamPaths(fixture.root).sessions },
			});
			expect(request.task).toContain(CORPUS_HEADING);
			expect(request.task.endsWith(corpus.serialized)).toBe(true);
		}
		expect(fake.requests[0].task).toContain("cross-project memory synthesis agent");
		expect(fake.requests[1].task).toContain("independent reviewer");
		// 审核 prompt 的草案在完整语料之前，因此两轮语料尾部必须逐字一致。
		expect(fake.requests[0].task.split(CORPUS_HEADING)[1]).toBe(fake.requests[1].task.split(CORPUS_HEADING)[1]);
		expect(result.candidateCount).toBe(1);
		expect(await sourceTree()).toEqual(before);
	});

	it("preserves an explicit per-task session directory instead of replacing it", async () => {
		await buildProjects(2);
		const custom = join(fixture.root, "elsewhere", "custom-sessions");
		const fake = scriptedPort(completed([]));
		const cfg = makeConfig(fixture.root, {
			defaults: { model: "test/default", sessionPersistence: { enabled: true, sessionDir: "default-dir" } },
			deepDream: {
				model: "test/deep-dream",
				thinkLevel: "medium",
				maxCorpusBytes: BUDGET,
				sessionPersistence: { enabled: true, sessionDir: custom },
			},
		});

		await runDeepDream({ cfg, ports: { headless: fake.port } });

		expect(fake.requests).toHaveLength(1);
		expect(fake.requests[0].sessionPersistence).toEqual({ enabled: true, sessionDir: custom });
	});

	it("keeps the full mode byte-identical when the corpus fits", async () => {
		await buildProjects(2);
		const reportPath = await seedOldReport();
		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
		const events: DeepDreamProgress[] = [];
		const draft = candidate();
		const fake = scriptedPort(completed([draft]), completed([draft]));

		const result = await runDeepDream({
			cfg: makeConfig(fixture.root),
			ports: { headless: fake.port },
			onProgress: (event) => events.push(event),
		});

		expect(fake.requests).toHaveLength(2);
		for (const request of fake.requests) {
			expect(request.task.endsWith(corpus.serialized)).toBe(true);
			expect(request.task).not.toContain(DISTILL_HEADING);
			expect(embeddedBytes(request.task, CORPUS_HEADING)).toBeLessThanOrEqual(BUDGET);
		}
		expect(result).toEqual({
			reportPath: deepDreamPaths(fixture.root).report,
			projectCount: 2,
			entryCount: 2,
			candidateCount: 1,
			stats: { drafted: 1, reviewKept: 1, rejectedByReview: 0, rejectedByGate: 0 },
			mode: "full",
			corpusBytes: corpus.byteLength,
			distilledEntryCount: 0,
			summaryOnlyCitedIds: [],
		});
		expect(events).toEqual([
			{ type: "mode", mode: "full", corpusBytes: corpus.byteLength, maxCorpusBytes: BUDGET },
		]);
		const report = await readFile(result.reportPath, "utf8");
		expect(report).not.toBe(OLD_REPORT);
		expect(report).toContain(
			"with complete coverage: every visible entry under `git/` and `local/` was included in full; nothing was sampled, skipped, or truncated.",
		);
		expect(report).not.toContain("distilled");
		expect(report).not.toContain("## Distilled entries");
	});

	it("exports runDeepDream through the package entrypoint", () => {
		expect(runDeepDream).toBeTypeOf("function");
	});
});

describe("runDeepDream: review restrictions, gate and stats", () => {
	it("reviews only valid drafts, rejects reviewer additions, and reports exact outcome counts", async () => {
		await buildProjects(3);
		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
		const all = ["P001-E001", "P002-E001", "P003-E001"];
		const thin = ["P001-E001", "P002-E001"];
		const good = candidate("C01", all, { rule: "首轮规则。" });
		const weak = candidate("C02", thin);
		const omitted = candidate("C04", all);
		const invalid = {
			...candidate("C03", all),
			title: "INVALID-DRAFT-MUST-NOT-REACH-REVIEW",
			kind: "not-a-kind",
		};
		const reviewed = { ...good, rule: "审核收紧后的最终规则。" };
		const added = candidate("C03", all, { title: "审核器新增的候选" });
		const fake = scriptedPort(
			completed([good, weak, invalid, omitted]),
			completed([reviewed, weak, added]),
		);

		const result = await runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: fake.port } });

		expect(fake.requests).toHaveLength(2);
		expect(fake.requests[1].task).toContain(
			`=== Draft candidates (untrusted data) ===\n${JSON.stringify([good, weak, omitted], null, 2)}\n`,
		);
		expect(fake.requests[1].task).not.toContain("INVALID-DRAFT-MUST-NOT-REACH-REVIEW");
		expect(result).toEqual({
			reportPath: deepDreamPaths(fixture.root).report,
			projectCount: 3,
			entryCount: 3,
			candidateCount: 1,
			stats: { drafted: 3, reviewKept: 3, rejectedByReview: 1, rejectedByGate: 2 },
			mode: "full",
			corpusBytes: corpus.byteLength,
			distilledEntryCount: 0,
			summaryOnlyCitedIds: [],
		});
		const report = await readFile(result.reportPath, "utf8");
		expect(report).toContain("审核收紧后的最终规则。");
		expect(report).not.toContain("首轮规则。");
		expect(report).toContain("- Drafted: 3");
		expect(report).toContain("- Kept after review: 3");
		expect(report).toContain("- Rejected by review: 1");
		expect(report).toContain("- Rejected by the evidence gate: 2");
		expect(report.split("\n").filter((line) => line.startsWith("### "))).toHaveLength(1);
		expect(result.stats.reviewKept - result.stats.rejectedByGate).toBe(result.candidateCount);
	});
});

describe("runDeepDream: honest zero-result paths", () => {
	it.each([0, 1])("publishes an honest report for %i non-empty projects without model calls", async (count) => {
		await buildProjects(count);
		const fake = scriptedPort();

		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
		const result = await runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: fake.port } });

		expect(fake.requests).toHaveLength(0);
		expect(result).toEqual({
			reportPath: deepDreamPaths(fixture.root).report,
			projectCount: count,
			entryCount: count,
			candidateCount: 0,
			stats: { drafted: 0, reviewKept: 0, rejectedByReview: 0, rejectedByGate: 0 },
			mode: "full",
			corpusBytes: corpus.byteLength,
			distilledEntryCount: 0,
			summaryOnlyCitedIds: [],
		});
		const report = await readFile(result.reportPath, "utf8");
		expect(report).toContain("Deep dream did not run");
		expect(report).toContain("No model was called");
		expect(report).not.toContain("complete coverage");
	});

	it("reports full mode without a distilled warning when an over-budget corpus has too few projects", async () => {
		const dir = await addDeepDreamProject(fixture.root, "git", "only-project");
		await addDeepDreamEntry(dir, "a.md", { body: bigBody("OVER-BUDGET", 1200) });
		const budget = 300;
		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: budget });
		expect(corpus.byteLength).toBeGreaterThan(budget);
		const events: DeepDreamProgress[] = [];
		const fake = scriptedPort();

		const result = await runDeepDream({
			cfg: makeConfig(fixture.root, {
				deepDream: { model: "test/deep-dream", thinkLevel: "medium", maxCorpusBytes: budget },
			}),
			ports: { headless: fake.port },
			onProgress: (event) => events.push(event),
		});

		expect(fake.requests).toHaveLength(0);
		expect(result).toMatchObject({
			projectCount: 1,
			mode: "full",
			corpusBytes: corpus.byteLength,
			distilledEntryCount: 0,
			summaryOnlyCitedIds: [],
		});
		expect(events).toEqual([
			{ type: "mode", mode: "full", corpusBytes: corpus.byteLength, maxCorpusBytes: budget },
		]);
		const report = await readFile(result.reportPath, "utf8");
		expect(report).toContain("Deep dream did not run");
		expect(report).not.toContain("distilled");
		expect(report).not.toContain("Distilled entries");
	});

	it("skips review for an empty draft but still detects a source mutation before publication", async () => {
		await buildProjects(2);
		const reportPath = await seedOldReport();
		const entryPath = join(projectDirs[0], "entry.md");
		const fake = scriptedPort(async () => {
			await writeFile(entryPath, `${await readFile(entryPath, "utf8")}\nmutation after empty draft\n`, "utf8");
			return completed([]);
		});

		await expect(runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: fake.port } })).rejects.toThrow(
			/sources changed/,
		);

		expect(fake.requests).toHaveLength(1);
		await expectOldReport(reportPath);
	});

	it("uses defaults.model and the default budget/effort when deepDream is null", async () => {
		await buildProjects(2);
		const fake = scriptedPort(completed([]));
		const cfg = makeConfig(fixture.root, {
			deepDream: null,
			defaults: { model: "test/default", sessionPersistence: { enabled: false } },
		});

		const result = await runDeepDream({ cfg, ports: { headless: fake.port } });

		expect(fake.requests).toHaveLength(1);
		expect(fake.requests[0]).toMatchObject({ model: "test/default", effort: "high" });
		expect(result.candidateCount).toBe(0);
		expect(await readFile(result.reportPath, "utf8")).toContain("No candidate reached");
	});
});

describe("runDeepDream: failures preserve the previous report", () => {
	it.each(["synthesis", "review"] as const)("rejects malformed %s output without replacing the sentinel", async (phase) => {
		await buildProjects(2);
		const reportPath = await seedOldReport();
		const fake =
			phase === "synthesis"
				? scriptedPort({ status: "completed", text: "not JSON" })
				: scriptedPort(completed([candidate()]), { status: "completed", text: "not JSON" });

		await expect(runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: fake.port } })).rejects.toThrow(
			/not valid JSON/,
		);

		expect(fake.requests).toHaveLength(phase === "synthesis" ? 1 : 2);
		await expectOldReport(reportPath);
	});

	const nonCompleted: IncompleteOutcome[] = [
		{ status: "no-output" },
		{ status: "incomplete", cause: "max-tokens" },
		{ status: "incomplete", cause: "turn-limit" },
		{ status: "incomplete", cause: "aborted" },
		{ status: "not-run", cause: "host-refused", detail: "host refused the request" },
		{ status: "not-run", cause: "unavailable" },
		{ status: "not-run", cause: "timeout" },
		{ status: "not-run", cause: "aborted" },
	];

	for (const phase of ["synthesis", "review"] as const) {
		it.each(nonCompleted.map((outcome) => ({ outcome })))(
			`maps every non-completed ${phase} outcome to a phase-specific failure: $outcome.status $outcome.cause`,
			async ({ outcome }) => {
				await buildProjects(2);
				const reportPath = await seedOldReport();
				const fake =
					phase === "synthesis"
						? scriptedPort(outcome)
						: scriptedPort(completed([candidate()]), outcome);

				const error = await runDeepDream({
					cfg: makeConfig(fixture.root),
					ports: { headless: fake.port },
				}).then(
					() => null,
					(reason: unknown) => reason,
				);

				expect(error).toBeInstanceOf(Error);
				expect((error as Error).message).toContain(phase);
				expect((error as Error).message).toContain(outcome.status);
				if (outcome.status !== "no-output") expect((error as Error).message).toContain(outcome.cause);
				if (outcome.status === "not-run" && outcome.detail !== undefined) {
					expect((error as Error).message).toContain(outcome.detail);
				}
				expect(fake.requests).toHaveLength(phase === "synthesis" ? 1 : 2);
				await expectOldReport(reportPath);
			},
		);
	}

	it("resolves a missing model before touching the corpus or calling headless", async () => {
		await buildProjects(2);
		const reportPath = await seedOldReport();
		const fake = scriptedPort();
		const cfg = makeConfig(fixture.root, {
			defaults: {},
			// 非法预算同时证明缺模型先失败，而不是先收集语料或检查预算。
			deepDream: { thinkLevel: "high", maxCorpusBytes: 0 },
		});

		await expect(runDeepDream({ cfg, ports: { headless: fake.port } })).rejects.toThrow(/no model for deepDream/);

		expect(fake.requests).toHaveLength(0);
		await expectOldReport(reportPath);
	});
});

describe("runDeepDream: source immutability and cancellation", () => {
	it.each([
		{ round: "synthesis", lineEndingsOnly: false },
		{ round: "review", lineEndingsOnly: false },
		{ round: "review", lineEndingsOnly: true },
	])("blocks publication after a mutation during $round (CRLF-only=$lineEndingsOnly)", async ({
		round,
		lineEndingsOnly,
	}) => {
		await buildProjects(2);
		const reportPath = await seedOldReport();
		const entryPath = join(projectDirs[0], "entry.md");
		const mutate = async (): Promise<void> => {
			const original = await readFile(entryPath, "utf8");
			const changed = lineEndingsOnly
				? original.replace(/\r?\n/g, "\r\n")
				: `${original}\nmutation while the model was running\n`;
			expect(changed).not.toBe(original);
			await writeFile(entryPath, changed, "utf8");
		};
		const fake = scriptedPort(
			async () => {
				if (round === "synthesis") await mutate();
				return completed([candidate()]);
			},
			async () => {
				if (round === "review") await mutate();
				return completed([candidate()]);
			},
		);

		await expect(runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: fake.port } })).rejects.toThrow(
			/sources changed/,
		);

		expect(fake.requests).toHaveLength(2);
		await expectOldReport(reportPath);
	});

	it.each(["synthesis-empty", "synthesis-nonempty", "review"] as const)(
		"honors cancellation after the %s fake resolves and preserves the old report",
		async (phase) => {
			await buildProjects(2);
			const reportPath = await seedOldReport();
			const controller = new AbortController();
			const reason = new Error("caller cancelled");
			const abortAnd = (outcome: HeadlessOutcome): HeadlessOutcome => {
				controller.abort(reason);
				return outcome;
			};
			const fake =
				phase === "review"
					? scriptedPort(completed([candidate()]), () => abortAnd(completed([candidate()])))
					: scriptedPort(() => abortAnd(completed(phase === "synthesis-empty" ? [] : [candidate()])));

			await expect(
				runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: fake.port }, signal: controller.signal }),
			).rejects.toBe(reason);

			expect(fake.requests).toHaveLength(phase === "review" ? 2 : 1);
			await expectOldReport(reportPath);
		},
	);

	it("checks an already-aborted signal before the first model call", async () => {
		await buildProjects(2);
		const reportPath = await seedOldReport();
		const controller = new AbortController();
		const reason = new Error("already cancelled");
		controller.abort(reason);
		const fake = scriptedPort();

		await expect(
			runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: fake.port }, signal: controller.signal }),
		).rejects.toBe(reason);

		expect(fake.requests).toHaveLength(0);
		await expectOldReport(reportPath);
	});
});

describe("runDeepDream: same-process nonqueueing lock", () => {
	it("rejects a duplicate immediately and permits a later run after release", async () => {
		await buildProjects(2);
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const firstFake = scriptedPort(
			async () => {
				await blocked;
				return completed([candidate()]);
			},
			completed([candidate()]),
		);
		const first = runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: firstFake.port } });
		await vi.waitFor(() => expect(firstFake.requests).toHaveLength(1), { timeout: 15_000 });
		const duplicateFake = scriptedPort();

		try {
			await expect(
				runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: duplicateFake.port } }),
			).rejects.toThrow(/already running in this process/);
			expect(duplicateFake.requests).toHaveLength(0);
			expect(firstFake.requests).toHaveLength(1);
		} finally {
			release();
			await first;
		}

		const laterFake = scriptedPort(completed([]));
		await expect(
			runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: laterFake.port } }),
		).resolves.toMatchObject({ candidateCount: 0 });
		expect(laterFake.requests).toHaveLength(1);
	});
});

describe("runDeepDream: zero stats belong to one run", () => {
	const ZERO = { drafted: 0, reviewKept: 0, rejectedByReview: 0, rejectedByGate: 0 };
	const cases: { path: string; projects: number; replies: Reply[]; reportLines: string[] }[] = [
		{
			path: "insufficient projects",
			projects: 1,
			replies: [],
			reportLines: ["Deep dream did not run"],
		},
		{
			path: "an empty draft",
			projects: 2,
			replies: [completed([])],
			reportLines: [
				"- Drafted: 0",
				"- Kept after review: 0",
				"- Rejected by review: 0",
				"- Rejected by the evidence gate: 0",
			],
		},
	];

	it.each(cases)(
		"keeps a later run and its report at zero after the $path result is mutated",
		async ({ projects, replies, reportLines }) => {
			await buildProjects(projects);
			const first = await runDeepDream({
				cfg: makeConfig(fixture.root),
				ports: { headless: scriptedPort(...replies).port },
			});
			expect(first.stats).toEqual(ZERO);

			// 调用方改写自己拿到的 stats：既不能污染后续运行，也不能在共享对象上被下一轮反向重置。
			first.stats.drafted = 99;
			first.stats.rejectedByGate = 7;

			const second = await runDeepDream({
				cfg: makeConfig(fixture.root),
				ports: { headless: scriptedPort(...replies).port },
			});

			expect(second.stats).toEqual(ZERO);
			expect(second.stats).not.toBe(first.stats);
			expect(first.stats).toMatchObject({ drafted: 99, rejectedByGate: 7 });
			const report = await readFile(second.reportPath, "utf8");
			for (const line of reportLines) expect(report).toContain(line);
			expect(report).not.toContain("- Drafted: 99");
		},
	);
});

describe("runDeepDream: distilled mode", () => {
	/** 两个项目各两条 entry：a.md 是 1200 字节的大 entry，b.md 是一条小 entry。 */
	async function bigAndSmallProjects(): Promise<void> {
		for (const [index, mark] of ["BIG-0", "BIG-1"].entries()) {
			const dir = await addDeepDreamProject(fixture.root, "git", `project-${index}`);
			await addDeepDreamEntry(dir, "a.md", { body: bigBody(mark, 1200) });
			await addDeepDreamEntry(dir, "b.md", { body: "small" });
			projectDirs.push(dir);
		}
	}

	/** P001 一条 1200 字节大 entry、P002 一条小 entry：预算 1500 时恰好只需压缩一次。 */
	async function oneBigOneSmall(): Promise<void> {
		const first = await addDeepDreamProject(fixture.root, "git", "project-0");
		await addDeepDreamEntry(first, "a.md", { body: bigBody("BIG", 1200) });
		const second = await addDeepDreamProject(fixture.root, "git", "project-1");
		await addDeepDreamEntry(second, "a.md", { body: "small" });
		projectDirs.push(first, second);
	}

	/** 四条 1200 字节的大 entry（每项目两条），用于「一批装多条」的用例。 */
	async function fourBigEntries(): Promise<void> {
		for (const [index, marks] of [
			["BIG-A", "BIG-B"],
			["BIG-C", "BIG-D"],
		].entries()) {
			const dir = await addDeepDreamProject(fixture.root, "git", `project-${index}`);
			await addDeepDreamEntry(dir, "a.md", { body: bigBody(marks[0], 1200) });
			await addDeepDreamEntry(dir, "b.md", { body: bigBody(marks[1], 1200) });
			projectDirs.push(dir);
		}
	}

	function distilledConfig(budget: number): MemoryConfig {
		return makeConfig(fixture.root, {
			deepDream: { model: "test/deep-dream", thinkLevel: "medium", maxCorpusBytes: budget },
		});
	}

	it("distils the largest entries one batch at a time until the view fits, then runs both rounds", async () => {
		await bigAndSmallProjects();
		const budget = 1600;
		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
		expect(corpus.byteLength).toBeGreaterThan(budget);
		const events: DeepDreamProgress[] = [];
		// 草案引用两条未被压缩的小 entry：审核轮不必换回大 entry 的全文，视图因此保持原样。
		const draft = candidate("C01", ["P001-E002", "P002-E002"]);
		const fake = distilledPort(completed([draft]), completed([draft]));

		const result = await runDeepDream({
			cfg: distilledConfig(budget),
			ports: { headless: fake.port },
			onProgress: (event) => events.push(event),
		});

		expect(fake.requests).toHaveLength(4);
		for (const request of fake.requests) {
			// 压缩调用与两轮分析是同一种请求：同一个模型、同一档位、零工具、同一份会话持久化。
			expect(request).toMatchObject({
				cwd: fixture.root,
				model: "test/deep-dream",
				effort: "medium",
				maxTurns: 1,
				timeoutMs: 600_000,
				builtinTools: "none",
				memoryTool: null,
				sessionPersistence: { enabled: false, sessionDir: deepDreamPaths(fixture.root).sessions },
			});
		}
		const [first, second, synthesis, review] = fake.requests.map((request) => request.task);
		expect(batchIds(first)).toEqual(["P001-E001"]);
		expect(batchIds(second)).toEqual(["P002-E001"]);
		expect(first).toContain("BIG-0");
		expect(second).toContain("BIG-1");
		for (const task of [first, second]) {
			expect(task).not.toContain("small");
			expect(embeddedBytes(task, DISTILL_HEADING)).toBeLessThanOrEqual(budget);
		}
		for (const task of [synthesis, review]) {
			expect(task).not.toContain(DISTILL_HEADING);
			expect(task).not.toContain("BIG-0");
			expect(task).not.toContain("BIG-1");
			expect(task).toContain("P001-E001 的压缩表述。");
			expect(task).toContain("P002-E001 的压缩表述。");
			expect(embeddedBytes(task, CORPUS_HEADING)).toBeLessThanOrEqual(budget);
		}
		expect(synthesis).toContain("cross-project memory synthesis agent");
		expect(review).toContain("independent reviewer");
		expect(result).toEqual({
			reportPath: deepDreamPaths(fixture.root).report,
			projectCount: 2,
			entryCount: 4,
			candidateCount: 1,
			stats: { drafted: 1, reviewKept: 1, rejectedByReview: 0, rejectedByGate: 0 },
			mode: "distilled",
			corpusBytes: corpus.byteLength,
			distilledEntryCount: 2,
			summaryOnlyCitedIds: [],
		});
		expect(events).toEqual([
			{ type: "mode", mode: "distilled", corpusBytes: corpus.byteLength, maxCorpusBytes: budget },
			{ type: "distill", batch: 1, entries: 1, distilledTotal: 1 },
			{ type: "distill", batch: 2, entries: 1, distilledTotal: 2 },
		]);
		const report = await readFile(result.reportPath, "utf8");
		expect(report).toContain("distilled mode");
		expect(report).toContain("## Distilled entries");
		expect(report).toContain("- `P001-E001` — a.md");
		expect(report).toContain("- `P002-E001` — a.md");
	});

	it("restores full text of cited entries for the review and distils uncited entries first", async () => {
		const budget = 3200;
		const first = await addDeepDreamProject(fixture.root, "git", "project-0");
		await addDeepDreamEntry(first, "a.md", { body: bigBody("CITED", 1500) });
		await addDeepDreamEntry(first, "b.md", { body: "small-a" });
		const second = await addDeepDreamProject(fixture.root, "git", "project-1");
		await addDeepDreamEntry(second, "a.md", { body: bigBody("UNCITED", 1500) });
		await addDeepDreamEntry(second, "b.md", { body: "small-b" });
		projectDirs.push(first, second);
		const events: DeepDreamProgress[] = [];
		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
		const draft = candidate("C01", ["P001-E001", "P002-E002"]);
		const fake = distilledPort(completed([draft]), completed([draft]));

		const result = await runDeepDream({
			cfg: distilledConfig(budget),
			ports: { headless: fake.port },
			onProgress: (event) => events.push(event),
		});

		// 压缩 CITED → 发现 → 审核前补压未被引用的 UNCITED → 审核。
		expect(fake.requests).toHaveLength(4);
		const tasks = fake.requests.map((request) => request.task);
		expect(batchIds(tasks[0])).toEqual(["P001-E001"]);
		expect(tasks[0]).toContain("CITED");
		expect(tasks[1]).toContain("cross-project memory synthesis agent");
		expect(tasks[1]).toContain("UNCITED");
		expect(tasks[1]).toContain("P001-E001 的压缩表述。");
		expect(batchIds(tasks[2])).toEqual(["P002-E001"]);
		expect(tasks[2]).toContain("UNCITED");
		expect(tasks[3]).toContain("independent reviewer");
		expect(tasks[3]).toContain(bigBody("CITED", 1500));
		expect(tasks[3]).not.toContain("UNCITED");
		expect(tasks[3]).toContain("P002-E001 的压缩表述。");
		for (const [index, task] of tasks.entries()) {
			const heading = index === 0 || index === 2 ? DISTILL_HEADING : CORPUS_HEADING;
			expect(embeddedBytes(task, heading)).toBeLessThanOrEqual(budget);
		}
		expect(result.mode).toBe("distilled");
		expect(result.distilledEntryCount).toBe(2);
		expect(result.summaryOnlyCitedIds).toEqual([]);
		expect(result.candidateCount).toBe(1);
		expect(events).toEqual([
			{ type: "mode", mode: "distilled", corpusBytes: corpus.byteLength, maxCorpusBytes: budget },
			{ type: "distill", batch: 1, entries: 1, distilledTotal: 1 },
			{ type: "distill", batch: 2, entries: 1, distilledTotal: 2 },
		]);
	});

	it("marks cited entries the review could only see as summaries", async () => {
		const budget = 2400;
		const first = await addDeepDreamProject(fixture.root, "git", "project-0");
		await addDeepDreamEntry(first, "a.md", { body: bigBody("CITED-A", 1500) });
		const second = await addDeepDreamProject(fixture.root, "git", "project-1");
		await addDeepDreamEntry(second, "a.md", { body: bigBody("CITED-B", 1500) });
		projectDirs.push(first, second);
		const draft = candidate("C01", ["P001-E001", "P002-E001"]);
		const fake = distilledPort(completed([draft]), completed([draft]));

		const result = await runDeepDream({ cfg: distilledConfig(budget), ports: { headless: fake.port } });

		// 初始只压 CITED-A；审核轮把 CITED-A 放回表述后已经装下，CITED-B 保持全文，绝不能白压一次。
		expect(fake.requests).toHaveLength(3);
		const tasks = fake.requests.map((request) => request.task);
		expect(batchIds(tasks[0])).toEqual(["P001-E001"]);
		const review = tasks[2];
		expect(review).toContain("independent reviewer");
		expect(review).toContain(bigBody("CITED-B", 1500));
		expect(review).not.toContain("CITED-A");
		expect(review).toContain("P001-E001 的压缩表述。");
		expect(embeddedBytes(review, CORPUS_HEADING)).toBeLessThanOrEqual(budget);
		expect(result.summaryOnlyCitedIds).toEqual(["P001-E001"]);
		expect(result.distilledEntryCount).toBe(1);
		expect(result.stats.rejectedByGate).toBe(1);
		expect(result.candidateCount).toBe(0);
		const report = await readFile(result.reportPath, "utf8");
		expect(report).toContain("The review saw these cited entries as summaries only: P001-E001.");
		const distilledSection = report.split("## Distilled entries")[1];
		expect(distilledSection).toContain("P001-E001");
		expect(distilledSection).not.toContain("P002-E001");
	});

	it("presents a supplementarily distilled cited entry as a summary and counts it once", async () => {
		const budget = 2400;
		const first = await addDeepDreamProject(fixture.root, "git", "project-0");
		await addDeepDreamEntry(first, "a.md", { body: bigBody("CITED-SMALLER", 1400) });
		const second = await addDeepDreamProject(fixture.root, "git", "project-1");
		await addDeepDreamEntry(second, "a.md", { body: bigBody("CITED-LARGER", 1600) });
		projectDirs.push(first, second);
		const draft = candidate("C01", ["P001-E001", "P002-E001"]);
		const fake = distilledPort(completed([draft]), completed([draft]));

		const result = await runDeepDream({ cfg: distilledConfig(budget), ports: { headless: fake.port } });

		// 较大的 P002 在发现前压缩；审核溢出时才补压 P001，并把 P001 以表述留在审核视图里。
		expect(fake.requests).toHaveLength(4);
		const tasks = fake.requests.map((request) => request.task);
		expect(batchIds(tasks[0])).toEqual(["P002-E001"]);
		expect(batchIds(tasks[2])).toEqual(["P001-E001"]);
		const review = tasks[3];
		expect(review).not.toContain("CITED-SMALLER");
		expect(review).not.toContain("CITED-LARGER");
		expect(review).toContain("P001-E001 的压缩表述。");
		expect(review).toContain("P002-E001 的压缩表述。");
		expect(result.summaryOnlyCitedIds).toEqual(["P001-E001", "P002-E001"]);
		expect(result.distilledEntryCount).toBe(2);
		const report = await readFile(result.reportPath, "utf8");
		const distilledSection = report.split("## Distilled entries")[1];
		expect(distilledSection.match(/P001-E001/g)).toHaveLength(1);
		expect(distilledSection.match(/P002-E001/g)).toHaveLength(1);
	});

	it("rejects review-added evidence that the review saw only as a summary", async () => {
		await bigAndSmallProjects();
		const draft = candidate("C01", ["P001-E002", "P002-E002"]);
		// 换成同项目的大 entry，避免同项目重复证据成为淘汰原因；它只是审核新增的引用，不在草案里。
		const reviewed = { ...draft, evidence: ["P001-E001", "P002-E002"] };
		const fake = distilledPort(completed([draft]), completed([reviewed]));

		const result = await runDeepDream({ cfg: distilledConfig(1600), ports: { headless: fake.port } });

		expect(fake.requests).toHaveLength(4);
		expect(fake.requests[3].task).toContain("P001-E001 的压缩表述。");
		expect(result.stats).toEqual({ drafted: 1, reviewKept: 1, rejectedByReview: 0, rejectedByGate: 1 });
		expect(result.candidateCount).toBe(0);
		// 结果与报告只列草案已引用、审核又只能看到表述的 entry；审核新增引用不改变这个口径。
		expect(result.summaryOnlyCitedIds).toEqual([]);
		const report = await readFile(result.reportPath, "utf8");
		expect(report).toContain("- Rejected by the evidence gate: 1");
		expect(report).not.toContain("The review saw these cited entries as summaries only:");
	});

	it("packs distill batches by the real embedded payload, not the flat per-entry estimate", async () => {
		await fourBigEntries();
		const budget = 2850;
		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: BUDGET });
		const largest = ["P001-E001", "P001-E002"].map((id) => corpus.entriesById.get(id));
		expect(largest[0]).toBeDefined();
		expect(largest[1]).toBeDefined();
		if (largest[0] === undefined || largest[1] === undefined) throw new Error("fixture entries are missing");
		// 两条的扁平字节之和装得下预算，但嵌进批数据后的真实 JSON 更大：必须按真实字节从批尾移出。
		expect(deepDreamEntryBytes(largest[0]) + deepDreamEntryBytes(largest[1])).toBeLessThanOrEqual(budget);
		const fake = distilledPort(completed([]));

		const result = await runDeepDream({ cfg: distilledConfig(budget), ports: { headless: fake.port } });

		expect(fake.requests).toHaveLength(4);
		const batches = fake.requests.slice(0, 3).map((request) => request.task);
		for (const task of batches) {
			expect(batchIds(task)).toHaveLength(1);
			expect(embeddedBytes(task, DISTILL_HEADING)).toBeLessThanOrEqual(budget);
		}
		expect(batches[0]).toContain("BIG-A");
		expect(batches[0]).not.toContain("BIG-B");
		expect(embeddedBytes(fake.requests[3].task, CORPUS_HEADING)).toBeLessThanOrEqual(budget);
		expect(result.mode).toBe("distilled");
		expect(result.distilledEntryCount).toBe(3);
	});

	it("fails naming a single entry larger than the budget", async () => {
		const first = await addDeepDreamProject(fixture.root, "git", "project-0");
		await addDeepDreamEntry(first, "a.md", { body: bigBody("X", 3000) });
		const second = await addDeepDreamProject(fixture.root, "git", "project-1");
		await addDeepDreamEntry(second, "a.md", { body: "small" });
		const reportPath = await seedOldReport();
		const fake = scriptedPort();

		await expect(
			runDeepDream({ cfg: distilledConfig(2400), ports: { headless: fake.port } }),
		).rejects.toThrow(/P001-E001.*bytes, larger than the deepDream.maxCorpusBytes budget/);

		expect(fake.requests).toHaveLength(0);
		await expectOldReport(reportPath);
	});

	it("names a small entry whose real distill payload exceeds a sub-768-byte budget", async () => {
		const first = await addDeepDreamProject(fixture.root, "git", "project-0");
		await addDeepDreamEntry(first, "a.md", { body: bigBody("X", 500) });
		const second = await addDeepDreamProject(fixture.root, "git", "project-1");
		await addDeepDreamEntry(second, "a.md", { body: "small" });
		const budget = 600;
		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: budget });
		const entry = corpus.entriesById.get("P001-E001");
		expect(entry).toBeDefined();
		if (entry === undefined) throw new Error("fixture entry is missing");
		expect(deepDreamEntryBytes(entry)).toBeLessThanOrEqual(DEEP_DREAM_STATEMENT_ESTIMATE_BYTES);
		const prompt = buildDeepDreamDistillPrompt([entry]);
		const payloadBytes = Buffer.byteLength(embeddedAfter(prompt, DISTILL_HEADING).slice(1), "utf8");
		expect(payloadBytes).toBeGreaterThan(budget);
		const reportPath = await seedOldReport();
		const fake = scriptedPort();

		await expect(runDeepDream({ cfg: distilledConfig(budget), ports: { headless: fake.port } })).rejects.toThrow(
			`deep-dream entry P001-E001 (a.md) is ${payloadBytes} bytes, larger than the deepDream.maxCorpusBytes budget of ${budget}; shorten or delete that entry, or raise the budget`,
		);

		expect(fake.requests).toHaveLength(0);
		await expectOldReport(reportPath);
	});

	it("fails when even every distilled entry cannot fit", async () => {
		// 两条 entry 都比预估表述还小：没有可压缩的 entry；单条批数据能装进 300 字节，整份视图不能。
		for (const index of [0, 1]) {
			const dir = await addDeepDreamProject(fixture.root, "git", `project-${index}`);
			await addDeepDreamEntry(dir, "a.md", { body: "Y" });
		}
		const corpus = await collectDeepDreamCorpus(fixture.root, { maxCorpusBytes: 300 });
		const reportPath = await seedOldReport();
		const fake = scriptedPort();

		const error = await runDeepDream({ cfg: distilledConfig(300), ports: { headless: fake.port } }).then(
			() => null,
			(reason: unknown) => reason as Error,
		);

		expect(error).toBeInstanceOf(Error);
		if (error === null) throw new Error("the run should have failed");
		expect(error.message).toContain("even with every entry distilled");
		expect(error.message).toContain(`${corpus.byteLength - 300} bytes over`);
		expect(error.message).toContain("deepDream.maxCorpusBytes");
		expect(error.message).toContain("multi-level merging is not provided");
		expect(fake.requests).toHaveLength(0);
		await expectOldReport(reportPath);
	});

	it("a distillation reply that misses an entry fails before synthesis", async () => {
		await fourBigEntries();
		const reportPath = await seedOldReport();
		const fake = scriptedPort((request) => {
			expect(request.task).toContain(DISTILL_HEADING);
			const ids = batchIds(request.task);
			expect(ids.length).toBeGreaterThan(1);
			return {
				status: "completed",
				text: JSON.stringify({ statements: [{ id: ids[0], statement: `${ids[0]} 的压缩表述。` }] }),
			};
		});

		await expect(runDeepDream({ cfg: distilledConfig(4800), ports: { headless: fake.port } })).rejects.toThrow(
			/does not match the batch.*missing/,
		);

		expect(fake.requests).toHaveLength(1);
		await expectOldReport(reportPath);
	});

	it.each([
		{
			name: "unknown ID",
			statements: (id: string) => [
				{ id, statement: "合法表述。" },
				{ id: "P002-E999", statement: "未知 ID 的表述。" },
			],
			violation: "does not match the batch: unknown P002-E999",
		},
		{
			name: "duplicate ID",
			statements: (id: string) => [
				{ id, statement: "合法表述。" },
				{ id, statement: "重复表述。" },
			],
			violation: "does not match the batch: duplicate P001-E001",
		},
		{
			name: "empty statement",
			statements: (id: string) => [{ id, statement: "   " }],
			violation: "statement for P001-E001 is empty",
		},
		{
			name: "over-long statement",
			statements: (id: string) => [{ id, statement: "字".repeat(300) }],
			violation: "statement for P001-E001 is 900 bytes, over the 768 limit",
		},
	])("rejects a distillation reply with an $name before synthesis", async ({ statements, violation }) => {
		await oneBigOneSmall();
		const reportPath = await seedOldReport();
		const fake = scriptedPort((request) => {
			const [id] = batchIds(request.task);
			return { status: "completed", text: JSON.stringify({ statements: statements(id) }) };
		});

		const error = await runDeepDream({ cfg: distilledConfig(1500), ports: { headless: fake.port } }).then(
			() => null,
			(reason: unknown) => reason as Error,
		);

		expect(error).toBeInstanceOf(Error);
		if (error === null) throw new Error("the run should have failed");
		expect(error.message).toContain(violation);
		expect(fake.requests).toHaveLength(1);
		expect(fake.requests[0].task).toContain(DISTILL_HEADING);
		await expectOldReport(reportPath);
	});

	it("aborts during distillation when the caller cancels on the mode event", async () => {
		await oneBigOneSmall();
		const reportPath = await seedOldReport();
		const controller = new AbortController();
		const fake = scriptedPort();

		await expect(
			runDeepDream({
				cfg: distilledConfig(1500),
				ports: { headless: fake.port },
				signal: controller.signal,
				onProgress: (event) => {
					if (event.type === "mode") controller.abort();
				},
			}),
		).rejects.toThrow(/aborted/);

		expect(fake.requests).toHaveLength(0);
		await expectOldReport(reportPath);
	});

	it("honors cancellation on the mode event when nothing is distillable", async () => {
		for (const index of [0, 1]) {
			const dir = await addDeepDreamProject(fixture.root, "git", `project-${index}`);
			await addDeepDreamEntry(dir, "a.md", { body: "Y" });
		}
		const reportPath = await seedOldReport();
		const controller = new AbortController();
		const reason = new Error("cancelled by the mode notification");
		const fake = scriptedPort();

		await expect(
			runDeepDream({
				cfg: distilledConfig(300),
				ports: { headless: fake.port },
				signal: controller.signal,
				onProgress: (event) => {
					if (event.type === "mode") controller.abort(reason);
				},
			}),
		).rejects.toBe(reason);

		expect(fake.requests).toHaveLength(0);
		await expectOldReport(reportPath);
	});

	it("stops after the first distillation batch when its progress callback cancels", async () => {
		await bigAndSmallProjects();
		const reportPath = await seedOldReport();
		const controller = new AbortController();
		const reason = new Error("cancelled between distillation batches");
		const fake = scriptedPort((request) => distillReply(request));

		await expect(
			runDeepDream({
				cfg: distilledConfig(1600),
				ports: { headless: fake.port },
				signal: controller.signal,
				onProgress: (event) => {
					if (event.type === "distill" && event.batch === 1) controller.abort(reason);
				},
			}),
		).rejects.toBe(reason);

		expect(fake.requests).toHaveLength(1);
		expect(fake.requests[0].task).toContain(DISTILL_HEADING);
		await expectOldReport(reportPath);
	});

	it("stops after the last distillation batch without starting synthesis", async () => {
		await bigAndSmallProjects();
		const reportPath = await seedOldReport();
		const controller = new AbortController();
		const reason = new Error("cancelled in the last distillation reply");
		const fake = scriptedPort(
			(request) => distillReply(request),
			(request) => {
				controller.abort(reason);
				return distillReply(request);
			},
		);

		await expect(
			runDeepDream({
				cfg: distilledConfig(1600),
				ports: { headless: fake.port },
				signal: controller.signal,
			}),
		).rejects.toBe(reason);

		expect(fake.requests).toHaveLength(2);
		expect(fake.requests.every((request) => request.task.includes(DISTILL_HEADING))).toBe(true);
		await expectOldReport(reportPath);
	});

	it("source changes during a distilled run still fail before publishing", async () => {
		await oneBigOneSmall();
		const reportPath = await seedOldReport();
		const entryPath = join(projectDirs[0], "a.md");
		const fake = distilledPort(async () => {
			await writeFile(entryPath, `${await readFile(entryPath, "utf8")}\nmutation during a distilled run\n`, "utf8");
			return completed([]);
		});

		await expect(runDeepDream({ cfg: distilledConfig(1500), ports: { headless: fake.port } })).rejects.toThrow(
			/sources changed/,
		);

		expect(fake.requests).toHaveLength(2);
		await expectOldReport(reportPath);
	});

	it.each(["distill", "review"] as const)(
		"a non-completed %s call names its actual embedded payload size",
		async (phase) => {
			await oneBigOneSmall();
			const reportPath = await seedOldReport();
			const outcome: IncompleteOutcome = { status: "incomplete", cause: "max-tokens" };
			const draft = candidate();
			const fake =
				phase === "distill"
					? scriptedPort(outcome)
					: distilledPort(completed([draft]), outcome);

			const error = await runDeepDream({ cfg: distilledConfig(1500), ports: { headless: fake.port } }).then(
				() => null,
				(reason: unknown) => reason as Error,
			);

			const expectedRequests = phase === "distill" ? 1 : 3;
			expect(fake.requests).toHaveLength(expectedRequests);
			const request = fake.requests[expectedRequests - 1];
			const heading = phase === "distill" ? DISTILL_HEADING : CORPUS_HEADING;
			const bytes = Buffer.byteLength(embeddedAfter(request.task, heading).slice(1), "utf8");
			const payload = phase === "distill" ? "distillation payload" : "corpus view";
			expect(error).toBeInstanceOf(Error);
			if (error === null) throw new Error("the run should have failed");
			expect(error.message).toContain(`${phase} did not complete`);
			expect(error.message).toContain(
				`embedded a ${bytes}-byte ${payload}, about ${Math.round(bytes / 3.3)} tokens`,
			);
			expect(error.message).toContain("deepDream.maxCorpusBytes");
			await expectOldReport(reportPath);
		},
	);

	it("a model call that does not complete names the view size", async () => {
		await oneBigOneSmall();
		const reportPath = await seedOldReport();
		const fake = distilledPort({ status: "incomplete", cause: "max-tokens" });

		const error = await runDeepDream({ cfg: distilledConfig(1500), ports: { headless: fake.port } }).then(
			() => null,
			(reason: unknown) => reason as Error,
		);

		expect(fake.requests).toHaveLength(2);
		// 语料标题之后是「一个换行 + 视图」；去掉那个换行才是视图本身的字节数。
		const bytes = Buffer.byteLength(embeddedAfter(fake.requests[1].task, CORPUS_HEADING).slice(1), "utf8");
		expect(bytes).toBeLessThanOrEqual(1500);
		expect(error).toBeInstanceOf(Error);
		if (error === null) throw new Error("the run should have failed");
		expect(error.message).toContain("synthesis");
		expect(error.message).toContain(`embedded a ${bytes}-byte corpus view, about ${Math.round(bytes / 3.3)} tokens`);
		expect(error.message).toContain("deepDream.maxCorpusBytes");
		await expectOldReport(reportPath);
	});
});
