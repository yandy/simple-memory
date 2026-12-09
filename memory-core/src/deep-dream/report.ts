import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { withFsRetry } from "../store/fs-retry.js";
import type { DeepDreamCandidate } from "./candidates.js";
import type { DeepDreamCorpus } from "./corpus.js";

/**
 * deep-dream 候选报告的渲染与发布。
 *
 * 报告是这一整套分析**唯一**面向用户、可被复制的产物，因此这里只有两件事：把已经校验过的结构化字段
 * 确定性地排成 Markdown，以及把整份报告原子地换上盘。三条不可让步的语义：
 *
 * - **只写真实来源**：来源引用一律从 `corpus.entriesById` 反查，候选里出现语料外的 ID 就直接失败。
 *   报告一旦引用不存在的 entry，用户回查时看到的就是一段没发生过的证据。
 * - **不复制正文**：报告给的是项目、entry ID 与文件名，不是记忆正文。复制正文等于把候选报告变成
 *   第二份记忆，也是把敏感内容二次传播的机会。
 * - **覆盖范围必须如实**：项目数与 entry 数取自语料本身，只有真正做了分析时才写「完整覆盖」；
 *   项目不足时写「没有运行」，而不是把「什么都没分析」说成「没有候选」。语料超预算、最大的几条只以
 *   模型写的表述参与分析时，报告要写明这种模式、几条只以表述代表、哪些 entry 是它们。
 *
 * 复制块只含规则本身（标题、理由、证据都在块外），围栏长度按规则里最长的反引号串动态加长 ——
 * 否则规则自带的 ``` 会提前关掉围栏，用户复制到的就是半条规则。
 */

/** 一轮运行的分级计数。审核轮淘汰与程序闸门淘汰分开记：两者的原因不同，用户也需要区分。 */
export interface DeepDreamReportStats {
	/** 第一轮草案条数。 */
	drafted: number;
	/** 审核轮保留条数（进入程序闸门之前）。 */
	reviewKept: number;
	/** 审核轮淘汰条数。 */
	rejectedByReview: number;
	/** 程序证据闸门淘汰条数。 */
	rejectedByGate: number;
}

/**
 * 这一轮使用的分析模式。报告头部必须如实写出它：两种模式下「覆盖范围」的含义完全不同。
 *
 * - `full`：整份语料在预算以内，每条 entry 都以全文参与分析。
 * - `distilled`：语料超出预算，最大的 `distilledIds` 条在分析时只以模型写的表述代表自身；
 *   `summaryOnlyIds` 是审核轮**只能**看到表述的被引用 entry。
 */
export type DeepDreamReportMode =
	| { kind: "full" }
	| {
			kind: "distilled";
			corpusBytes: number;
			maxCorpusBytes: number;
			distilledIds: readonly string[];
			summaryOnlyIds: readonly string[];
	  };

/** deep-dream 在记忆根下的三个路径：目录、唯一报告、可选的调试会话目录。 */
export function deepDreamPaths(root: string): { dir: string; report: string; sessions: string } {
	const dir = join(resolve(root), "deep-dream");
	return { dir, report: join(dir, "CANDIDATES.md"), sessions: join(dir, "sessions") };
}

function plural(count: number, one: string, many: string): string {
	return count === 1 ? one : many;
}

/**
 * 给非负整数加千分位，只插逗号，不碰 `Intl`/`toLocaleString`。
 *
 * 报告是确定性字节：本地化会跟着运行主机的默认 locale 变（有的 locale 用间隔号或阿拉伯数字），
 * 同一份截图在两台机器上就会有不同的数字。字节量必须一眼能读，所以固定用 `,`。
 */
function groupDigits(value: number): string {
	return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function countEntries(corpus: DeepDreamCorpus): number {
	return corpus.projects.reduce((total, project) => total + project.entries.length, 0);
}

/**
 * 包住 `text` 的围栏：比正文里最长的反引号串还长一位，至少三个。
 *
 * 只加长不转义：转义会改写规则原文，而复制块里的规则必须与模型写的那一句逐字相同。
 */
function fenceFor(text: string): string {
	const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
	return "`".repeat(Math.max(3, longest + 1));
}

/**
 * 把一段文本压成单行：换行一律变成空格。
 *
 * 解析器只校验「非空白、不超长」，字段里可以带 `\n`。而报告是 Markdown —— 标题里一个换行就能让模型
 * 伪造出「来源行」「### C0x 标题」甚至一整段裸围栏，用户看到的结构就不再是渲染器写的那一套。
 * 归并成单行后，模型给的文本无论怎么换行都只能待在自己那一行里。
 *
 * 只替换换行，不 trim、不截断：字段的其余字符仍逐字保留。
 * `rule` 不经过这里 —— 它在围栏内，换行是它自己的一部分，复制块必须与模型写的逐字相同。
 */
function singleLine(text: string): string {
	return text.replace(/\r\n|\r|\n/g, " ");
}

/** 一条候选的来源行：只给 ID、项目与文件名，正文不在报告里出现。 */
function renderSources(
	candidate: DeepDreamCandidate,
	corpus: DeepDreamCorpus,
	labels: ReadonlyMap<string, string>,
): string {
	const projects = new Set<string>();
	const parts: string[] = [];
	for (const id of candidate.evidence) {
		const entry = corpus.entriesById.get(id);
		if (entry === undefined) {
			throw new Error(`Cannot render deep-dream report: candidate ${candidate.id} cites unknown entry ${id}`);
		}
		projects.add(entry.projectId);
		parts.push(`${entry.id} in ${entry.projectId} (${labels.get(entry.projectId) ?? entry.projectId}, ${entry.file})`);
	}
	return `- Cited evidence covers ${projects.size} ${plural(projects.size, "project", "projects")}: ${parts.join("; ")}`;
}

function renderCandidate(
	candidate: DeepDreamCandidate,
	corpus: DeepDreamCorpus,
	labels: ReadonlyMap<string, string>,
): string[] {
	const fence = fenceFor(candidate.rule);
	return [
		`### ${candidate.id} — ${singleLine(candidate.title)}`,
		"",
		`- Kind: ${singleLine(candidate.kind)}`,
		`- Rationale: ${singleLine(candidate.rationale)}`,
		renderSources(candidate, corpus, labels),
		"",
		// 复制块只含规则：用户要粘进全局规则的是这句话，不是标题、理由或证据。
		fence,
		candidate.rule,
		fence,
	];
}

/**
 * 头部第一段：这一轮跑了什么、覆盖到什么程度。两种模式只在这里分叉。
 *
 * 压缩模式同样**不采样、不跳过**：每条 entry 都被读过，区别只在「分析时代表它的是什么」——
 * 所以文案两头都要说清（几条只以表述代表、几条以全文参与），单复数跟真实计数走。
 */
function renderAnalysisLine(projectCount: number, entryCount: number, mode: DeepDreamReportMode): string {
	const projects = `${projectCount} non-empty ${plural(projectCount, "project", "projects")}`;
	const entries = `${entryCount} ${plural(entryCount, "memory entry", "memory entries")}`;
	if (mode.kind === "full") {
		return `Analysed ${projects} and ${entries} with complete coverage: every visible entry under \`git/\` and \`local/\` was included in full; nothing was sampled, skipped, or truncated.`;
	}
	const distilledCount = mode.distilledIds.length;
	// 理论上不会超过 entryCount（只会压缩存在过的 entry），取 max 是为了不把负数写进报告。
	const rest = Math.max(entryCount - distilledCount, 0);
	// 测得的字节带千分位；预算不用分隔符，它是用户配置里那个值，逐字回显才能直接对照。
	return `Analysed ${projects} and ${entries}. The full corpus (${groupDigits(mode.corpusBytes)} bytes) exceeded the ${mode.maxCorpusBytes}-byte budget, so this run used distilled mode: every entry was read; the ${distilledCount} largest ${plural(distilledCount, "entry", "entries")} ${plural(distilledCount, "was", "were")} represented during analysis by model-written summaries and the other ${rest} ${plural(rest, "was", "were")} included in full. Nothing was sampled or skipped. Every cited entry was checked against its full text.`;
}

/**
 * 压缩小节：每条被压缩的 entry 一行，按**语料顺序**列出 ID 与文件名。
 *
 * 顺序取自语料而不是调用方给的数组：用户是照着报告按项目逐条回查的，同一个项目的 entry 应该相邻。
 * 语料里查不到的 ID 直接失败 —— 与来源行同一条规矩，报告不能指向一个盘上不存在的文件。
 */
function renderDistilledEntries(corpus: DeepDreamCorpus, ids: readonly string[]): string[] {
	const wanted = new Set(ids);
	const found = new Set<string>();
	const lines: string[] = [];
	for (const project of corpus.projects) {
		for (const entry of project.entries) {
			if (!wanted.has(entry.id)) continue;
			found.add(entry.id);
			// 文件名来自磁盘（不是模型），但一个换行就能把一行变成两行：只归并换行，其余逐字保留。
			lines.push(`- \`${entry.id}\` — ${singleLine(entry.file)}`);
		}
	}
	const missing = ids.filter((id) => !found.has(id));
	if (missing.length > 0) {
		throw new Error(`Cannot render deep-dream report: distilled entry ${missing.join(", ")} is not in the corpus`);
	}
	return lines;
}

/**
 * 确定性渲染整份报告。同样的输入永远得到同样的字节（时间戳由调用方给，这里不读时钟）。
 */
export function renderDeepDreamReport(input: {
	generatedAt: string;
	corpus: DeepDreamCorpus;
	candidates: readonly DeepDreamCandidate[];
	stats: DeepDreamReportStats;
	mode: DeepDreamReportMode;
}): string {
	const { corpus, stats, mode } = input;
	const projectCount = corpus.projects.length;
	const entryCount = countEntries(corpus);
	const lines = ["# Deep Dream Candidates", "", `Generated: ${singleLine(input.generatedAt)}`, ""];

	// 少于两个非空项目时跨项目共性无从谈起：这一轮没有调用模型，报告也不能暗示分析发生过。
	if (projectCount < 2) {
		return [
			...lines,
			`Deep dream did not run: this memory root has ${projectCount} non-empty ${plural(projectCount, "project", "projects")} and ${entryCount} ${plural(entryCount, "memory entry", "memory entries")}, and cross-project patterns need at least 2 projects. No model was called, so there are no candidates and nothing to copy.`,
			"",
		].join("\n");
	}

	lines.push(
		renderAnalysisLine(projectCount, entryCount, mode),
		"",
		// 审核轮只能看到表述的被引用 entry：这直接关系到「每条被引用 entry 都按全文核对过」的可信度。
		...(mode.kind === "distilled" && mode.summaryOnlyIds.length > 0
			? [`The review saw these cited entries as summaries only: ${mode.summaryOnlyIds.join(", ")}.`, ""]
			: []),
		`- Drafted: ${stats.drafted}`,
		`- Kept after review: ${stats.reviewKept}`,
		`- Rejected by review: ${stats.rejectedByReview}`,
		`- Rejected by the evidence gate: ${stats.rejectedByGate}`,
		"",
		"## Candidates",
		"",
	);

	if (input.candidates.length === 0) {
		lines.push("No candidate reached the cross-project evidence threshold; there is nothing to copy.", "");
	} else {
		const labels = new Map(corpus.projects.map((project) => [project.id, project.label] as const));
		for (const candidate of input.candidates) {
			lines.push(...renderCandidate(candidate, corpus, labels), "");
		}
	}

	// 候选之后（没有候选时在「没有候选」那句之后）追加压缩小节：用户需要它来判断要不要拆分这些 entry。
	// 一条都没压缩时不写空小节：空的 `## Distilled entries` 只会让用户去找不存在的条目。
	if (mode.kind === "distilled") {
		const distilledEntries = renderDistilledEntries(corpus, mode.distilledIds);
		if (distilledEntries.length > 0) lines.push("## Distilled entries", "", ...distilledEntries, "");
	}
	return lines.join("\n");
}

/**
 * 原子替换报告：同目录临时文件 + rename 覆盖。
 *
 * 失败时目标文件**一个字节都没被碰过** —— 旧报告要么完整地留着，要么已被完整的新报告替换，
 * 不存在「写了一半的候选报告」。清理只针对本次自己造的临时文件（名字带随机 UUID），
 * 绝不删目标，也绝不去猜别的文件是不是自己的。
 *
 * 物理操作走 `withFsRetry`：Windows 上的杀软/索引器会用瞬时 `EPERM`/`EBUSY` 打断 rename，
 * 而这里重试的是发布本身，没有锁状态需要复原。
 */
export async function writeDeepDreamReportAtomic(
	path: string,
	content: string,
	signal?: AbortSignal,
): Promise<void> {
	const dir = dirname(path);
	// 临时名带随机 UUID，正常不会撞：不用 `wx` 是为了让重试直接重写同一个名字，
	// 而不是在「第一次写到一半」之后被自己的 `EEXIST` 挡住（那会把真正的 errno 换成假冲突）。
	const temp = join(dir, `${basename(path)}.${randomUUID()}.tmp`);
	await withFsRetry(() => mkdir(dir, { recursive: true }));
	try {
		await withFsRetry(() => writeFile(temp, content, "utf8"));
		// rename 是唯一的发布线性化点：它之前的任何取消都只清本次临时文件，旧报告必须原样保留。
		signal?.throwIfAborted();
		await withFsRetry(async () => {
			// 瞬时错误后的每次重试也是一次新的发布尝试，不能只在第一次 rename 前检查。
			signal?.throwIfAborted();
			await rename(temp, path);
		});
	} catch (error) {
		// 清理是 best-effort：它自己的失败不能顶掉真正要报的错误。
		await withFsRetry(() => rm(temp, { force: true })).catch(() => undefined);
		throw error;
	}
}
