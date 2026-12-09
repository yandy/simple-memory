import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** 数据根下的目录名：与仓库同名，用户 `ls` 一眼能反查到是哪个仓写的。 */
const MEMORY_DIR_NAME = "simple-memory";

/**
 * 宿主的思考/推理档位，**不透明字符串**：core 原样透传，不解释、不校验。
 * pi 的合法值是 `off|minimal|low|medium|high|xhigh`；dsh 的合法值按 provider 路线是数据
 * （DeepSeek 路线 `off|low|high|max`），所以 core 不能把它写成闭枚举。
 * 合法性由适配层在启动期用宿主的 resolve 接口校验。
 */
export type EffortLevel = string;
/** @deprecated pi 词汇，等价于 `EffortLevel`；保留是为了已发布适配层的类型重导出不破。 */
export type ThinkLevel = EffortLevel;

/** Session persistence configuration for headless memory-agent sub-sessions. */
export interface SessionPersistenceConfig {
	/** Enable disk persistence (default: false = in-memory). */
	enabled: boolean;
	/** Custom session directory. Defaults to `<project memory dir>/sessions/` (the resolved per-project directory under `memoryDir`). */
	sessionDir?: string;
}

/** Shared defaults that per-task configs inherit. Per-task fields override these. */
export interface DefaultsConfig {
	/** 共享模型：per-task 未指定时生效。**没有默认值** —— 必须由用户显式配置。 */
	model?: string;
	sessionPersistence?: SessionPersistenceConfig;
}

export interface AutoSurfacingConfig {
	enabled: boolean;
	model?: string;
	thinkLevel: EffortLevel;
	maxFiles: number;
	/**
	 * 单条 entry 注入正文的字节上限。
	 * v1 叫 `maxTopicBytes`（一个 topic 文件含多个 `##` 条目）；v2 一个 entry 一个文件，故改名。
	 * **旧键不再生效**（`deepMerge` 会把它挂到对象上，但没有任何代码读它）。
	 */
	maxEntryBytes: number;
	maxInjectionBytes: number;
}

export interface ExtractMemoriesConfig {
	/** 每轮自动提取。opt-in：默认 `false` —— 开启后每轮结束都会跑一次 headless 模型调用。 */
	enabled: boolean;
	model?: string;
	thinkLevel: EffortLevel;
	maxContextTokens: number;
	/** 渲染进 extract prompt 时，单条 tool_result 的字符上限。 */
	maxToolResultChars: number;
	/** 渲染进 extract prompt 时，单条 assistant 文本的字符上限。 */
	maxAssistantChars: number;
}

/**
 * 手动触发的 deep-dream 任务：读**全部**项目记忆做跨项目共性提炼，独立于单 store、单轮的
 * `runTask`。
 *
 * 刻意**不收** `enabled`：它不是启动任务集合里的成员（默认启动必需模型集合不变），「开」这件事
 * 就是用户显式触发那一次运行本身。`model` 回退 `defaults.model`，缺失时只在显式运行时报告可操作
 * 错误，不影响记忆层其余部分。
 */
export interface DeepDreamConfig {
	model?: string;
	thinkLevel: EffortLevel;
	/**
	 * 每一次模型调用所嵌入语料视图的字节预算（UTF-8），同时是全量与压缩模式的分界。
	 *
	 * 实测约 3.4 字节/token，默认值约合 62 万 token；规划更小上下文时按约 3.3 字节/token 保守估算。
	 * 它不声称精确对齐某个 tokenizer 的 token 数：prompt 与输出所需的余量仍由用户预留。
	 */
	maxCorpusBytes: number;
	/** 落盘子会话（回退 `defaults`）。只在带会话落盘能力的宿主上生效，其余宿主忽略此字段。 */
	sessionPersistence?: SessionPersistenceConfig;
}

/**
 * 跨设备同步的配置子树。
 *
 * 这里**只**收两个宿主共有的语义（core 的配置契约不收单宿主策略键，同 `dream` 的触发策略归宿主）：
 * 凡是只有一侧能可靠挂上的接线细节（比如退出时再推一次）就**不设键**，而不是设一个「配了不生效」的键。
 *
 * 本节不触碰文件系统：core 只给默认值与合并语义，配置由适配层从自己的配置源读出后交给 `mergeConfig`。
 */
export interface SyncConfig {
	/**
	 * 默认启用；显式 `false` 完全关闭同步。
	 *
	 * **必须是布尔值**，而且消费方一律按 `=== true` 判定：这是一道**开关边界**，不是类型洁癖。
	 * 配置从宿主的 JSON 直接合并进来（`mergeConfig` 不校验类型），而 `"false"` 这种字符串在 JS 里
	 * 是真值 —— 按真值判定就会把用户明写的「关」读成「开」，记忆继续往远端推，而校验出口还报「没问题」。
	 * 不为 `true` 时其余键一律不校验（见 `syncConfigErrors`）。
	 */
	enabled: boolean;
	/** git 远端 URL：只供首次初始化用；初始化之后的真相来源是暂存 clone 的 origin。 */
	remote: string;
	/** 远端的跟踪分支名。 */
	branch: string;
	/**
	 * 会话开始时自动收敛远端变更并补推（一轮 push 同时包含 pull 与发布）。
	 * 键名保留既有配置契约，不因为启动入口是 push 就改名；同样是 `=== true` 才算开（见 `enabled`）。
	 */
	pullOnStart: boolean;
	/** 写入后去抖自动发布。同样是 `=== true` 才算开（见 `enabled`）。 */
	pushOnWrite: boolean;
	/**
	 * 写入触发的静默期：静默期内的多条写入合并成一次推送（一轮 dream 写十几个文件 → 一次推送）。
	 * 它是**两个宿主共有**的语义（两边的写触发都按它去抖），所以属于 core；退出兜底那种只有一侧
	 * 能可靠挂上的接线细节则不设键。
	 */
	pushDebounceMs: number;
	/**
	 * 自动路径（会话开始的拉取、退出兜底的推）每次 git 子进程的时间上限。
	 * 与 `timeoutMs` 分两档是刻意的：自动路径被 await 在会话启动路径上，离线 / 连不上远端时若按
	 * 手动档计时，每开一次会话都要白等满 20s（一轮至少两次子进程）。自动档取短。
	 */
	autoTimeoutMs: number;
	/** 手动命令（用户正在等结果）每次 git 子进程的时间上限，比自动档宽。 */
	timeoutMs: number;
}

export interface MemoryConfig {
	/** Shared defaults for model and sessionPersistence. Per-task configs override. */
	defaults?: DefaultsConfig;
	memoryDir: string;
	/** Write capacity: max entries in MEMORY.md index. */
	memIndexMaxLines: number;
	/** Write capacity: max bytes of serialized MEMORY.md index. */
	memIndexMaxBytes: number;
	/**
	 * 注入截断：`memory_index` section 最多带多少**行**索引（默认 50）。
	 * 窗口取索引**最新**的一段（索引是纯时间序，见 `truncateIndexForInjection`），所以被丢掉的
	 * 永远是**最旧**的记忆。写入口径（`memIndexMaxLines`）刻意**不随**它收紧：索引里能留更多条目，
	 * 超窗口的部分只靠 auto-surfacing / `memory` 工具检索，不进 system prompt。
	 */
	memIndexInjectMaxLines: number;
	/** 注入截断：`memory_index` section 最多带多少**字节**（默认 16384 ≈ 50 条中文索引行的实测上界）。 */
	memIndexInjectMaxBytes: number;
	/**
	 * 两级锁的参数。结构与 `StoreConfig["lock"]` 逐字一致，因此可以原样传给
	 * `new MemoryStore({ ..., lock: config.lock })`。
	 * **没有** ttl / 心跳 / 接管字段：跨进程 `.lock` 永远只持毫秒且永不自动回收。
	 */
	lock: { timeoutMs: number; snapshotKeep: number };
	/**
	 * dream 任务本身：模型、思考档位、会话落盘。
	 * 触发它的**策略**（隔多少个会话 / 多少小时后提醒）是宿主知识，**不**在这里 —— 需要它的适配层
	 * 自己持有（pi 的 `PiHostConfig`），dsh 没有这套策略。
	 */
	dream: {
		model?: string;
		thinkLevel: EffortLevel;
		sessionPersistence?: SessionPersistenceConfig;
	};
	/**
	 * 手动 deep-dream 任务。**不是**启动必需项：默认启动校验（省略 `tasks`）绝不碰它，
	 * 命令按需校验模型。
	 */
	deepDream: DeepDreamConfig;
	sessionSearch: { maxSessions: number; maxMatches: number };
	autoSurfacing: AutoSurfacingConfig & {
		sessionPersistence?: SessionPersistenceConfig;
	};
	extractMemories: ExtractMemoriesConfig & {
		sessionPersistence?: SessionPersistenceConfig;
	};
	/**
	 * 跨设备同步。校验出口是 `syncConfigErrors`，**非** `modelConfigErrors`：后者被消费成
	 * 「整个记忆层不可用」，少写一个远端 URL 不该有这个代价（同设计里的降级铁律）。
	 */
	sync: SyncConfig;
}

export const DEFAULT_CONFIG: MemoryConfig = {
	// headless 子会话默认只在内存里跑：extract / dream / 侧查询都不该往用户的 sessions 目录里落盘。
	// **没有模型默认值**：model 必须由用户显式配置（defaults.model 或 per-task），否则会话启动即报错。
	defaults: { sessionPersistence: { enabled: false } },
	memoryDir: defaultMemoryRoot(),
	memIndexMaxLines: 200,
	memIndexMaxBytes: 25600,
	// 注入口径独立于写入口径（v2.3.0 起）：窗口只取索引**最新**的 50 行。
	// 16384 B ≈ 50 条中文索引行的实测上界（本机样本 221–321 B/行），保证「行数」才是真正生效的上限。
	memIndexInjectMaxLines: 50,
	memIndexInjectMaxBytes: 16384,
	lock: { timeoutMs: 5000, snapshotKeep: 5 },
	dream: { thinkLevel: "high" },
	// 手动任务：模型同样没有默认值（回退 defaults.model）；预算按每次模型调用嵌入的语料视图的 UTF-8 字节计。
	deepDream: { thinkLevel: "high", maxCorpusBytes: 2097152 },
	sessionSearch: { maxSessions: 10, maxMatches: 5 },
	autoSurfacing: {
		enabled: true,
		thinkLevel: "off",
		maxFiles: 3,
		maxEntryBytes: 3072,
		maxInjectionBytes: 10240,
	},
	extractMemories: {
		// 每轮结束都要跑一次 headless 模型调用，代价必须由用户显式承担：默认关闭。
		enabled: false,
		thinkLevel: "high",
		maxContextTokens: 2000,
		maxToolResultChars: 500,
		maxAssistantChars: 2000,
	},
	sync: {
		// 默认启用；未配置 remote 时只禁用同步并给出可操作的非致命错误，其余记忆功能照常。
		enabled: true,
		// 空 remote 只在 enabled 为真且尚未初始化时才算错（见 syncConfigErrors）。
		remote: "",
		branch: "main",
		pullOnStart: true,
		pushOnWrite: true,
		// 一轮 dream 写十几个文件 → 去抖后只推送一次。
		pushDebounceMs: 5000,
		// 自动档 5s / 手动档 20s：自动路径在会话启动上被 await，不能让离线把每次启动拖满。
		autoTimeoutMs: 5000,
		timeoutMs: 20000,
	},
};

/**
 * 需要显式模型的子任务。顺序固定：dream → deepDream → extractMemories → autoSurfacing
 * （校验信息按此顺序输出）。
 *
 * `deepDream` 是**手动任务**：只有调用方**显式**列举它时才参与校验（`requiredModels(cfg,
 * ["deepDream"])`），省略 `tasks` 的默认路径与既有三任务完全一致 —— 一条手动功能的模型配置
 * 不该把健康会话的启动变成失败。
 */
export type ModelTask = "dream" | "deepDream" | "extractMemories" | "autoSurfacing";

/**
 * 单 store、单轮回复编排能实现的任务：`TASKS` 注册表与 `MemoryTask.id` 只收这些。
 *
 * 排除 deep-dream 是刻意的：它跨项目、两轮、不写当前 store，硬塞进这张注册表会让「注册表即全部
 * 任务」这句话变成假的。
 */
export type OrchestratedModelTask = Exclude<ModelTask, "deepDream">;

/** 某任务的模型值：per-task 优先，其次共享的 defaults.model。宿主的状态命令也用它。 */
export function taskModel(cfg: MemoryConfig, task: ModelTask): string | undefined {
	// `?.`：`deepMerge` 把用户写的 `"dream": null` 原样带进来 —— 那时应该报「没有模型」，
	// 而不是抛 TypeError，把启动校验变成一句看不懂的初始化失败。
	return cfg[task]?.model ?? cfg.defaults?.model;
}

/** 校验顺序：dream → deepDream → extractMemories → autoSurfacing。 */
const MODEL_TASK_ORDER: readonly ModelTask[] = ["dream", "deepDream", "extractMemories", "autoSurfacing"];

/**
 * 会执行的任务及其模型值。
 *
 * `tasks`：适配层声明自己实现了哪些任务（如 dsh 本轮不实现 dream，就传 `["autoSurfacing"]`）。
 * 省略 = 既有行为不变（dream 恒在执行集合内，另两个按 `enabled`）；给定则**只**考虑这些任务，
 * dream 不再被强制加入，另两个仍按 `enabled` 过滤。顺序与调用方列举顺序无关，恒为
 * dream → deepDream → extractMemories → autoSurfacing。
 *
 * `deepDream` 是**手动任务**，也是唯一没有 `enabled` 的一项：它只在 `tasks` **显式**包含它时
 * 进入集合（`["deepDream"]` 即按需校验），省略 `tasks` 时永不加入。
 *
 * 缺省路径上**不是**逐字不变，唯一的例外（实现期已裁定）：`deepMerge` 会把用户写的
 * `"extractMemories": null` / `"autoSurfacing": null` 原样带进来，旧实现直接读 `.enabled` 会抛
 * `TypeError`，现在按 falsy 跳过该任务。这与 `taskModel` 对 `"dream": null` 的既有防御同一取向：
 * 配置读不懂时应给出「该任务关闭 / 没有模型」这种可读结果，而不是把启动校验变成一句看不懂的
 * 初始化失败。
 */
export function requiredModels(
	cfg: MemoryConfig,
	tasks?: readonly ModelTask[],
): Array<{ task: ModelTask; value: string | undefined }> {
	const out: Array<{ task: ModelTask; value: string | undefined }> = [];
	for (const task of MODEL_TASK_ORDER) {
		if (task === "deepDream") {
			// 手动任务：没有 `enabled`，只有调用方显式列举时才是必需模型。省略 `tasks` 保持旧的
			// 三任务行为，健康会话不会因为没配这条手动功能的模型而启动失败。
			if (tasks?.includes(task)) out.push({ task, value: taskModel(cfg, task) });
			continue;
		}
		if (tasks !== undefined && !tasks.includes(task)) continue;
		// dream 没有包级开关：进了候选即在执行集合内（省略 `tasks` 时它恒是候选）。另两个看 `enabled`。
		// 这里用 `?.`，与 `taskModel` 同理：`deepMerge` 会把用户写的 `"extractMemories": null` 原样带进来。
		if (task === "dream" || cfg[task]?.enabled) out.push({ task, value: taskModel(cfg, task) });
	}
	return out;
}

/**
 * 宿主配置来源的**中立**称呼。
 *
 * core 不认识任何宿主的配置文件（`memory.json`、cordis 行 config 都不在本包的词汇里），所以
 * 「该去哪儿改」类错误默认指向这个短语；适配层在自己的出口传 `configSource`，把它换成用户真正
 * 看得见的名字。这样 core 里不会出现宿主专有的文件名，宿主也不必靠反向 `replaceAll` 打补丁。
 *
 * 刻意不从 `src/index.ts` 导出：它不是给适配层用的默认值（宿主总知道自己的配置叫什么），
 * 只是本包内部的兜底。
 */
export const HOST_CONFIG_SOURCE = "the host configuration";

/**
 * 启动校验：空数组 = 通过。
 * `resolve` 由调用方注入（生产时是 `(v) => resolveModel(v, ctx.modelRegistry) !== undefined`），
 * 因此本函数不依赖 SDK 的 registry 类型，可用假 resolve 单测。
 * `tasks`：原样透传给 `requiredModels`（只校验列出的任务；`null` 子树跳过那个例外同上）。
 * `options.configSource`：错误文案里点名的配置来源，由适配层传入自己的叫法（默认见
 * `HOST_CONFIG_SOURCE`）。
 */
export function modelConfigErrors(
	cfg: MemoryConfig,
	resolve: (value: string) => boolean,
	tasks?: readonly ModelTask[],
	options: { configSource?: string } = {},
): string[] {
	const configSource = options.configSource ?? HOST_CONFIG_SOURCE;
	const errors: string[] = [];
	for (const { task, value } of requiredModels(cfg, tasks)) {
		if (value === undefined) {
			errors.push(`no model for ${task} — set "${task}.model" or "defaults.model" in ${configSource}`);
		} else if (!resolve(value)) {
			errors.push(`model "${value}" for ${task} is not resolvable (unknown id or missing credentials)`);
		}
	}
	return errors;
}

/**
 * 同步配置的校验出口，**非致命**（形状仿 `modelConfigErrors`，但刻意是另一个函数）。
 *
 * 为什么不并进 `modelConfigErrors`：那条路的唯一消费者会把配置错误当成「整个记忆层不可用」——
 * 不解析目录、不建 store、不注册工具、没有索引段。少写一个远端 URL 不该让用户丢掉全部记忆功能，
 * 所以收到非空列表的适配层只需把同步当成未启用并报出来，其余记忆功能照常。
 *
 * 显式 `enabled === false` 直接通过，不要求任何子键合法。其余情况下三个布尔键校验类型；
 * 其余键只在 `enabled === true` 时才检查：关掉的开关不该逼用户先去修它管辖的键。
 * 顺序固定：enabled → pullOnStart → pushOnWrite → remote → branch → pushDebounceMs → autoTimeoutMs
 * → timeoutMs；每条消息都点名键，便于直接改配置。
 * `options.initialized === true` 时本地 origin 已是远端真相来源，因此只放宽 remote 为空这一条，
 * 其余键与同意边界的校验完全不变。`options.configSource` 同 `modelConfigErrors`：文案里点名的配置
 * 来源由适配层传到，core 不内置宿主的文件名。
 */
export function syncConfigErrors(
	cfg: MemoryConfig,
	options: { initialized?: boolean; configSource?: string } = {},
): string[] {
	const configSource = options.configSource ?? HOST_CONFIG_SOURCE;
	const sync = cfg.sync;
	// 读不懂的子树（`deepMerge` 会把用户写的 `"sync": null`、甚至一个字符串原样带进来）按「未启用」
	// 处理，一条都不报：没有键可校验，也没有开关可开。不抛 TypeError 是底线。
	if (typeof sync !== "object" || sync === null) return [];
	// 显式关闭是最强门禁：子键无需合法，也不能再产生同步诊断。
	if (sync.enabled === false) return [];

	const errors: string[] = [];
	const enabled = sync.enabled === true;
	const disableSyncHint = `or disable sync by setting "sync.enabled": false in ${configSource}`;
	// 只说键名不够：用户得知道这是个 git 远端地址、长什么样。示例用仓里文档的通用形状。
	const remoteHint = `set "sync.remote" to a git remote URL in ${configSource} (e.g. "git@github.com:you/project-memory.git")`;
	// 三个布尔键按**类型**校验，不按真值：`"enabled": "false"` 在 JS 里是真值，
	// 只判真值的话用户明写的「关」会被当成「开」，而这个函数还返回空数组（= 配置没问题）。
	// 非法类型一律按关处理并报出来；开关本身已关时不重复附加关闭指引。
	for (const key of ["enabled", "pullOnStart", "pushOnWrite"] as const) {
		const value: unknown = sync[key];
		if (typeof value !== "boolean") {
			const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
			const action = enabled && key !== "enabled" ? ` — set a boolean value ${disableSyncHint}` : "";
			errors.push(`sync is disabled because "sync.${key}" must be true or false (got ${shown})${action}`);
		}
	}
	// 不是明确的 true 就到此为止：开关没开，它管辖的键不必逼用户先修（与消费方 `=== true` 同口径）。
	if (sync.enabled !== true) return errors;

	// 非字符串是类型错误，不是「空」；initialized 只豁免空字符串。先查类型，避免 `.trim()` 把校验变成崩溃。
	if (typeof sync.remote !== "string") {
		errors.push(
			`sync is enabled but "sync.remote" must be a string (got ${String(sync.remote)}) — ${remoteHint} ${disableSyncHint}`,
		);
	} else if (options.initialized !== true && sync.remote.trim() === "") {
		errors.push(`sync is enabled but "sync.remote" is empty — ${remoteHint} ${disableSyncHint}`);
	}
	if (typeof sync.branch !== "string") {
		errors.push(
			`sync is enabled but "sync.branch" must be a string (got ${String(sync.branch)}) — set a branch name ${disableSyncHint}`,
		);
	} else if (sync.branch.trim() === "") {
		errors.push(`sync is enabled but "sync.branch" is empty — set a branch name ${disableSyncHint}`);
	}
	for (const key of ["pushDebounceMs", "autoTimeoutMs", "timeoutMs"] as const) {
		const value: unknown = sync[key];
		// 类型也在这里查：`mergeConfig` 不校验类型，手写的配置里 `"5000"` 会一路传到定时器 /
		// 子进程的 budget 上，那时是一句看不懂的失败而不是一条可读错误。
		if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
			const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
			errors.push(
				`sync is enabled but "sync.${key}" must be a positive number of milliseconds (got ${shown}) — set a positive number of milliseconds ${disableSyncHint}`,
			);
		}
	}
	return errors;
}

/** 已通过启动校验的模型值；缺失时抛错（真正的守卫在适配层的会话启动路径上，这里是防御）。 */
export function requiredModel(cfg: MemoryConfig, task: ModelTask): string {
	const value = taskModel(cfg, task);
	if (value === undefined) {
		throw new Error(`no model for ${task} — set "${task}.model" or "defaults.model" in ${HOST_CONFIG_SOURCE}`);
	}
	return value;
}

/** Windows 盘符绝对路径（`C:\…` / `C:/…`）。 */
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
/** Windows UNC 路径（`\\server\share`），也覆盖 `\\?\` 扩展长度写法。 */
const WINDOWS_UNC_PATH = /^\\\\/;

/**
 * 路径类配置的校验出口：**空数组 = 通过**。
 *
 * 存在理由：`resolveMemoryDir()` 对 `memoryDir` 只做 `resolve()`，于是**另一个平台**写法的
 * 绝对路径会被静默改写成「相对当前工作目录」的路径：
 *
 * - POSIX 上 `"E:/shared/pi-memory"` → `<cwd>/E:/shared/pi-memory`；
 * - win32 上 `"/mnt/shared/pi-memory"` → `<当前盘>:\mnt\shared\pi-memory`
 *   （`win32.isAbsolute("/mnt/…")` 恰为 `true`，所以它不会被当成相对路径而报错）。
 *
 * 这不是可读失败而是**悄悄分叉出一个新记忆库** —— 用户看到的现象是「记忆全丢了」。所以它必须
 * 在会话启动时成为一条配置错误，而不是在半年后靠翻磁盘发现。
 *
 * 形态刻意与 `syncConfigErrors` / `modelConfigErrors` 不同：后者校验的是可选特性与模型，本函数
 * 只报「记忆会落到错的地方」这类**地址**错误，由适配层当致命错误处理（不建 store、不注册工具）。
 *
 * 注意本函数**只做字符串判断**、不做任何文件 IO（core 的 `config.ts` 不碰文件系统）：
 * 「根不可用」（存在但不是目录、悬空符号链接）属于解析期错误，由 `resolveMemoryDir()` 报出。
 *
 * `options.configSource` 同 `modelConfigErrors`：文案里点名的配置来源由适配层传入（默认见
 * `HOST_CONFIG_SOURCE`），core 不写宿主的文件名。
 */
export function pathConfigErrors(
	cfg: Pick<MemoryConfig, "memoryDir">,
	platform: NodeJS.Platform = process.platform,
	options: { configSource?: string } = {},
): string[] {
	const configSource = options.configSource ?? HOST_CONFIG_SOURCE;
	const value: unknown = cfg.memoryDir;
	if (typeof value !== "string") {
		// `mergeConfig` 不校验类型，手写的配置里 `"memoryDir": 5` 会一路传到 `resolve()` 才抛
		// TypeError。这里先把它变成一条点名键的错误。
		return [`"memoryDir" must be a string (got ${value === null ? "null" : typeof value})`];
	}
	if (value.trim() === "") {
		// 空串不是「没配」：`resolve("")` 是当前工作目录，记忆会写进**启动目录**里。
		return [`"memoryDir" is empty in ${configSource} — set a path (an empty value resolves to the working directory)`];
	}
	if (platform !== "win32") {
		if (WINDOWS_DRIVE_PATH.test(value) || WINDOWS_UNC_PATH.test(value)) {
			return [
				`"memoryDir" is a Windows path (${value}) but this is ${platform}: resolve() would turn it into a directory ` +
					`under the current working directory; set a path for this platform in ${configSource} ` +
					'(prefix it with "./" if you really mean a relative directory named like a drive)',
			];
		}
		return [];
	}
	// UNC 是合法的 Windows 绝对路径，必须先放行，再判断「以分隔符开头 = 盘符相对」。
	if (WINDOWS_UNC_PATH.test(value)) return [];
	if (value.startsWith("/") || value.startsWith("\\")) {
		return [
			`"memoryDir" is rooted at "${value[0]}" but this is win32: resolve() would place it on the current drive ` +
				`(${value}); set a drive-letter or UNC path in ${configSource}`,
		];
	}
	return [];
}

export function expandTilde(p: string, platform: NodeJS.Platform = process.platform): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	// `~\` 只在 Windows 上展开：POSIX 上 `~\foo` 是以 `~` 开头的合法文件名，
	// 改写它会破坏用户真实的路径。
	if (platform === "win32" && p.startsWith("~\\")) return join(homedir(), p.slice(2));
	return p;
}

function deepMerge<T>(base: T, over: Partial<T>): T {
	// biome-ignore lint/suspicious/noExplicitAny: generic deep merge
	const out: any = { ...base };
	for (const k of Object.keys(over) as (keyof T)[]) {
		// biome-ignore lint/suspicious/noExplicitAny: generic deep merge
		const ov = over[k] as any;
		// biome-ignore lint/suspicious/noExplicitAny: generic deep merge
		if (ov && typeof ov === "object" && !Array.isArray(ov) && typeof (out as any)[k] === "object") {
			// biome-ignore lint/suspicious/noExplicitAny: generic deep merge
			(out as any)[k] = deepMerge((out as any)[k], ov);
		} else if (ov !== undefined) {
			// biome-ignore lint/suspicious/noExplicitAny: generic deep merge
			(out as any)[k] = ov;
		}
	}
	return out;
}

/**
 * 把 `overlay` 深合并到 `base` 上：`undefined` 跳过、plain object 递归、数组整体替换、`null` 子树原样带入。
 * 返回**新对象**，不改 `base` —— 这是合并语义的**唯一**一份实现：适配层读文件、读行 config、
 * 读任何宿主侧的 overlay，都把它交给这里。core 不读任何配置文件。
 */
export function mergeConfig(base: MemoryConfig, overlay: unknown): MemoryConfig {
	return deepMerge(base, (overlay ?? {}) as Partial<MemoryConfig>);
}

/**
 * XDG 数据根：`$XDG_DATA_HOME/simple-memory`，未设置（或不是绝对路径）时 `<home>/.local/share/simple-memory`。
 *
 * 单独抽出来，是因为它有多个身份而不是 `defaultMemoryRoot` 的细节：非 Windows 平台的默认根，
 * 以及「上一版的数据根」（Windows 上今天还在 `$XDG_DATA_HOME/simple-memory` 或
 * `~/.local/share/simple-memory` 的人）。需要指出旧目录的地方都得用这一份公式，不能在别处抄一遍。
 *
 * `XDG_DATA_HOME` 是相对路径时按规范忽略：相对根会让「哪个项目用哪个目录」取决于 cwd，共享就失效了。
 * `env` 与 `home` 做成参数是为了可单测（沿用 `store/paths.ts` 的注入缝风格）。
 */
export function xdgMemoryRoot(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const xdg = env.XDG_DATA_HOME?.trim();
	const base = xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "share");
	return join(base, MEMORY_DIR_NAME);
}

/**
 * Windows 数据根：`%LOCALAPPDATA%\simple-memory`，缺失 / 空白 / 相对时回落 `<home>\AppData\Local\simple-memory`。
 */
function windowsMemoryRoot(env: NodeJS.ProcessEnv, home: string): string {
	const local = env.LOCALAPPDATA?.trim();
	return join(local && isAbsolute(local) ? local : join(home, "AppData", "Local"), MEMORY_DIR_NAME);
}

/**
 * 平台默认根：一条平台规则就是一条，没有跨平台优先级 —— Windows 上没人设 XDG，
 * 所以 `XDG_DATA_HOME` 在 win32 不参与计算；真设了的人由适配层的迁移提示接手（见 `xdgMemoryRoot`）。
 *
 * 这是「跨 harness 共享同一份记忆」的地基：任何宿主都必须独立算出**同一个**目录，所以规则里不能出现宿主名。
 *
 * 三个参数只为注入与单测存在（沿用 `store/paths.ts` 的注入缝风格）：纯字符串判断，不碰文件系统。
 */
export function defaultMemoryRoot(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
	platform: NodeJS.Platform = process.platform,
): string {
	return platform === "win32" ? windowsMemoryRoot(env, home) : xdgMemoryRoot(env, home);
}
