import {
	DEFAULT_CONFIG,
	type MemoryConfig,
	requiredModel,
	type SessionPersistenceConfig,
} from "../config.js";
import type { HeadlessAgentPort, HeadlessOutcome, HeadlessRunRequest } from "../orchestration/ports.js";
import { tryWithProcessLock } from "../store/process-lock.js";
import {
	type DeepDreamCandidate,
	gateDeepDreamCandidates,
	parseDeepDreamCandidates,
} from "./candidates.js";
import {
	assertDeepDreamCorpusUnchanged,
	collectDeepDreamCorpus,
	type DeepDreamCorpus,
} from "./corpus.js";
import { buildDeepDreamReviewPrompt, buildDeepDreamSynthesisPrompt } from "./prompt.js";
import {
	type DeepDreamReportStats,
	deepDreamPaths,
	renderDeepDreamReport,
	writeDeepDreamReportAtomic,
} from "./report.js";
import { buildDeepDreamView } from "./view.js";

/** 一次 deep-dream 调用的全部宿主输入；模型端口与取消信号都由调用方拥有。 */
export interface DeepDreamContext {
	cfg: MemoryConfig;
	ports: { headless: HeadlessAgentPort };
	signal?: AbortSignal;
}

/** 成功发布后的覆盖范围、候选数量与报告位置。 */
export interface DeepDreamResult {
	reportPath: string;
	projectCount: number;
	entryCount: number;
	candidateCount: number;
	stats: DeepDreamReportStats;
}

type Phase = "synthesis" | "review";

/**
 * 每次运行都要一份新的零值统计。
 *
 * 返回给调用方的 `stats` 是可以被外部改写的普通对象；如果多条路径共享同一个模块级常量，调用方改动一次结果
 * 就会污染后续运行与它们的报告。
 */
function zeroStats(): DeepDreamReportStats {
	return { drafted: 0, reviewKept: 0, rejectedByReview: 0, rejectedByGate: 0 };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	signal?.throwIfAborted();
}

function nonCompletedError(phase: Phase, outcome: Exclude<HeadlessOutcome, { status: "completed" }>): Error {
	const prefix = `deep-dream ${phase} did not complete: ${outcome.status}`;
	if (outcome.status === "no-output") return new Error(prefix);
	const detail = outcome.status === "not-run" && outcome.detail !== undefined ? `: ${outcome.detail}` : "";
	return new Error(`${prefix} (${outcome.cause})${detail}`);
}

function entryCount(corpus: DeepDreamCorpus): number {
	return corpus.projects.reduce((total, project) => total + project.entries.length, 0);
}

/**
 * 继承 task/defaults 的会话配置，只补缺失的 sessionDir。
 *
 * 显式目录永远优先；即使持久化当前关闭，也保留同一份解析结果，之后开启时不会意外落回源项目目录。
 */
function sessionPersistence(
	cfg: MemoryConfig,
	task: MemoryConfig["deepDream"],
	sessions: string,
): SessionPersistenceConfig | undefined {
	const configured = task.sessionPersistence ?? cfg.defaults?.sessionPersistence;
	if (configured === undefined) return undefined;
	return { ...configured, sessionDir: configured.sessionDir ?? sessions };
}

/**
 * 全量跨项目分析：收集一次、独立综合、必要时独立审核、程序闸门、源指纹复核，最后原子发布。
 *
 * 唯一持有的锁是以报告路径为 key 的同进程非排队锁。源项目不加逻辑锁或文件锁；模型工作完成后
 * 重新收集并比较原始字节指纹，语料变化、取消或任何输出失败都发生在原子写之前，旧报告因此保留。
 */
export async function runDeepDream(ctx: DeepDreamContext): Promise<DeepDreamResult> {
	const { cfg } = ctx;
	// 缺模型必须在任何目录扫描之前报告；requiredModel 自己也处理 null 子树的 defaults 回退。
	const model = requiredModel(cfg, "deepDream");
	const task = cfg.deepDream ?? DEFAULT_CONFIG.deepDream;
	const paths = deepDreamPaths(cfg.memoryDir);
	const persistence = sessionPersistence(cfg, task, paths.sessions);

	const result = await tryWithProcessLock(paths.report, async (): Promise<DeepDreamResult> => {
		throwIfAborted(ctx.signal);
		const corpus = await collectDeepDreamCorpus(cfg.memoryDir, { maxCorpusBytes: task.maxCorpusBytes });

		const runModel = async (phase: Phase, prompt: string): Promise<string> => {
			throwIfAborted(ctx.signal);
			const request: HeadlessRunRequest = {
				task: prompt,
				cwd: cfg.memoryDir,
				model,
				effort: task.thinkLevel,
				maxTurns: 1,
				timeoutMs: 600_000,
				signal: ctx.signal,
				builtinTools: "none",
				memoryTool: null,
				sessionPersistence: persistence,
			};
			const outcome = await ctx.ports.headless.run(request);
			if (outcome.status !== "completed") throw nonCompletedError(phase, outcome);
			// 端口可能已经 resolve，但调用方在 resolve 的同时取消；不得继续解析或进入下一轮。
			throwIfAborted(ctx.signal);
			return outcome.text;
		};

		let candidates: DeepDreamCandidate[] = [];
		let stats: DeepDreamReportStats = zeroStats();
		if (corpus.projects.length >= 2) {
			const synthesis = await runModel(
				"synthesis",
				buildDeepDreamSynthesisPrompt(corpus, buildDeepDreamView(corpus, new Map())),
			);
			const draft = parseDeepDreamCandidates(synthesis).candidates;
			const draftIds = new Set(draft.map((candidate) => candidate.id));

			let reviewed: DeepDreamCandidate[] = [];
			if (draft.length > 0) {
				// 审核只看到结构有效的草案；空草案则没有第二轮，也绝不能把首轮草稿直接发布。
				const review = await runModel(
					"review",
					buildDeepDreamReviewPrompt(corpus, buildDeepDreamView(corpus, new Map()), draft),
				);
				reviewed = parseDeepDreamCandidates(review).candidates;
			}

			const gated = gateDeepDreamCandidates(reviewed, corpus, { draftIds });
			candidates = gated.candidates;
			const reviewedIds = new Set(reviewed.map((candidate) => candidate.id));
			stats = {
				drafted: draft.length,
				reviewKept: reviewed.length,
				// 新增 ID 不抵消被审核省略或结构打回的首轮草案；新增 ID 由下面的 draftIds 闸门计入。
				rejectedByReview: draft.reduce(
					(count, candidate) => count + (reviewedIds.has(candidate.id) ? 0 : 1),
					0,
				),
				rejectedByGate: gated.dropped,
			};
		}

		// 包括「项目不足」与「空草案、无审核轮」：任何成功发布都必须对发布时的源集合再验一次。
		await assertDeepDreamCorpusUnchanged(corpus);
		throwIfAborted(ctx.signal);
		const report = renderDeepDreamReport({
			generatedAt: new Date().toISOString(),
			corpus,
			candidates,
			stats,
			mode: { kind: "full" },
		});
		await writeDeepDreamReportAtomic(paths.report, report, ctx.signal);

		return {
			reportPath: paths.report,
			projectCount: corpus.projects.length,
			entryCount: entryCount(corpus),
			candidateCount: candidates.length,
			stats,
		};
	});

	if (result === null) {
		throw new Error(`deep-dream is already running in this process for ${paths.report}`);
	}
	return result;
}
