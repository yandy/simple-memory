// 用法: node scripts/assert-pack-manifest.mjs <pnpm-pack-json> <memory-core|pi-memory|dsh-memory>
//
// `pnpm pack --json` 的输出断言：tarball 里到底有没有「装上就能跑」的东西。规则全部在
// `pack-manifest-contract.mjs` 里（三个包各一条契约），本文件只做四件事：
//
// 1. 读参数；
// 2. 从 `memory-core/package.json` 读期望版本 —— 适配层内置的 core 必须就是仓内这次验证的那份；
// 3. 解析 pack 清单并调用纯函数；
// 4. 打印结果。
//
// 规则不要写在这儿：CI 与本地都会跑这个脚本，第二份规则迟早会和第一份漂开。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE } from "./memory-core-deps-policy.mjs";
import { packedFilePaths, parsePackJson } from "./pack-json.mjs";
import { assertPackManifest } from "./pack-manifest-contract.mjs";

const [file, pkg] = process.argv.slice(2);
if (!file || !pkg) {
	throw new Error(
		"usage: node scripts/assert-pack-manifest.mjs <pnpm-pack-json> <memory-core|pi-memory|dsh-memory>",
	);
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const coreVersion = JSON.parse(readFileSync(join(repoRoot, "memory-core", "package.json"), "utf8")).version;

// `pnpm pack --json` 的 stdout 会混入生命周期脚本的输出，交给 pack-json.mjs 统一解析。
const pack = parsePackJson(readFileSync(file, "utf8"));

assertPackManifest(pack, pkg, coreVersion);

const files = packedFilePaths(pack, file);
const bundled = pkg === "memory-core" ? "" : `, bundled ${CORE}@${coreVersion}`;
console.log(`${pack.filename}: ${files.length} files OK (${pkg}${bundled})`);
