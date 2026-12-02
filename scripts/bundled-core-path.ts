import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { CORE } from "./memory-core-deps-policy.ts";

/**
 * 断言解析到的 core 确实位于适配层自己的 bundled node_modules 内。
 * 两边都先 realpath：安装器可能用符号链接组织依赖，逻辑路径与真实路径不能直接混比。
 *
 * @param {string} corePath core 的包根或包内入口路径
 * @param {string} adapterPackageDir 安装后的适配层包目录
 */
export function assertBundledCorePath(corePath: string, adapterPackageDir: string): void {
	const realCorePath = realpathSync(corePath);
	const realAdapterDir = realpathSync(adapterPackageDir);
	const bundledCoreDir = resolve(realAdapterDir, "node_modules", ...CORE.split("/"));
	const fromBundledCore = relative(bundledCoreDir, realCorePath);
	const inside =
		fromBundledCore === "" ||
		(fromBundledCore !== ".." && !fromBundledCore.startsWith(`..${sep}`) && !isAbsolute(fromBundledCore));

	if (!inside) {
		throw new Error(
			`${CORE} 解析到了 ${realCorePath}，不在适配层 ${realAdapterDir} 的 bundled 目录 ${bundledCoreDir} 内`,
		);
	}
}
