import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_CONFIG,
	type DeepDreamContext,
	type DeepDreamResult,
	type HeadlessAgentPort,
	type HeadlessOutcome,
	type HeadlessRunRequest,
	type IncompleteOutcome,
	type MemoryConfig,
	runDeepDream,
	withFsRetry,
} from "../src/index.js";
import type { DeepDreamCandidate } from "../src/deep-dream/candidates.js";
import { collectDeepDreamCorpus } from "../src/deep-dream/corpus.js";
import { deepDreamPaths } from "../src/deep-dream/report.js";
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
	await withFsRetry(() => fixture.cleanup());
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

	it("exports runDeepDream through the package entrypoint", () => {
		expect(runDeepDream).toBeTypeOf("function");
	});
});

describe("runDeepDream: review restrictions, gate and stats", () => {
	it("reviews only valid drafts, rejects reviewer additions, and reports exact outcome counts", async () => {
		await buildProjects(3);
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

		const result = await runDeepDream({ cfg: makeConfig(fixture.root), ports: { headless: fake.port } });

		expect(fake.requests).toHaveLength(0);
		expect(result).toEqual({
			reportPath: deepDreamPaths(fixture.root).report,
			projectCount: count,
			entryCount: count,
			candidateCount: 0,
			stats: { drafted: 0, reviewKept: 0, rejectedByReview: 0, rejectedByGate: 0 },
		});
		const report = await readFile(result.reportPath, "utf8");
		expect(report).toContain("Deep dream did not run");
		expect(report).toContain("No model was called");
		expect(report).not.toContain("complete coverage");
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

	it("rejects an over-budget corpus before any model call", async () => {
		await buildProjects(2);
		const reportPath = await seedOldReport();
		const fake = scriptedPort();
		const cfg = makeConfig(fixture.root, {
			deepDream: { model: "test/deep-dream", thinkLevel: "high", maxCorpusBytes: 10 },
		});

		await expect(runDeepDream({ cfg, ports: { headless: fake.port } })).rejects.toThrow(/maxCorpusBytes/);

		expect(fake.requests).toHaveLength(0);
		await expectOldReport(reportPath);
	});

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
