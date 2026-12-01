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
 *   项目不足时写「没有运行」，而不是把「什么都没分析」说成「没有候选」。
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

/** deep-dream 在记忆根下的三个路径：目录、唯一报告、可选的调试会话目录。 */
export function deepDreamPaths(root: string): { dir: string; report: string; sessions: string } {
	const dir = join(resolve(root), "deep-dream");
	return { dir, report: join(dir, "CANDIDATES.md"), sessions: join(dir, "sessions") };
}

function plural(count: number, one: string, many: string): string {
	return count === 1 ? one : many;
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
 * 确定性渲染整份报告。同样的输入永远得到同样的字节（时间戳由调用方给，这里不读时钟）。
 */
export function renderDeepDreamReport(input: {
	generatedAt: string;
	corpus: DeepDreamCorpus;
	candidates: readonly DeepDreamCandidate[];
	stats: DeepDreamReportStats;
}): string {
	const { corpus, stats } = input;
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
		`Analysed ${projectCount} non-empty ${plural(projectCount, "project", "projects")} and ${entryCount} ${plural(entryCount, "memory entry", "memory entries")} with complete coverage: every visible entry under \`git/\` and \`local/\` was included in full; nothing was sampled, skipped, or truncated.`,
		"",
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
		return lines.join("\n");
	}

	const labels = new Map(corpus.projects.map((project) => [project.id, project.label] as const));
	for (const candidate of input.candidates) {
		lines.push(...renderCandidate(candidate, corpus, labels), "");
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
