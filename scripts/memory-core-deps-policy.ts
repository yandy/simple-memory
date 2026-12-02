/**
 * 适配层（`pi-memory` / `dsh-memory`）对 `@yandy0725/memory-core` 的静态声明策略。
 *
 * 适配层把 core 当作工作区内的依赖并在发布包里内置一份（规范：
 * docs/superpowers/specs/2026-12-01-bundled-memory-core-design.md，D1/D4）。三条规则
 * 各自挡一种会静默通过的改法：
 *
 * 1. `dependencies[core]` 必须精确等于 `workspace:*`。caret 范围会让安装去 registry 取一份
 *    与仓内代码无关的 core；`workspace:^` 则暗示可以独立升级，而适配层与内置 core 是同一次
 *    验证的组合。
 * 2. `bundleDependencies` 必须精确等于 `[core]`：只写 `dependencies` 不写 bundled，tarball 里
 *    就没有 core；数组里混进宿主包会把 `@earendil-works/*` / `@deepseek-ai/*` 这类必须由宿主
 *    提供的包一起打进发布物。
 * 3. `devDependencies` 不得重复声明 core：那会制造第二份副本，让解析路径悄悄漂移。
 *
 * 纯函数，只读传入的 package.json 对象，不读文件、不执行命令 —— 由
 * `memory-core-deps.ts` 负责把真实文件读出来喂进来，测试也就能直接构造清单。
 */

/** 适配层依赖的中立包。 */
export const CORE = "@yandy0725/memory-core";

export interface CoreDependencyPackage {
	dependencies?: Record<string, string>;
	bundleDependencies?: unknown;
	devDependencies?: Record<string, string>;
}

/** 工作区内声明 core 的唯一合法范围。 */
const CORE_RANGE = "workspace:*";

/** 内置列表必须精确等于这一项。 */
const BUNDLED = [CORE];

const sameList = (a: unknown[], b: string[]): boolean =>
	a.length === b.length && a.every((value, index) => value === b[index]);

/**
 * 返回清单里与 core 的静态声明相关的问题；空数组表示全部合规。
 *
 * @param pkg 适配层的 package.json 内容
 * @param label 报错时用的包名（通常是 `pkg.name`）
 */
export function coreDependencyProblems(pkg: CoreDependencyPackage | null | undefined, label: string): string[] {
	const problems: string[] = [];

	const range = pkg?.dependencies?.[CORE];
	if (range === undefined) {
		problems.push(
			`${label}: dependencies 里没有 "${CORE}"。它必须在这里声明为 "${CORE_RANGE}"，` +
				`并以 bundleDependencies 内置进发布物；不要挪到 devDependencies。`,
		);
	} else if (range !== CORE_RANGE) {
		problems.push(
			`${label}: dependencies["${CORE}"] = "${range}"，应为 "${CORE_RANGE}"。` +
				`registry caret 范围会让安装去拉一份与仓内代码无关的 core（不再等发布、也不再随包内置）；` +
				`"workspace:^" 同理不合适 —— 适配层与内置 core 是同一次验证的组合。`,
		);
	}

	const bundled = pkg?.bundleDependencies;
	if (!Array.isArray(bundled)) {
		problems.push(
			`${label}: 缺少 bundleDependencies 数组。必须显式写成 ${JSON.stringify(BUNDLED)}，` +
				`否则打出来的 tarball 里没有 core，用户安装时会回退到 registry 上的副本。`,
		);
	} else if (!sameList(bundled, BUNDLED)) {
		const extra = bundled.filter((name) => name !== CORE);
		const why =
			extra.length > 0
				? `多出的 ${extra.join(", ")} 是宿主提供的包，内置它们会让扩展旁路宿主的模块映射`
				: "缺了 core 就等于没有内置";
		problems.push(
			`${label}: bundleDependencies = ${JSON.stringify(bundled)}，必须精确等于 ${JSON.stringify(BUNDLED)}：${why}。`,
		);
	}

	if (pkg?.devDependencies?.[CORE] !== undefined) {
		problems.push(
			`${label}: devDependencies 里出现了 "${CORE}" = "${pkg.devDependencies[CORE]}"。` +
				`它在 dependencies 里已经够用（workspace 会把它链接进 node_modules），重复声明只会` +
				`制造第二份副本，让「开发走源码」与「随包内置」两条路径漂移。`,
		);
	}

	return problems;
}
