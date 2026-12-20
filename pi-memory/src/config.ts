import { DEFAULT_CONFIG, defaultMemoryRoot, expandTilde, type MemoryConfig, mergeConfig } from "@yandy0725/memory-core";

export type {
	AutoSurfacingConfig,
	DeepDreamConfig,
	DefaultsConfig,
	ExtractMemoriesConfig,
	MemoryConfig,
	ModelTask,
	SessionPersistenceConfig,
	SyncConfig,
	ThinkLevel,
} from "@yandy0725/memory-core";
/**
 * pi 侧的配置层只负责从宿主的有效 settings 中取出本扩展的配置段。
 *
 * 默认值、deep-merge 语义、`~` 展开、模型校验（`modelConfigErrors` / `requiredModels`）
 * 全部在 `@yandy0725/memory-core`，这里原样重导出，使 `index.ts` 与其余 pi 模块的 import 面不变。
 * core 不认识任何宿主的配置文件或扩展段：全局/项目 settings 的读取、合并与项目信任由 pi 完成。
 */
export {
	DEFAULT_CONFIG,
	defaultMemoryRoot,
	expandTilde,
	modelConfigErrors,
	pathConfigErrors,
	requiredModels,
	syncConfigErrors,
} from "@yandy0725/memory-core";

/** pi 的配置文件名；用户可见文案需要点名文件时使用。 */
export const PI_SETTINGS_FILE = "settings.json";

/** pi settings 中本扩展的顶层段名：`extensionSettings["pi-memory"]`。 */
export const PI_EXTENSION_SETTINGS_KEY = "pi-memory";

/**
 * pi 的**宿主扩展位**：不属于 core 的 `MemoryConfig`。
 *
 * dream 的触发策略（隔多少个会话 / 多少小时提醒）只有带 UI、有 `/dream` 命令的宿主才有意义，
 * core 不知道也不该知道。字段名与默认值属于**用户契约**：它们写在
 * `extensionSettings["pi-memory"].dream` 子树下（`{ "dream": { "nudgeAfterSessions": 3 } }`），
 * 值原样搬自 core 1.x 的 `DEFAULT_CONFIG.dream`。
 */
export interface PiHostConfig {
	nudgeAfterSessions: number;
	nudgeAfterHours: number;
}

/** 原样搬自 core 1.x 的 `DEFAULT_CONFIG.dream`：5 / 24 是用户契约，不得变化。 */
export const PI_HOST_DEFAULTS: PiHostConfig = { nudgeAfterSessions: 5, nudgeAfterHours: 24 };

/** `loadConfig` 的结果：core 的共享配置 + pi 自己的宿主配置，从同一份 overlay 得出。 */
export interface LoadedConfig {
	config: MemoryConfig;
	host: PiHostConfig;
}

/**
 * 从**已解析的** `extensionSettings["pi-memory"]` 对象（`{ dream?: {...} }` 形状）读出宿主配置。
 *
 * 白名单只认两个键，且只接受 `typeof === "number" && Number.isFinite(v)` 的值：字符串、`null`、
 * `NaN` / `Infinity`（后两个在 JSON 里写不出来，但这里的入参不只来自 `JSON.parse`）都落回
 * `PI_HOST_DEFAULTS`。**任何垃圾输入都不抛错** —— 配置是用户写的，读不懂时给默认值远比
 * 把一个启动错误糊在用户脸上有用。
 */
export function readPiHostConfig(overlay: unknown): PiHostConfig {
	const dream = (overlay as { dream?: unknown } | null | undefined)?.dream;
	const field = dream && typeof dream === "object" ? (dream as Record<string, unknown>) : {};
	const read = (key: keyof PiHostConfig): number => {
		const value = field[key];
		return typeof value === "number" && Number.isFinite(value) ? value : PI_HOST_DEFAULTS[key];
	};
	return { nudgeAfterSessions: read("nudgeAfterSessions"), nudgeAfterHours: read("nudgeAfterHours") };
}

export interface LoadConfigOptions {
	/** 只用于测试平台相关的 `~` 展开；默认 `process.platform`。 */
	platform?: NodeJS.Platform;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * 从 pi 的有效 settings 中安全取出 `extensionSettings["pi-memory"]`。
 *
 * 任一层缺失或不是对象（包括数组、字符串、`null`）都按空配置处理；未知的其它扩展段与顶层
 * `memory` 不读。settings 已由 pi 完成全局 → 可信项目的深合并，因此这里不再逐文件累积。
 */
function memoryOverlayFromSettings(settings: unknown): Record<string, unknown> {
	const extensionSettings = asRecord(asRecord(settings)?.extensionSettings);
	return asRecord(extensionSettings?.[PI_EXTENSION_SETTINGS_KEY]) ?? {};
}

/**
 * 起始值刻意用 `{ ...DEFAULT_CONFIG, memoryDir: defaultMemoryRoot() }` 的浅展开：嵌套子树在 overlay
 * 未触及处仍与 `DEFAULT_CONFIG` 共享引用（`mergeConfig` 只对真正被覆盖的子树建新对象）——
 * 这正是 1.x 的语义，不要改成深拷贝。
 *
 * `~` 展开在最后一步，`options.platform` 只影响展开规则（`~\` 只在 win32 展开，POSIX 上它是
 * 合法文件名）。宿主配置与 core 配置从**同一份** overlay 得出。
 */
export async function loadConfig(settings: unknown, options: LoadConfigOptions = {}): Promise<LoadedConfig> {
	const overlay = memoryOverlayFromSettings(settings);
	let cfg: MemoryConfig = { ...DEFAULT_CONFIG, memoryDir: defaultMemoryRoot() };
	cfg = mergeConfig(cfg, overlay);
	cfg.memoryDir = expandTilde(cfg.memoryDir, options.platform ?? process.platform);
	return { config: cfg, host: readPiHostConfig(overlay) };
}
