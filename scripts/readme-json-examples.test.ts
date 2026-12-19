import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const readmeNames = ["README.md", "README.zh.md"] as const;

for (const name of readmeNames) {
	test(`pi-memory/${name} 的每个 json 代码块都是严格 JSON`, async () => {
		const markdown = await readFile(new URL(`../pi-memory/${name}`, import.meta.url), "utf8");
		const blocks = [...markdown.matchAll(/```json\n([\s\S]*?)\n```/g)];
		assert.ok(blocks.length > 0, "README 至少应有一个 json 代码块");

		for (const [index, block] of blocks.entries()) {
			assert.doesNotThrow(
				() => JSON.parse(block[1]),
				`第 ${index + 1} 个 json 代码块无法被 settings.json 使用的严格 JSON 解析；把文件路径注释放到代码块外`,
			);
		}
	});
}
