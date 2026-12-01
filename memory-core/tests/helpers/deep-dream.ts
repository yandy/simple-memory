import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { serializeEntryFile, type EntryMeta } from "../../src/store/entry-file.js";
import { withFsRetry } from "../../src/store/fs-retry.js";
import type { ProjectKind } from "../../src/store/paths.js";

/**
 * deep-dream 语料测试的临时记忆根。
 *
 * **真实的部分**：真的临时目录、真的项目目录、真的 entry 文件 —— 目录发现、命名口径、UTF-8 校验与
 * 内容哈希都必须在真盘上看得见；假根会让「只读一层」「跳过 MEMORY.md」这类断言失去意义。
 * 只有「读不出来」的 errno 由用例注入（`node:fs/promises` 的 spy），因为真造不可读目录在 win32 上做不到。
 */
export interface DeepDreamFixture {
	root: string;
	cleanup: () => Promise<void>;
}

export async function createDeepDreamFixture(): Promise<DeepDreamFixture> {
	const root = await mkdtemp(join(tmpdir(), "am-deep-dream-"));
	// 所有调用方共用 Windows 瞬时占用重试；保留名文件仍由调用方在 cleanup 之前先删除。
	return { root, cleanup: () => withFsRetry(() => rm(root, { recursive: true, force: true })) };
}

/** 一条 entry 的默认 frontmatter；用例只覆盖自己关心的字段。 */
export function deepDreamEntryMeta(name: string, overrides: Partial<EntryMeta> = {}): EntryMeta {
	return {
		name,
		description: `${name} 的说明`,
		type: "feedback",
		created: "2026-11-20",
		modified: "2026-11-20T09:00:00.000Z",
		...overrides,
	};
}

/** 建一个一层项目目录：`<root>/git/<dirName>` 或 `<root>/local/<dirName>`。 */
export async function addDeepDreamProject(root: string, kind: ProjectKind, dirName: string): Promise<string> {
	const dir = join(root, kind, dirName);
	await mkdir(dir, { recursive: true });
	return dir;
}

/** 在项目目录里写一条合法 entry（经共享序列化器），返回落盘路径。 */
export async function addDeepDreamEntry(
	projectDir: string,
	fileName: string,
	options: { meta?: Partial<EntryMeta>; body?: string } = {},
): Promise<string> {
	const meta = deepDreamEntryMeta(fileName.replace(/\.md$/, ""), options.meta);
	return writeDeepDreamRaw(projectDir, fileName, serializeEntryFile(meta, options.body ?? "正文。"));
}

/** 原样写字节：非法 UTF-8、CRLF、坏 frontmatter 这类用例必须绕过序列化器。 */
export async function writeDeepDreamRaw(
	projectDir: string,
	fileName: string,
	data: string | Uint8Array,
): Promise<string> {
	const path = join(projectDir, fileName);
	await writeFile(path, data);
	return path;
}

/**
 * 整棵树的快照（每条：种类、相对路径、字节数、内容 sha256），用于断言收集过程零写入。
 * 分隔符统一成 `/`，win32 与 POSIX 得到同样的字符串；路径排序只为让失败报告可读。
 */
export async function listDeepDreamTree(root: string): Promise<string[]> {
	const lines: string[] = [];
	async function walk(dir: string): Promise<void> {
		for (const dirent of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, dirent.name);
			const rel = relative(root, path).split(sep).join("/");
			if (dirent.isDirectory()) {
				lines.push(`dir ${rel}`);
				await walk(path);
				continue;
			}
			const body = await readFile(path);
			lines.push(`file ${rel} ${body.byteLength} ${createHash("sha256").update(body).digest("hex")}`);
		}
	}
	await walk(root);
	return lines.sort();
}
