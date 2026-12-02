// workspace 成员目录的唯一来源：`pnpm-workspace.yaml` 的 `packages:` 段。
//
// 之前这些闸门读的是根 `package.json` 的 `workspaces` 字段；切到 pnpm 后那个字段没了，
// 闸门会「0 个 workspace」静默通过 —— 所以解析集中在这里，找不到成员就报错，而不是返回空数组。
//
// 只需要一串目录名，不做通用 YAML 解析：这文件由本仓维护，格式固定（`packages:` 下若干
// `  - <目录>`，其余是设置项与注释）。带通配符的条目直接报错：闸门要逐个包跑，静默跳过等于没有闸门。
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function workspaceDirs(root = repoRoot): string[] {
	const file = join(root, "pnpm-workspace.yaml");
	const lines = readFileSync(file, "utf8").split(/\r?\n/);
	const start = lines.findIndex((line) => line.trimEnd() === "packages:");
	if (start === -1) throw new Error(`${file}: 找不到顶层的 packages: 段`);

	const dirs: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line.trim() !== "" && !/^\s/.test(line)) break; // 下一个顶层设置项
		const match = /^\s*-\s+(.+?)\s*(?:#.*)?$/.exec(line);
		if (match === null) continue;
		const dir = match[1].replace(/^["']|["']$/g, "");
		if (dir.includes("*")) throw new Error(`${file}: 不支持通配 workspace（${dir}），请写全目录`);
		dirs.push(dir);
	}

	if (dirs.length === 0) throw new Error(`${file}: packages: 段是空的`);
	return dirs;
}
