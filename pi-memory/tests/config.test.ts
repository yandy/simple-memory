import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, modelConfigErrors, requiredModels, syncConfigErrors, PI_HOST_DEFAULTS, type SyncConfig } from "../src/config";

/**
 * pi 侧配置层只负责从 pi 的有效 settings 中取出 `extensionSettings.pi-memory`。
 *
 * 默认值、深合并语义、`~` 展开、模型/同步校验由 core 提供；全局/项目 settings 的文件位置、
 * 深合并与项目信任由 pi 的 SettingsManager 负责。
 */
const settingsWith = (memory: unknown) => ({ extensionSettings: { "pi-memory": memory } });
const configFrom = (memory: unknown = {}, platform?: NodeJS.Platform) => loadConfig(settingsWith(memory), { platform });

describe("loadConfig", () => {
	let globalDir: string;
	let projectDir: string;

	beforeEach(async () => {
		globalDir = await mkdtemp(join(tmpdir(), "mem-global-"));
		projectDir = await mkdtemp(join(tmpdir(), "mem-proj-"));
	});
	afterEach(async () => {
		await rm(globalDir, { recursive: true, force: true });
		await rm(projectDir, { recursive: true, force: true });
	});

	async function writeGlobalSettings(settings: unknown): Promise<void> {
		await writeFile(join(globalDir, "settings.json"), JSON.stringify(settings));
	}

	async function writeProjectSettings(settings: unknown): Promise<void> {
		await mkdir(join(projectDir, ".pi"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "settings.json"), JSON.stringify(settings));
	}

	async function loadFromFiles(trusted: boolean) {
		const manager = SettingsManager.create(projectDir, globalDir, { projectTrusted: trusted });
		return loadConfig(manager.getSettings());
	}

	describe("settings source", () => {
		it("reads extensionSettings.pi-memory from effective settings", async () => {
			const { config: cfg } = await configFrom({ memIndexMaxLines: 100 });
			expect(cfg.memIndexMaxLines).toBe(100);
		});

		it("ignores a legacy memory.json when settings has no extension section", async () => {
			await writeFile(join(globalDir, "memory.json"), JSON.stringify({ memIndexMaxLines: 1 }));
			expect((await loadFromFiles(true)).config.memIndexMaxLines).toBe(200);
		});

		it.each([
			{ settings: { memory: { memIndexMaxLines: 1 } } },
			{ settings: { extensionSettings: { memory: { memIndexMaxLines: 1 } } } },
			{ settings: { extensionSettings: { other: { memIndexMaxLines: 1 } } } },
		])("ignores the wrong settings location: $settings", async ({ settings }) => {
			expect((await loadConfig(settings)).config.memIndexMaxLines).toBe(200);
		});

		it.each([
			{ settings: settingsWith(null) },
			{ settings: settingsWith([]) },
			{ settings: settingsWith("x") },
			{ settings: { extensionSettings: null } },
			{ settings: { extensionSettings: [] } },
			{ settings: { extensionSettings: "x" } },
			{ settings: null },
			{ settings: [] },
			{ settings: "x" },
			{ settings: undefined },
		])("falls back to defaults for a malformed extension value: $settings", async ({ settings }) => {
			const loaded = await loadConfig(settings);
			expect(loaded.config.memIndexMaxLines).toBe(200);
			expect(loaded.host).toEqual(PI_HOST_DEFAULTS);
		});

		it("merges global and trusted project extension settings through pi", async () => {
			await writeGlobalSettings(
				settingsWith({ memIndexMaxLines: 100, sync: { enabled: false }, dream: { nudgeAfterSessions: 3 } }),
			);
			await writeProjectSettings(
				settingsWith({ memIndexMaxLines: 50, sync: { remote: "origin" }, dream: { nudgeAfterHours: 6 } }),
			);

			const loaded = await loadFromFiles(true);
			expect(loaded.config.memIndexMaxLines).toBe(50);
			expect(loaded.config.sync).toMatchObject({ enabled: false, remote: "origin" });
			expect(loaded.host).toEqual({ nudgeAfterSessions: 3, nudgeAfterHours: 6 });
		});

		it("excludes project extension settings when the project is not trusted", async () => {
			await writeGlobalSettings(settingsWith({ memIndexMaxLines: 100, dream: { nudgeAfterSessions: 3 } }));
			await writeProjectSettings(
				settingsWith({ memIndexMaxLines: 50, sync: { remote: "origin" }, dream: { nudgeAfterSessions: 1 } }),
			);

			const loaded = await loadFromFiles(false);
			expect(loaded.config.memIndexMaxLines).toBe(100);
			expect(loaded.config.sync.remote).toBe("");
			expect(loaded.host).toEqual({ nudgeAfterSessions: 3, nudgeAfterHours: 24 });
		});

		it("keeps valid project settings when global settings JSON is malformed", async () => {
			await writeFile(join(globalDir, "settings.json"), "this is not json");
			await writeProjectSettings(settingsWith({ memIndexMaxLines: 42 }));

			const loaded = await loadFromFiles(true);
			expect(loaded.config.memIndexMaxLines).toBe(42);
			expect(loaded.host).toEqual(PI_HOST_DEFAULTS);
		});
	});

	// ── 以下用例迁自 memory-core/tests/config.test.ts 的 describe("loadConfigFrom") ────────────────
	// 入参现在是已经由 pi 合并好的 settings；配置键、默认值与每条断言保持不变。

	it("returns defaults when no config is present", async () => {
		expect((await configFrom()).config.memIndexMaxLines).toBe(200);
	});

	// 包级 `enabled` 已不是 schema 的一部分。残留键会随 deepMerge 进入运行时对象（与 v1 的
	// maxTopicBytes 同例），但不得影响任何行为 —— `requiredModels` 仍然列出 dream，
	// 也就是「写 enabled: false 不再能免掉模型校验」。
	it("ignores a leftover top-level enabled key", async () => {
		const { config: cfg } = await configFrom({
			enabled: false,
			autoSurfacing: { enabled: false },
			dream: { model: "test/dream" },
		});

		expect(requiredModels(cfg)).toEqual([{ task: "dream", value: "test/dream" }]);
		expect(modelConfigErrors(cfg, () => true)).toEqual([]);
	});

	it("merges config over defaults", async () => {
		const { config: cfg } = await configFrom({ memIndexMaxLines: 100 });
		expect(cfg.memIndexMaxLines).toBe(100);
		expect(cfg.memIndexMaxBytes).toBe(25600); // unchanged default
	});

	it("nested deep-merge preserves sibling fields when one nested field is overridden", async () => {
		const { config: cfg } = await configFrom({ dream: { model: "deepseek/deepseek-v4-flash" } });
		expect(cfg.dream.model).toBe("deepseek/deepseek-v4-flash");
		// 同层兄弟键没被覆盖掉（`nudgeAfter*` 已归 pi，这里钉的是留在 core 的兄弟键）。
		expect(cfg.dream.thinkLevel).toBe("high");
	});

	// `~` 的两种形态：`~/…` 与裸 `~`。反斜杠形态的平台规则另见下面的 win32 用例。
	it("expands ~ in memoryDir, bare or with a subpath", async () => {
		for (const row of [
			{ input: "~/mymem", expected: join(homedir(), "mymem") },
			{ input: "~", expected: homedir() },
		]) {
			expect((await configFrom({ memoryDir: row.input })).config.memoryDir, row.input).toBe(row.expected);
		}
	});

	it("has autoSurfacing defaults", async () => {
		const { config: cfg } = await configFrom();
		expect(cfg.autoSurfacing).toEqual({
			enabled: true,
			thinkLevel: "off",
			maxFiles: 3,
			maxEntryBytes: 3072,
			maxInjectionBytes: 10240,
		});
	});

	it("has extractMemories defaults", async () => {
		const { config: cfg } = await configFrom();
		expect(cfg.extractMemories).toEqual({
			enabled: false,
			thinkLevel: "high",
			maxContextTokens: 2000,
			maxToolResultChars: 500,
			maxAssistantChars: 2000,
		});
	});

	it("lets config opt back into extractMemories", async () => {
		const { config: cfg } = await configFrom({ extractMemories: { enabled: true } });
		// 默认关闭只是默认值：显式 true 必须能覆盖它（deepMerge 的正路径）。
		expect(cfg.extractMemories.enabled).toBe(true);
		expect(cfg.extractMemories.thinkLevel).toBe("high");
		// 模型校验跟着开关走：开启后 extract 也要模型。
		expect(requiredModels(cfg).map((m) => m.task)).toContain("extractMemories");
	});

	it("propagates defaults.sessionPersistence to all tasks", async () => {
		const { config: cfg } = await configFrom({ defaults: { sessionPersistence: { enabled: true } } });
		expect(cfg.defaults?.sessionPersistence).toEqual({ enabled: true });
		expect(cfg.dream.sessionPersistence).toBeUndefined();
		expect(cfg.autoSurfacing.sessionPersistence).toBeUndefined();
		expect(cfg.extractMemories.sessionPersistence).toBeUndefined();
	});

	it("per-task sessionPersistence overrides defaults", async () => {
		const { config: cfg } = await configFrom({
			defaults: { sessionPersistence: { enabled: true } },
			dream: { sessionPersistence: { enabled: false } },
		});
		expect(cfg.defaults?.sessionPersistence).toEqual({ enabled: true });
		expect(cfg.dream.sessionPersistence).toEqual({ enabled: false });
	});

	it("per-task model overrides defaults.model", async () => {
		const { config: cfg } = await configFrom({
			defaults: { model: "deepseek/flash" },
			dream: { model: "tencent/glm" },
		});
		expect(cfg.dream.model).toBe("tencent/glm");
	});

	it("ships defaults.sessionPersistence disabled so headless sessions stay in memory", async () => {
		const { config: cfg } = await configFrom();
		expect(cfg.defaults).toEqual({ sessionPersistence: { enabled: false } });
		expect(cfg.dream.thinkLevel).toBe("high");
		expect(cfg.dream.sessionPersistence).toBeUndefined();
	});

	// 模型没有默认值：必须由用户显式配置，否则启动即报错
	it("ships no model default, so models must be configured explicitly", async () => {
		expect((await configFrom()).config.defaults?.model).toBeUndefined();
	});

	it("lets defaults.model provide the shared model", async () => {
		const { config: cfg } = await configFrom({ defaults: { model: "other/model" } });
		expect(cfg.defaults?.model).toBe("other/model");
	});

	it("has lock defaults", async () => {
		expect((await configFrom()).config.lock).toEqual({ timeoutMs: 5000, snapshotKeep: 5 });
	});

	it("inherits enabled sync by default", async () => {
		expect((await configFrom()).config.sync.enabled).toBe(true);
	});

	it("re-exports sync validation separately from fatal model validation", async () => {
		const { config: cfg } = await configFrom();
		const sync: SyncConfig = { ...cfg.sync, enabled: true, remote: "" };
		const withBadSync = { ...cfg, defaults: { model: "test/model" }, sync };

		// core 不内置宿主的文件名：pi 把它注入进去（生产路径见 `createPiSyncRuntime`）
		expect(syncConfigErrors(withBadSync, { configSource: "settings.json (extensionSettings.pi-memory)" })).toEqual([
			'sync is enabled but "sync.remote" is empty — set "sync.remote" to a git remote URL in settings.json (extensionSettings.pi-memory) (e.g. "git@github.com:you/project-memory.git") or disable sync by setting "sync.enabled": false in settings.json (extensionSettings.pi-memory)',
		]);
		expect(modelConfigErrors(withBadSync, () => true)).toEqual([]);
	});

	it("deep-merges the lock section, keeping the untouched sibling", async () => {
		const { config: cfg } = await configFrom({ lock: { timeoutMs: 1000 } });
		expect(cfg.lock).toEqual({ timeoutMs: 1000, snapshotKeep: 5 });
	});

	// v1 的 autoSurfacing.maxTopicBytes 语义是「一个 topic 文件的注入上限」，v2 的 maxEntryBytes 是
	// 「一条 entry 的注入上限」。旧键必须彻底失效：若它还生效，用户配置里的旧值会静默改变 v2 的注入预算。
	it("ignores the legacy autoSurfacing.maxTopicBytes key", async () => {
		const { config: cfg } = await configFrom({ autoSurfacing: { maxTopicBytes: 999 } });
		expect(cfg.autoSurfacing.maxEntryBytes).toBe(3072);
	});

	it("deep-merges the new extractMemories char limits", async () => {
		const { config: cfg } = await configFrom({ extractMemories: { maxToolResultChars: 200 } });
		expect(cfg.extractMemories).toEqual({
			enabled: false,
			thinkLevel: "high",
			maxContextTokens: 2000,
			maxToolResultChars: 200,
			maxAssistantChars: 2000,
		});
	});

	it("expands ~ only for win32 backslash forms", async () => {
		// 正斜杠形态两个平台都展开
		expect((await configFrom({ memoryDir: "~/mem" }, "linux")).config.memoryDir).toBe(join(homedir(), "mem"));
		// 反斜杠形态只在 win32 展开
		expect((await configFrom({ memoryDir: "~\\mem" }, "win32")).config.memoryDir).toBe(join(homedir(), "mem"));
		expect((await configFrom({ memoryDir: "~\\mem" }, "linux")).config.memoryDir).toBe("~\\mem");
	});

	// ── 宿主扩展位（pi 的 nudge 策略） ─────────────────────────────────────────
	// 两个键已离开 `MemoryConfig`，但用户可见的键名与默认值不变：它们仍从同一份
	// `extensionSettings.pi-memory` 的 `dream` 子树里读，只是落在 `host` 而不是 `config` 上。

	it("falls back to PI_HOST_DEFAULTS when config says nothing about nudging", async () => {
		expect((await configFrom()).host).toEqual(PI_HOST_DEFAULTS);
	});

	it("reads the nudge policy from the dream subtree", async () => {
		const { host } = await configFrom({ dream: { nudgeAfterSessions: 3 } });
		expect(host).toEqual({ nudgeAfterSessions: 3, nudgeAfterHours: 24 });
	});
});
