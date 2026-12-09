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
	type DeepDreamSourceEntry,
} from "./corpus.js";
import {
	buildDeepDreamDistillPrompt,
	DEEP_DREAM_STATEMENT_ESTIMATE_BYTES,
	parseDeepDreamStatements,
	planDeepDreamDistillBatch,
} from "./distill.js";
import { buildDeepDreamReviewPrompt, buildDeepDreamSynthesisPrompt } from "./prompt.js";
import {
	type DeepDreamReportMode,
	type DeepDreamReportStats,
	deepDreamPaths,
	renderDeepDreamReport,
	writeDeepDreamReportAtomic,
} from "./report.js";
import { buildDeepDreamView, deepDreamEntryBytes, type DeepDreamView } from "./view.js";

/** 运行进度：模式判定之后一次，之后每完成一次压缩调用一次。 */
export type DeepDreamProgress =
	| { type: "mode"; mode: "full" | "distilled"; corpusBytes: number; maxCorpusBytes: number }
	| { type: "distill"; batch: number; entries: number; distilledTotal: number };

/** 一次 deep-dream 调用的全部宿主输入；模型端口、取消信号与进度回调都由调用方拥有。 */
export interface DeepDreamContext {
	cfg: MemoryConfig;
	ports: { headless: HeadlessAgentPort };
	signal?: AbortSignal;
	/** 进度通知；调用方保证它不抛，core 因而不包 try/catch。 */
	onProgress?: (event: DeepDreamProgress) => void;
}

/** 成功发布后的覆盖范围、候选数量、分析模式与报告位置。 */
export interface DeepDreamResult {
	reportPath: string;
	projectCount: number;
	entryCount: number;
	candidateCount: number;
	stats: DeepDreamReportStats;
	/** `full`：每条 entry 都以全文参与；`distilled`：最大的若干条以模型写的表述参与。 */
	mode: "full" | "distilled";
	/** 完整语料的 UTF-8 字节数，与预算同一把尺；压缩模式下它大于预算。 */
	corpusBytes: number;
	/** 被压缩成表述的 entry 数（含审核前补压的）。 */
	distilledEntryCount: number;
	/** 审核轮只能看到表述的被引用 entry；这些 entry 的候选会被证据闸门淘汰。 */
	summaryOnlyCitedIds: readonly string[];
}

type Phase = "distill" | "synthesis" | "review";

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

/**
 * 任一模型调用没有完成时的文案：除了阶段与原因，还给出这次调用**实际嵌入**的语料视图或压缩负载
 * 字节数与约略 token 数（按 3.3 字节/token 的保守比例），让上下文不够用的用户直接知道该调低哪个配置键。
 */
function nonCompletedError(
	phase: Phase,
	outcome: Exclude<HeadlessOutcome, { status: "completed" }>,
	embeddedBytes: number,
): Error {
	const prefix = `deep-dream ${phase} did not complete: ${outcome.status}`;
	const payload = phase === "distill" ? "distillation payload" : "corpus view";
	const size = ` (this call embedded a ${embeddedBytes}-byte ${payload}, about ${Math.round(embeddedBytes / 3.3)} tokens; lower deepDream.maxCorpusBytes if the model's context is smaller)`;
	if (outcome.status === "no-output") return new Error(`${prefix}${size}`);
	const detail = outcome.status === "not-run" && outcome.detail !== undefined ? `: ${outcome.detail}` : "";
	return new Error(`${prefix} (${outcome.cause})${detail}${size}`);
}

function entryCount(corpus: DeepDreamCorpus): number {
	return corpus.projects.reduce((total, project) => total + project.entries.length, 0);
}

/** 语料顺序的全部 entry：压缩队列、审核视图回退与报告里的压缩清单都按这个顺序。 */
function allEntries(corpus: DeepDreamCorpus): DeepDreamSourceEntry[] {
	return corpus.projects.flatMap((project) => [...project.entries]);
}

/** 压缩 prompt 里批数据的固定标题：它写在数据之前，正文里再出现同样的字符串也在它之后。 */
const DISTILL_HEADING = "=== Entries to distil (untrusted data) ===";

/**
 * 一次压缩调用真正嵌入的批数据字节数（标题之后、去掉标题与数据之间的那一个换行）。
 *
 * 不用 `deepDreamEntryBytes` 之和充当它：那是扁平的相对度量，每条 entry 少算了嵌套缩进，按它装批会
 * 让真实嵌入的 JSON 超过预算。
 */
function distillPayloadBytes(prompt: string): number {
	return Buffer.byteLength(prompt.slice(prompt.indexOf(DISTILL_HEADING) + DISTILL_HEADING.length + 1), "utf8");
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
 * 全量跨项目分析：收集一次、必要时把最大的 entry 压缩成表述、独立综合、必要时独立审核、程序闸门、
 * 源指纹复核，最后原子发布。
 *
 * 预算是**每一次模型调用所嵌入语料视图的上界**：完整语料装得下就是全量模式，两轮嵌入的就是语料本身；
 * 装不下则进入压缩模式，先把最大的 entry 换成模型写的表述，直到视图装下预算。审核轮再把每一条被草案
 * 引用的 entry 换回全文；因此溢出时先压缩未被引用的 entry，仍装不下才按语料顺序让部分被引用 entry
 * 只以表述出现，并把它们记进结果与报告。entry 永远不切开、不丢弃，项目也一个不少。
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
		const budget = task.maxCorpusBytes;
		const corpus = await collectDeepDreamCorpus(cfg.memoryDir, { maxCorpusBytes: budget });

		const runModel = async (phase: Phase, prompt: string, embeddedBytes: number): Promise<string> => {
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
			if (outcome.status !== "completed") throw nonCompletedError(phase, outcome, embeddedBytes);
			// 端口可能已经 resolve，但调用方在 resolve 的同时取消；不得继续解析或进入下一轮。
			throwIfAborted(ctx.signal);
			return outcome.text;
		};

		const statements = new Map<string, string>();
		let view = buildDeepDreamView(corpus, statements);
		// 项目不足时不会发起任何模型调用，语料是否超预算都不构成一次压缩分析，也不应触发宿主警告。
		const mode: "full" | "distilled" =
			view.byteLength <= budget || corpus.projects.length < 2 ? "full" : "distilled";
		ctx.onProgress?.({ type: "mode", mode, corpusBytes: corpus.byteLength, maxCorpusBytes: budget });
		throwIfAborted(ctx.signal);
		let distillBatches = 0;

		const oversizedEntry = (entry: DeepDreamSourceEntry, bytes: number): Error =>
			new Error(
				`deep-dream entry ${entry.id} (${entry.file}) is ${bytes} bytes, larger than the deepDream.maxCorpusBytes budget of ${budget}; shorten or delete that entry, or raise the budget`,
			);
		const nothingLeftToDistil = (current: DeepDreamView): Error => {
			// 队列会排除扁平字节不超过表述上限的 entry，但嵌进批数据后的真实负载仍可能超过更低的预算；
			// 报「全部压缩也装不下」之前，必须用压缩装批的同一把尺先点名这种单条输入。
			for (const entry of allEntries(corpus)) {
				const payloadBytes = distillPayloadBytes(buildDeepDreamDistillPrompt([entry]));
				if (payloadBytes > budget) throw oversizedEntry(entry, payloadBytes);
			}
			return new Error(
				`deep-dream corpus has ${entryCount(corpus)} entries; even with every entry distilled the analysis view is ${current.byteLength} bytes, ${current.byteLength - budget} bytes over the deepDream.maxCorpusBytes limit of ${budget}; multi-level merging is not provided; raise the limit or reduce the number of entries`,
			);
		};

		/**
		 * 压缩一批 entry，表述写进 `statements`（以及审核视图自己的那份 `also`），返回真正压缩的表述。
		 *
		 * 批尾可能被移出：批装配用的是扁平估算，而这里按**真实嵌入的批数据字节**收缩到预算以内，至少留一条。
		 * 一条都装不下就是「单条 entry 大于预算」，在发起请求之前点名失败。返回值的键集合因此才是
		 * 调用方该从队列里移除的 entry。
		 */
		const distillOnce = async (
			batch: readonly DeepDreamSourceEntry[],
			also?: Map<string, string>,
		): Promise<Map<string, string>> => {
			let fitted = batch;
			let prompt = buildDeepDreamDistillPrompt(fitted);
			while (fitted.length > 1 && distillPayloadBytes(prompt) > budget) {
				fitted = fitted.slice(0, -1);
				prompt = buildDeepDreamDistillPrompt(fitted);
			}
			const payloadBytes = distillPayloadBytes(prompt);
			if (payloadBytes > budget) throw oversizedEntry(fitted[0], payloadBytes);
			const text = await runModel("distill", prompt, payloadBytes);
			const parsed = parseDeepDreamStatements(text, fitted);
			for (const [id, statement] of parsed) {
				statements.set(id, statement);
				also?.set(id, statement);
			}
			distillBatches += 1;
			ctx.onProgress?.({
				type: "distill",
				batch: distillBatches,
				entries: parsed.size,
				distilledTotal: statements.size,
			});
			throwIfAborted(ctx.signal);
			return parsed;
		};

		let candidates: DeepDreamCandidate[] = [];
		let stats: DeepDreamReportStats = zeroStats();
		const summaryOnlyIds: string[] = [];
		let reviewDistilledIds: ReadonlySet<string> = new Set();
		if (corpus.projects.length >= 2) {
			// 只把「压缩后真的会更小」的 entry 排进队列：压一条比表述上限还小的 entry 只会让视图变大。
			let pending = allEntries(corpus)
				.filter((entry) => deepDreamEntryBytes(entry) > DEEP_DREAM_STATEMENT_ESTIMATE_BYTES)
				.sort((a, b) => deepDreamEntryBytes(b) - deepDreamEntryBytes(a) || (a.id < b.id ? -1 : 1));
			while (view.byteLength > budget) {
				if (pending.length === 0) throw nothingLeftToDistil(view);
				const batch = planDeepDreamDistillBatch(pending, view.byteLength - budget, budget);
				const largestBytes = deepDreamEntryBytes(batch[0]);
				// 单条大于预算的 entry 无法成为任何一次调用的输入：这是数据问题，先点名，不发起请求。
				if (largestBytes > budget) throw oversizedEntry(batch[0], largestBytes);
				const parsed = await distillOnce(batch);
				const done = new Set(parsed.keys());
				pending = pending.filter((entry) => !done.has(entry.id));
				view = buildDeepDreamView(corpus, statements);
			}
			throwIfAborted(ctx.signal);

			const synthesis = await runModel("synthesis", buildDeepDreamSynthesisPrompt(corpus, view), view.byteLength);
			const draft = parseDeepDreamCandidates(synthesis).candidates;
			const draftIds = new Set(draft.map((candidate) => candidate.id));

			let reviewed: DeepDreamCandidate[] = [];
			if (draft.length > 0) {
				// 审核只看到结构有效的草案；空草案则没有第二轮，也绝不能把首轮草稿直接发布。
				// 审核轮必须看到每一条被引用 entry 的全文：先把它们的表述从审核视图里撤掉。
				const reviewStatements = new Map(statements);
				const cited = new Set(draft.flatMap((candidate) => candidate.evidence));
				for (const id of cited) reviewStatements.delete(id);
				let reviewView = buildDeepDreamView(corpus, reviewStatements);

				// 换回全文溢出时，先压缩未被引用的 entry —— 被引用的必须尽量以全文接受核对。
				while (reviewView.byteLength > budget) {
					throwIfAborted(ctx.signal);
					const uncited = allEntries(corpus).filter((entry) => !cited.has(entry.id) && !reviewStatements.has(entry.id));
					const batch = planDeepDreamDistillBatch(uncited, reviewView.byteLength - budget, budget);
					if (batch.length === 0) break;
					const largestBytes = deepDreamEntryBytes(batch[0]);
					if (largestBytes > budget) throw oversizedEntry(batch[0], largestBytes);
					await distillOnce(batch, reviewStatements);
					reviewView = buildDeepDreamView(corpus, reviewStatements);
				}

				if (reviewView.byteLength > budget) {
					// 仍装不下：按语料顺序逐条回退，装下就停。只有轮到一条没有表述的被引用 entry 时才补压，
					// 不为最终仍能以全文接受审核的 entry 白付一次模型调用，也不虚增压缩清单。
					const citedEntries = allEntries(corpus).filter((entry) => cited.has(entry.id));
					for (const entry of citedEntries) {
						if (reviewView.byteLength <= budget) break;
						throwIfAborted(ctx.signal);
						let statement = statements.get(entry.id);
						if (statement === undefined) {
							const parsed = await distillOnce([entry]);
							statement = parsed.get(entry.id);
						}
						if (statement === undefined) continue;
						reviewStatements.set(entry.id, statement);
						summaryOnlyIds.push(entry.id);
						reviewView = buildDeepDreamView(corpus, reviewStatements);
					}
					if (reviewView.byteLength > budget) throw nothingLeftToDistil(reviewView);
				}

				reviewDistilledIds = reviewView.distilledIds;
				const review = await runModel(
					"review",
					buildDeepDreamReviewPrompt(corpus, reviewView, draft),
					reviewView.byteLength,
				);
				reviewed = parseDeepDreamCandidates(review).candidates;
			}

			// 闸门仍对着完整语料校验，并拿到审核视图里的全部表述 ID：审核新增的引用也不能绕过原文核对。
			// 结果与报告的 summaryOnlyIds 仍只列草案已引用、审核最终只能看到表述的 entry。
			const gated = gateDeepDreamCandidates(reviewed, corpus, {
				draftIds,
				summaryOnlyIds: reviewDistilledIds,
			});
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
		const reportMode: DeepDreamReportMode =
			mode === "full"
				? { kind: "full" }
				: {
						kind: "distilled",
						corpusBytes: corpus.byteLength,
						maxCorpusBytes: budget,
						distilledIds: allEntries(corpus)
							.filter((entry) => statements.has(entry.id))
							.map((entry) => entry.id),
						summaryOnlyIds,
					};
		const report = renderDeepDreamReport({
			generatedAt: new Date().toISOString(),
			corpus,
			candidates,
			stats,
			mode: reportMode,
		});
		await writeDeepDreamReportAtomic(paths.report, report, ctx.signal);

		return {
			reportPath: paths.report,
			projectCount: corpus.projects.length,
			entryCount: entryCount(corpus),
			candidateCount: candidates.length,
			stats,
			mode,
			corpusBytes: corpus.byteLength,
			distilledEntryCount: statements.size,
			summaryOnlyCitedIds: summaryOnlyIds,
		};
	});

	if (result === null) {
		throw new Error(`deep-dream is already running in this process for ${paths.report}`);
	}
	return result;
}
