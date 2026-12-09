import type { DeepDreamCorpus } from "./corpus.js";

/**
 * 模型两轮输出的**防御式解析**与**程序证据闸门**。
 *
 * 这一层不接受任何「模型说它对」的说法：结构损坏整轮失败，单条可疑只淘汰那一条，证据支持集合
 * 一律从语料里的真实 entry ID 重新计算。设计取向是宁缺毋滥 —— 多淘汰一条有效候选只是少一条建议，
 * 放过一条编造的证据则会让报告把「模型以为的共性」当成用户真实记忆的结论。
 *
 * 输出形状与两轮 prompt 是同一份契约（见 `prompt.ts`）：`{ "candidates": [...] }`，候选 ID 为
 * `C01`…`C08`，`kind` 只有四种。这里不导出到公开入口 —— 编排属于之后的运行层。
 */

/** 一轮最多接受的候选数；也是 `C01`…`C08` 的上界。 */
export const DEEP_DREAM_MAX_CANDIDATES = 8;

/** 候选类别：跨项目经验、项目约定、工作纪律、用户偏好。 */
export type DeepDreamKind = "experience" | "convention" | "discipline" | "user-preference";

/** 一条通过结构校验的候选。`evidence` 里的 ID 是否真实由闸门判断。 */
export interface DeepDreamCandidate {
	id: string;
	title: string;
	rule: string;
	kind: DeepDreamKind;
	rationale: string;
	evidence: string[];
}

/**
 * 字段长度上限，单位是 **UTF-16 code unit**（即 `String.prototype.length`），与 JSON 里的
 * 字符计数口径一致，也与 `slice` 的语义一致。超限一律拒绝，绝不截断：截断后的规则可能是另一条
 * 意思，而且用户会以为自己看到的是模型写的原话。
 */
const LIMITS = { title: 100, rule: 1200, rationale: 600 } as const;

/** 一条候选最多列出的证据条数。项目数不足门槛由闸门算，不由模型自报。 */
const MAX_EVIDENCE = 5;

/** 候选 ID 只允许 `C01`…`C08`：上限与 `DEEP_DREAM_MAX_CANDIDATES` 是同一个 8。 */
const CANDIDATE_ID = /^C0[1-8]$/;

const KINDS: ReadonlySet<string> = new Set<DeepDreamKind>([
	"experience",
	"convention",
	"discipline",
	"user-preference",
]);

/** 只允许一段 JSON 或一个 ```json 代码块；两块各带一小段说明也被拒。 */
const JSON_FENCE = /^```json[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/i;

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 取出 JSON 文本。
 *
 * 只认两种编码：裸 JSON，或**唯一一个** ```json 代码块。散文、解释、第二段代码块一律算整轮失败 ——
 * 模型的「顺便说明」里经常含有与 JSON 冲突的结论，靠正则去抠其中的 `{` 只会把两份说法混成一份。
 */
function extractJsonText(text: string): string {
	const trimmed = text.trim();
	if (!trimmed.startsWith("```")) return trimmed;
	const fenced = JSON_FENCE.exec(trimmed);
	if (fenced === null) {
		throw new Error("deep-dream output must be raw JSON or a single ```json fenced block, with no surrounding prose");
	}
	return fenced[1];
}

function parseJsonObject(text: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(extractJsonText(text));
	} catch (error) {
		// 不回显原文：整轮输出可能很长，也可能带着记忆正文里的敏感片段。
		throw new Error(`deep-dream output is not valid JSON: ${describeError(error)}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("deep-dream output must be a JSON object with a candidates array");
	}
	return parsed as Record<string, unknown>;
}

/**
 * 读一个「必填、非空白、不超长」的文本字段；不合格返回 `null`。
 *
 * 不 trim 返回值：候选正文原样保留，报告里呈现的就是模型写的那一句。空白字符串与超长字符串
 * 直接判为无效，不做补全或截断。
 */
function readTextField(raw: Record<string, unknown>, key: keyof typeof LIMITS): string | null {
	const value = raw[key];
	if (typeof value !== "string") return null;
	if (value.trim().length === 0 || value.length > LIMITS[key]) return null;
	return value;
}

/** 证据必须是 1…5 个非空字符串；ID 是否真实存在、是否同项目，留给闸门。 */
function readEvidence(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_EVIDENCE) return null;
	const evidence: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || item.trim().length === 0) return null;
		evidence.push(item);
	}
	return evidence;
}

/**
 * 校验一条候选。
 *
 * 只取六个契约字段，其余键（例如模型自报的 `support` / `projects`）被忽略：支持数不进结果，
 * 也就不可能被下游误当成证据。重复 ID、越界 ID、未知类别、空字段、超长字段、证据形状不合法
 * 都返回 `null`，由调用方计入 `invalid`。
 */
function readCandidate(raw: unknown, seen: ReadonlySet<string>): DeepDreamCandidate | null {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;

	const id = record.id;
	if (typeof id !== "string" || !CANDIDATE_ID.test(id) || seen.has(id)) return null;

	const kind = record.kind;
	if (typeof kind !== "string" || !KINDS.has(kind)) return null;

	const title = readTextField(record, "title");
	const rule = readTextField(record, "rule");
	const rationale = readTextField(record, "rationale");
	const evidence = readEvidence(record.evidence);
	if (title === null || rule === null || rationale === null || evidence === null) return null;

	return { id, title, rule, kind: kind as DeepDreamKind, rationale, evidence };
}

/**
 * 解析一轮模型输出。
 *
 * 整轮失败（抛错）只给三类：JSON 本身不可解析、顶层不是 `{ candidates: [...] }`、候选条数超过
 * `DEEP_DREAM_MAX_CANDIDATES`。数量检查先于单条校验 —— 超限说明模型没有遵守输出预算，这一轮的
 * 其余结论也不可信，不能靠「跳过第 9 条」蒙过去。
 *
 * 单条失败只跳过该条并计入 `invalid`：一条坏候选不该抹掉同桌的其它有效候选。
 */
export function parseDeepDreamCandidates(text: string): { candidates: DeepDreamCandidate[]; invalid: number } {
	const payload = parseJsonObject(text);
	const rawCandidates = payload.candidates;
	if (!Array.isArray(rawCandidates)) {
		throw new Error("deep-dream output must be a JSON object with a candidates array");
	}
	if (rawCandidates.length > DEEP_DREAM_MAX_CANDIDATES) {
		throw new Error(
			`deep-dream output has ${rawCandidates.length} candidates, over the limit of ${DEEP_DREAM_MAX_CANDIDATES}`,
		);
	}

	const candidates: DeepDreamCandidate[] = [];
	const seen = new Set<string>();
	let invalid = 0;
	for (const raw of rawCandidates) {
		const candidate = readCandidate(raw, seen);
		if (candidate === null) {
			invalid += 1;
			continue;
		}
		seen.add(candidate.id);
		candidates.push(candidate);
	}
	return { candidates, invalid };
}

/**
 * 支持门槛：语料里非空项目总数 ≥ 3 时要求 3 个不同项目，否则要求 2 个。
 *
 * 只有两个项目时「2/2」才构成跨项目共性；只有一个或零个项目时门槛是 2，任何候选都过不去 ——
 * 这比另写一条 `projects.length < 2` 的分支更不容易漏。门槛只看项目**总数**，不看引用率：
 * 缺少某个项目的记忆不是反对证据。
 */
function minimumProjects(corpus: DeepDreamCorpus): number {
	return corpus.projects.length >= 3 ? 3 : 2;
}

/**
 * 证据是否真的成立：ID 必须存在、必须来自不同项目、条数不超过 5、不同项目数达到门槛。
 *
 * 支持集合完全由 `entriesById` 反查得到，模型自报的支持数不存在于候选对象里，也就无法参与判断。
 * 同一项目出现两次即淘汰整条候选：那正是「同一项目的多条记忆伪装成共性」的形状，而不是可以
 * 内部去重的冗余 —— 去重会把一条本该被拒的候选洗成合格候选。
 */
function evidenceSupported(evidence: readonly string[], corpus: DeepDreamCorpus, required: number): boolean {
	if (evidence.length === 0 || evidence.length > MAX_EVIDENCE) return false;
	const projects = new Set<string>();
	for (const id of evidence) {
		const entry = corpus.entriesById.get(id);
		if (entry === undefined) return false;
		if (projects.has(entry.projectId)) return false;
		projects.add(entry.projectId);
	}
	return projects.size >= required;
}

/**
 * 程序证据闸门：不依赖模型判断的那一半。
 *
 * - `draftIds` 只由第一轮草案构成，审核轮新增的 ID 在这里被淘汰；
 * - `summaryOnlyIds` 是审核轮只看到**模型写的摘要**、没有看到原文的那些 entry；候选的证据里
 *   命中一条即淘汰，因为报告要能如实说「每一条被引用的 entry 都对着原文核过」；
 * - 证据真实性、项目去重与动态门槛见 `evidenceSupported`；
 * - 淘汰是逐条的，顺序不变，有效候选不会被坏邻居牵连。
 *
 * `summaryOnlyIds` 只可能在压缩模式下非空：全文模式下审核轮看到的是语料原文，这个集合始终为空，
 * 因此规则不会触发，闸门结果与只有前两条规则时完全一致。
 *
 * 这里不重写候选文本：收紧措辞是审核轮的职责，闸门只决定留或不留。
 */
export function gateDeepDreamCandidates(
	candidates: readonly DeepDreamCandidate[],
	corpus: DeepDreamCorpus,
	options: { draftIds?: ReadonlySet<string>; summaryOnlyIds?: ReadonlySet<string> } = {},
): { candidates: DeepDreamCandidate[]; dropped: number } {
	const required = minimumProjects(corpus);
	const summaryOnlyIds = options.summaryOnlyIds;
	const kept: DeepDreamCandidate[] = [];
	let dropped = 0;
	for (const candidate of candidates) {
		if (options.draftIds !== undefined && !options.draftIds.has(candidate.id)) {
			dropped += 1;
			continue;
		}
		const citesSummaryOnly =
			summaryOnlyIds !== undefined && summaryOnlyIds.size > 0 && candidate.evidence.some((id) => summaryOnlyIds.has(id));
		if (citesSummaryOnly) {
			dropped += 1;
			continue;
		}
		if (!evidenceSupported(candidate.evidence, corpus, required)) {
			dropped += 1;
			continue;
		}
		kept.push(candidate);
	}
	return { candidates: kept, dropped };
}
