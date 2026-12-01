import type { Dirent } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type EntryMeta, parseEntryFile } from "../store/entry-file.js";
import { isEntryFileNameForRead } from "../store/filename.js";
import { sha256Hex } from "../sync/hash.js";

/**
 * deep-dream 的语料收集：把 `<memoryDir>` 下**全部可见项目**的记忆读成一份确定性、可指纹化的快照。
 *
 * 这一层只做「读」：不调用模型、不写报告、不建锁、不建快照、不碰任何源项目。它产出的
 * `serialized` 就是之后每一轮 prompt 收到的完整文本，`fingerprint` 是发布前「源还是同一份源」的判据。
 *
 * 三条不可让步的语义：
 * - **只读一层**：只有 `<root>/git/<dir>/` 与 `<root>/local/<dir>/`。`.sync/repo`（远端暂存）、
 *   `.backups`、`sessions`、deep-dream 自己的输出目录都不是记忆，扫进来等于把同步中间态或上一次的
 *   报告当成用户记忆分析。
 * - **失败而不是隐瞒缺口**：目录枚举失败、entry 读不出来、frontmatter 解析不出、字节不是合法 UTF-8，
 *   都让整轮在模型调用之前失败。跳过一条坏 entry 会让报告声称「覆盖了全部记忆」，而实际漏了 ——
 *   这是这个功能最不能犯的错。
 * - **绝不跟随符号链接**：项目目录或 entry 文件上的链接会把语料换成根外（甚至远端）的内容，而
 *   deep-dream 的隐私边界正是「只读本机这个记忆根里的记忆」。
 */

/** 一个源 entry：稳定 ID + 原始字节哈希 + 共享解析器的结果。 */
export interface DeepDreamSourceEntry {
	/** 稳定来源 ID，如 `P002-E003`。排序固定，同一语料每次相同。 */
	id: string;
	/** 所属项目 ID（`P001`…）。证据闸门按它算「不同项目支持数」。 */
	projectId: string;
	/** 项目目录内的文件名（不含路径），用于改名检测与人工回查。 */
	file: string;
	/** 原始字节的 sha256（含 CRLF）：语义等价的 LF→CRLF 改动也会让它变。 */
	rawHash: string;
	meta: EntryMeta;
	body: string;
}

/** 一个非空项目。 */
export interface DeepDreamProject {
	/** `P001`…，按 `label` 排序后连续分配。 */
	id: string;
	/** `git/<encoded-dir>` 或 `local/<encoded-dir>`：目录名原样保留，不做反向解码。 */
	label: string;
	/** 项目目录的绝对路径。 */
	dir: string;
	entries: readonly DeepDreamSourceEntry[];
}

/** 一次收集的完整结果。 */
export interface DeepDreamCorpus {
	/** 解析后的记忆根。 */
	root: string;
	/** 非空项目，已排序；空项目（只有索引/临时文件）不在其中。 */
	projects: readonly DeepDreamProject[];
	/** 完整语料的 pretty JSON —— 就是之后要送进模型的那一份字节。 */
	serialized: string;
	/** `serialized` 的 UTF-8 字节数，与 `maxCorpusBytes` 同一把尺。 */
	byteLength: number;
	/** 源集合 + 原始字节的指纹；发布前用它判「源没变」。 */
	fingerprint: string;
	/** 证据校验按 ID 反查 entry。 */
	entriesById: ReadonlyMap<string, DeepDreamSourceEntry>;
	/** 本次收集生效的预算，`assertDeepDreamCorpusUnchanged` 复用时原样传回。 */
	maxCorpusBytes: number;
}

const PROJECT_KINDS = ["git", "local"] as const;

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 预算必须是正整数。
 *
 * 配置来自用户文件（或宿主的合并结果），`0`、负数、`NaN`、`Infinity` 与字符串都会在比较时给出
 * 荒谬结论（`NaN` 的比较恒为 false，等于「永不超预算」），所以先挡住它们，并且**在碰磁盘之前**挡：
 * 错的配置不该先跑一轮目录扫描再报错。
 */
function requirePositiveBudget(value: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new Error(`Invalid deepDream.maxCorpusBytes: expected a positive integer, got ${String(value)}`);
	}
	return value;
}

/**
 * 枚举一个目录，只有 `ENOENT` 降级成空结果。
 *
 * 「还没有 `git/` 目录」（从没在仓库里用过记忆的机器）与「目录读不出来」（权限、网络盘、I/O 错误）
 * 是两件事：前者是合法的空集合，后者若当成空集合，报告会声称「分析了全部项目」而实际什么都没读到。
 */
async function readDirectory(dir: string, what: string): Promise<Dirent[]> {
	return readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw new Error(`Cannot enumerate deep-dream ${what}: ${describeError(error)}`);
	});
}

interface PendingEntry {
	file: string;
	rawHash: string;
	meta: EntryMeta;
	body: string;
}

/** 项目目录内部：文件名口径与 store 读路径完全一致，内容按原始字节读。 */
async function readProjectEntries(
	project: { label: string; dir: string },
	platform: NodeJS.Platform,
): Promise<PendingEntry[]> {
	const names: string[] = [];
	for (const dirent of await readDirectory(project.dir, `entries of ${project.label}`)) {
		// 文件名口径复用读方向谓词：这里看不到 MEMORY.md、`.lock`、`.backups`，也看不到非 .md 文件。
		if (!isEntryFileNameForRead(dirent.name, platform)) continue;
		const path = join(project.dir, dirent.name);
		// `lstat` 看的是链接本身，不是它的目标：符号链接在这里被拒绝，之后既不会 stat 也不会 read 目标。
		const info = await lstat(path).catch((error: unknown) => {
			throw new Error(`Cannot read deep-dream entry ${project.label}/${dirent.name}: ${describeError(error)}`);
		});
		if (info.isSymbolicLink()) {
			throw new Error(`Refusing to read deep-dream entry ${project.label}/${dirent.name}: it is a symbolic link`);
		}
		// 目录、FIFO、socket 不是 entry：对 FIFO 调 readFile 会永久挂住整轮分析。
		if (!info.isFile()) continue;
		names.push(dirent.name);
	}
	// 稳定 ID 建立在文件名的码位序上（不是 localeCompare）：同一份语料在任何机器上都得到同一套 ID。
	names.sort();

	const entries: PendingEntry[] = [];
	for (const name of names) {
		const buffer = await readFile(join(project.dir, name)).catch((error: unknown) => {
			throw new Error(`Cannot read deep-dream entry ${project.label}/${name}: ${describeError(error)}`);
		});
		const text = buffer.toString("utf8");
		// 非法 UTF-8 会被 toString 折成 U+FFFD：往返不一致就说明原始字节不是合法 UTF-8。
		// 把替代字符发进 prompt，等于让模型分析一份谁也没写过的文本。
		if (!Buffer.from(text, "utf8").equals(buffer)) {
			throw new Error(`Cannot read deep-dream entry ${project.label}/${name}: not valid UTF-8`);
		}
		const parsed = parseEntryFile(text);
		if (!parsed) {
			throw new Error(`Cannot parse deep-dream entry ${project.label}/${name}: missing or invalid frontmatter`);
		}
		// rawHash 打的是**原始字节**：往返校验之后 `text` 的 UTF-8 编码与 `buffer` 逐字节相同，
		// 所以这里对文本做 sha256 等于对原文件做 sha256，CRLF 原样计入。归一只发生在 parseEntryFile
		// 里，绝不进指纹 —— 否则「语义没变、字节变了」的改动会被判成没变。
		entries.push({ file: name, rawHash: sha256Hex(text), meta: parsed.meta, body: parsed.body });
	}
	return entries;
}

function entryId(projectId: string, index: number): string {
	return `${projectId}-E${String(index + 1).padStart(3, "0")}`;
}

function projectId(index: number): string {
	return `P${String(index + 1).padStart(3, "0")}`;
}

/**
 * 收集完整语料。
 *
 * `platform` 只影响 entry 文件名的可见性（Windows 保留设备名在 win32 上不是可读 entry），
 * 与 `MemoryStore` 的读路径同口径；默认跟随本机平台。
 */
export async function collectDeepDreamCorpus(
	root: string,
	options: { maxCorpusBytes: number; platform?: NodeJS.Platform },
): Promise<DeepDreamCorpus> {
	const maxCorpusBytes = requirePositiveBudget(options.maxCorpusBytes);
	const platform = options.platform ?? process.platform;
	const base = resolve(root);

	const candidates: Array<{ label: string; dir: string }> = [];
	for (const kind of PROJECT_KINDS) {
		const parent = join(base, kind);
		for (const dirent of await readDirectory(parent, `project directory ${parent}`)) {
			if (dirent.isSymbolicLink()) {
				throw new Error(`Refusing to read deep-dream project ${kind}/${dirent.name}: it is a symbolic link`);
			}
			// 只有一层：项目目录本身。再深一层是项目内部结构，不在语料范围内。
			if (!dirent.isDirectory()) continue;
			candidates.push({ label: `${kind}/${dirent.name}`, dir: join(parent, dirent.name) });
		}
	}
	// 码位序（`git/Zebra` 在 `git/apple` 之前）：项目顺序决定 `P001…` 的分配，不能跟随 locale 或
	// readdir 的返回顺序，否则同一份语料在不同机器上会得到不同的 ID，指纹也就失去了可比性。
	candidates.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));

	const projects: DeepDreamProject[] = [];
	for (const candidate of candidates) {
		const pending = await readProjectEntries(candidate, platform);
		// 空项目不进语料：ID 只发给真正有记忆要分析的项目，编号连续。
		if (pending.length === 0) continue;
		const id = projectId(projects.length);
		projects.push({
			id,
			label: candidate.label,
			dir: candidate.dir,
			entries: pending.map((entry, index) => ({ ...entry, id: entryId(id, index), projectId: id })),
		});
	}

	// 唯一的序列化出口：两份输出（prompt 与指纹）都建立在同一份字节上，形状只在这里定义一次。
	const serialized = JSON.stringify(
		{
			projects: projects.map((project) => ({
				id: project.id,
				label: project.label,
				entries: project.entries.map((entry) => ({
					id: entry.id,
					file: entry.file,
					meta: entry.meta,
					body: entry.body,
				})),
			})),
		},
		null,
		2,
	);
	const byteLength = Buffer.byteLength(serialized, "utf8");
	if (byteLength > maxCorpusBytes) {
		// 不截断、不丢项目：只分析了一部分记忆却声称覆盖全部，比直接失败更糟。
		throw new Error(
			`the deep-dream corpus is ${byteLength} bytes (UTF-8), over the deepDream.maxCorpusBytes limit of ${maxCorpusBytes}; entries are never truncated, so remove memories or raise the limit`,
		);
	}

	// 指纹 = 项目标签 + entry ID + 文件名 + 原始字节哈希。
	// 文件名必须在内：ID 是按位置分配的，一个「排序位置不变、内容也不变」的改名不会改变 ID 与哈希。
	const fingerprint = sha256Hex(
		JSON.stringify({
			projects: projects.map((project) => [project.id, project.label]),
			entries: projects.flatMap((project) => project.entries.map((entry) => [entry.id, entry.file, entry.rawHash])),
		}),
	);

	const entriesById = new Map<string, DeepDreamSourceEntry>();
	for (const project of projects) {
		for (const entry of project.entries) entriesById.set(entry.id, entry);
	}

	return { root: base, projects, serialized, byteLength, fingerprint, entriesById, maxCorpusBytes };
}

/**
 * 发布前的源复核：重新收集并与首次指纹比较，不等就失败。
 *
 * 保证的是「发布内容严格对应所收集的那一份不可变语料，且发布前源集合仍与它一致」：新增、删除、
 * 改名、正文改动，以及**只把 LF 换成 CRLF** 的改动都会让指纹变化。这里不持锁、不建快照 ——
 * 源项目不因为一次分析被挡住读写，代价是必须在发布前再验一次。
 */
export async function assertDeepDreamCorpusUnchanged(corpus: DeepDreamCorpus): Promise<void> {
	const current = await collectDeepDreamCorpus(corpus.root, { maxCorpusBytes: corpus.maxCorpusBytes });
	if (current.fingerprint !== corpus.fingerprint) {
		throw new Error("deep-dream sources changed since collection; re-run the analysis to analyse the current memory set");
	}
}
