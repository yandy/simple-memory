import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { projectDirName, projectIdentity } from "@yandy0725/memory-core";

/**
 * Windows 数据根迁移提示。
 *
 * Windows 上的默认共享数据根从 `<home>\.local\share\simple-memory` 换成了
 * `%LOCALAPPDATA%\simple-memory`（其余平台的默认根仍是 `$XDG_DATA_HOME/simple-memory`，
 * 未设置时 `<home>/.local/share/simple-memory`）。**不自动迁移**：静默搬动用户数据比提示更危险
 * （两个宿主同时启动、搬动中途失败、`.lock` 与 `.backups` 被一起搬走都要额外处理）。
 *
 * 三处判断值得解释：
 *
 * - **只在 Windows 上提示**：其他平台的默认根没变，旧根与新根本来就是同一处，没有可搬的东西。
 * - **旧根与新根相等就沉默**：`XDG_DATA_HOME` 是显式覆盖，全平台优先 —— Windows 上设过它的人，
 *   旧根和新根是同一个目录，任何提示都会让他把目录搬到自己头上。这里用字符串比较而不是重新
 *   推导默认根，因为新根来自**配置生效后**的 `memoryDir`，只有调用方知道它最终是什么。
 * - **探测只用 `existsSync`**：不 mkdir、不碰 `MemoryStore`（store 的写入路径会建目录），
 *   因此看一眼状态不可能在磁盘上留下痕迹。
 * - **配置的根落在旧根里就只解释、不给命令**：`Move-Item <旧根> <旧根>/sub` 会被 PowerShell 拒绝
 *   （目录不能移进自己的子目录），给一条照抄就报错的命令比不给更糟。
 * - **命令自带执行时的存在性检查**：这里看到 `newDir` 不存在只代表**提示时刻**的状态，用户可能过几分钟
 *   才粘贴 —— 那期间别的会话或同步客户端完全可能建出目标目录。此时 `Move-Item <src> <dst>` 不报错，
 *   而是把 `src` 塞**进** `dst`（得到 `<dst>\<src>\…`）：数据落在预期之外，项目目录看着还是空的。
 *   所以在 `Move-Item` 前再 `Test-Path` 一次，让「目标已存在」变成显式失败而不是静默嵌套。
 *
 * 命令给的是 PowerShell：目标用户就在 Windows 上，粘贴进 PowerShell 即可。
 */
export interface DataRootHintOpts {
	/** 配置生效后、本项目应该住的地方。 */
	newDir: string;
	/** 配置生效后的根（`resolve(config.memoryDir)`），用来拼迁移命令。 */
	newRoot: string;
	/** 上一版的默认根（`xdgMemoryRoot()`），旧目录在它下面。 */
	previousRoot: string;
	cwd: string;
	/** 命名规则跟随的平台。默认 `process.platform`。 */
	platform?: NodeJS.Platform;
}

/** PowerShell 单引号字符串：内部 `'` 写成 `''`，否则路径含引号时命令不可照抄。 */
function psQuote(p: string): string {
	return `'${p.replaceAll("'", "''")}'`;
}

/**
 * `p` 是否落在 `base` 里（含 `base` 自身）：按**路径分量**比较，`/a/bc` 不算在 `/a/b` 里。
 * 大小写不敏感的比较刻意不做：Windows 路径大小写不敏感，但这里只用来挡「搬进自己的子目录」，
 * 用户配置里的大小写差异不影响这条判断。
 */
function isInside(p: string, base: string): boolean {
	return p === base || p.startsWith(base + sep);
}

/**
 * 旧根里有本项目的记忆、而配置生效后的目录还不存在时，返回一段可直接照抄的 PowerShell；
 * 其余情况一律返回 `null`（该沉默时必须沉默）。
 */
export async function detectMemoryRootMoveHint(opts: DataRootHintOpts): Promise<string | null> {
	const platform = opts.platform ?? process.platform;
	if (platform !== "win32") return null;
	// 旧根 == 新根：用户自己把根设成了同一处，没有可搬的东西。
	if (opts.previousRoot === opts.newRoot) return null;
	if (existsSync(opts.newDir)) return null;
	const { kind, key } = await projectIdentity(opts.cwd, platform);
	const previousDir = join(opts.previousRoot, kind, projectDirName(key, { platform }));
	if (!existsSync(previousDir)) return null;

	// 配置的根就在旧根里面（如 `<旧根>\sub`）：搬整根等于把旧根移进它自己的子目录，PowerShell 直接拒绝；
	// 也没有别的自动命令能表达这个意图，只能让用户自己把项目目录搬出去。
	if (isInside(opts.newDir, opts.previousRoot)) {
		return [
			`Note: found memories from the previous Windows data root at ${previousDir}. No automatic command for this layout:`,
			`the configured root ${opts.newRoot} sits inside the previous root ${opts.previousRoot} — move the files yourself.`,
		].join("\n");
	}

	// 新根已存在（别的项目先迁过来了）时只搬本项目子目录：`Move-Item <src> <dst>` 在 dst 已存在时
	// 会把 src 塞**进** dst（得到 `<dst>\<项目目录>\…`），而根不存在时搬整根才是缺的那一块。
	// 新根本身在旧根里时同样只能搬子目录 —— 搬整根又是一条会被拒绝的命令。
	const perProject = existsSync(opts.newRoot) || isInside(opts.newRoot, opts.previousRoot);
	const [from, to] = perProject ? [previousDir, opts.newDir] : [opts.previousRoot, opts.newRoot];
	const mkdirParent = dirname(to);
	return [
		`Note: found memories from the previous Windows data root at ${from}. Move them with:`,
		`  New-Item -ItemType Directory -Force -Path ${psQuote(mkdirParent)} | Out-Null`,
		// 提示时刻的检查不是粘贴时刻的检查：目标在这期间出现时，直接 `Move-Item` 会静默嵌套而不是报错。
		`  if (Test-Path -LiteralPath ${psQuote(to)}) { throw 'target already exists — rerun /memory for a fresh command' }`,
		`  Move-Item -LiteralPath ${psQuote(from)} ${psQuote(to)}`,
	].join("\n");
}
