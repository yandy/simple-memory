// `pnpm pack --json` 的输出解析。
//
// 注意：pnpm 的 stdout 不是纯 JSON —— `prepack` / `postpack` 这些生命周期脚本的输出会排在 JSON 之前
// （实测 pnpm 12；`--json` 不会关掉它们，`--silent` 也一样）。所以按「取最后一段顶层 JSON」解析，
// 而不是直接 `JSON.parse(stdout)`。
//
// 形状（pnpm 12）：
//   { name, version, filename, integrity, size, files: [{ path }], manifest: {...} }
// `filename` 是绝对路径；`files` 只有 `path`（npm 的还有 size/mode）。

export interface PackManifest {
	name?: string;
	version?: string;
	filename: string;
	integrity?: string;
	size?: number;
	files: Array<{ path: string }>;
	manifest?: {
		dependencies?: Record<string, string>;
		bundleDependencies?: unknown;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

/** 从 `pnpm pack --json` 的 stdout 里取出唯一的那个 pack 清单对象。 */
export function parsePackJson(stdout: string): PackManifest {
	const text = stdout.trim();
	const candidates: string[] = [];
	const lastBrace = text.lastIndexOf("\n{");
	if (lastBrace !== -1) candidates.push(text.slice(lastBrace + 1));
	candidates.push(text);
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as PackManifest | PackManifest[];
			// `pnpm pack` 单个包直接给对象；npm 给数组，带 `-w` 时还可能是以包名为键的对象。
			if (Array.isArray(parsed)) return parsed[0];
			return parsed;
		} catch {
			// 试下一个候选
		}
	}
	throw new Error(`pnpm pack --json 的 stdout 里没有完整的 JSON：${stdout.slice(-300)}`);
}

/** 校验并返回 pack 清单里的文件路径列表。 */
export function packedFilePaths(manifest: PackManifest | null | undefined, label = "pack --json"): string[] {
	if (manifest?.files === undefined) throw new Error(`${label} 的输出里没有文件清单`);
	return manifest.files.map((entry) => entry.path);
}
