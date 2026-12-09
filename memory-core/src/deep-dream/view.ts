import type { EntryMeta } from "../store/entry-file.js";
import type { DeepDreamCorpus, DeepDreamSourceEntry } from "./corpus.js";

/**
 * deep-dream 压缩模式的分析视图。
 *
 * 视图就是「语料 + 若干表述」：项目、entry 的 ID、顺序、`file` 与 `meta` 全部由程序从语料原样带
 * 过来，模型只提供被压缩 entry 的正文表述。因此视图里没有任何模型可以挪动的东西 —— 项目不会少一个、
 * entry 不会换 ID 或换位置，证据 ID 与语料始终对得上。
 *
 * `distilled` 标记是程序写入的唯一新字段：它只说明这条 entry 的正文是一段概述、引用时仍用它的 ID，
 * 不是模型输出的一部分。没有表述时视图与 `corpus.serialized` 逐字节相同（同一套顶层形状与键序、
 * 同一个 `JSON.stringify(..., null, 2)`），所以全量模式与压缩模式看到的是同一种文本。
 */

/** 一次构建的分析视图。 */
export interface DeepDreamView {
	/** 与语料同形状的 pretty JSON；已压缩 entry 的 body 是表述，并多一个 `"distilled": true` 字段。 */
	serialized: string;
	/** serialized 的 UTF-8 字节数。 */
	byteLength: number;
	/** 被压缩的 entry ID。 */
	distilledIds: ReadonlySet<string>;
}

/** entry 在语料形状下的投影：`projectId` 与 `rawHash` 从不进序列化文本。 */
function entryShape(entry: DeepDreamSourceEntry): { id: string; file: string; meta: EntryMeta; body: string } {
	return { id: entry.id, file: entry.file, meta: entry.meta, body: entry.body };
}

/**
 * 单条 entry 在语料形状下占的 UTF-8 字节数（`JSON.stringify(entry, null, 2)`，含 id/file/meta/body）。
 *
 * 与视图字节数同一把尺（UTF-8 字节，不是字符数），压缩队列才能按它排序、按它估算压缩能腾出多少。
 */
export function deepDreamEntryBytes(entry: DeepDreamSourceEntry): number {
	return Buffer.byteLength(JSON.stringify(entryShape(entry), null, 2), "utf8");
}

/**
 * 用表述替换对应 entry 的正文，得到分析视图。
 *
 * `statements` 里的每个 ID 都必须真实存在于语料：未知 ID 只可能来自写错的调用或过期的状态，
 * 静默忽略会让调用方以为自己压缩过的 entry 其实还是全文，视图字节数也不再可信。所以先整份校验、
 * 一次报出全部未知 ID，再产出一个字节都不含糊的视图。
 */
export function buildDeepDreamView(corpus: DeepDreamCorpus, statements: ReadonlyMap<string, string>): DeepDreamView {
	const unknown = [...statements.keys()].filter((id) => !corpus.entriesById.has(id));
	if (unknown.length > 0) {
		// 排序只为让错误文案稳定：同一份输入在任何机器上报出同一个顺序
		unknown.sort();
		throw new Error(`unknown entry id in the deep-dream statements: ${unknown.join(", ")}`);
	}

	const projects = corpus.projects.map((project) => ({
		id: project.id,
		label: project.label,
		entries: project.entries.map((entry) => {
			const statement = statements.get(entry.id);
			return {
				id: entry.id,
				file: entry.file,
				meta: entry.meta,
				body: statement ?? entry.body,
				// 标记按「有没有表述」写，不按表述内容写：空表述仍是一条已压缩的 entry
				...(statements.has(entry.id) ? { distilled: true } : {}),
			};
		}),
	}));

	// 与语料唯一的序列化出口同形状：键序与缩进都是契约，prompt 的字节预算建立在它上面
	const serialized = JSON.stringify({ projects }, null, 2);
	return {
		serialized,
		byteLength: Buffer.byteLength(serialized, "utf8"),
		distilledIds: new Set(statements.keys()),
	};
}
