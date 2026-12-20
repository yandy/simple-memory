/**
 * index wiring — config errors
 *
 * harness 必须排在本文件其他 import 之前：它注册了 `vi.mock`，顺序错了 mock 不生效。
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePi, DISK_INDEX, expectedDir, fakeRegistry, loadConfigMock, resetWiringMocks, resolveMemoryDirMock, runTaskMock, sectionsEvent, setupSession, uiCtx, uiWith } from "./helpers/wiring-harness";
import memoryFactory from "../index";
import { loadConfig } from "../src/config";




describe("index wiring — config errors", () => {
	let s: Awaited<ReturnType<typeof setupSession>>;

	beforeEach(async () => {
		s = await setupSession();
		resetWiringMocks();
	});

	afterEach(async () => {
		await s.cleanup();
	});



	// Plan E/next #2(a)：配置错误的重启必须把上一 session 的 memoryDir 清掉 —— 光靠状态块只能
	// 证明「memoryDir 与 store 至少有一个被清了」（`/memory` 的守卫是 `||`），所以这里再用
	// `/memory unlock` 钉一次 memoryDir 本身：它拿到的必须是**本 cwd** 的目录，而不是上一
	// session 的 dirA（否则会去删错项目的锁，真事故）。
	// ── Plan D（D1）：配置错误启动的会话状态（unlock / 状态行）与跨 session 复位 ──────
	it("/memory after a misconfigured restart never reports or unlocks the previous session's dir", async () => {
		// C 之后「不同 cwd → 不同目录」由真实 memoryDir + cwd 派生得出，这个用例因此比原来更实：
		// unlock 拿到的必须是**本 cwd** 的目录，否则会去删错项目的锁（真事故）。
		const cwdB = await mkdtemp(join(tmpdir(), "mem-wiring-b-"));
		const dirB = expectedDir(s.memoryDirRoot, cwdB);
		await mkdir(dirB, { recursive: true });
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		const ctxB = () => s.uiCtx({ cwd: cwdB, hasUI: true, ui: { notify, confirm, setStatus: vi.fn() } });
		const lock = JSON.stringify({ pid: process.pid, hostname: "h", startedAt: "x", op: "dream" });
		try {
			const { pi, commands, handlers } = createFakePi();
			memoryFactory(pi as any);
			await handlers["session_start"][0]({}, s.uiCtx()); // healthy @ 本 session 的目录

			await s.writeConfig({ defaults: { sessionPersistence: { enabled: false } } });
			await handlers["session_start"][0]({}, s.uiCtx({ cwd: cwdB }));

			await commands["memory"].handler("", ctxB());

			expect(notify).toHaveBeenCalledTimes(1);
			expect(notify.mock.calls[0][1]).toBe("info");
			expect(notify.mock.calls[0][0].split("\n")).toEqual([
				"Memory: misconfigured",
				"Dir: not initialized",
				'- no model for dream — set "dream.model" or "defaults.model" in settings.json (extensionSettings.pi-memory)',
				'- no model for autoSurfacing — set "autoSurfacing.model" or "defaults.model" in settings.json (extensionSettings.pi-memory)',
			]);
			expect(notify.mock.calls[0][0]).not.toContain(s.dir);

			// 两个目录各放一把锁：unlock 只能动本 cwd 的那把
			await writeFile(join(s.dir, ".lock"), lock, "utf8");
			await writeFile(join(dirB, ".lock"), lock, "utf8");
			notify.mockClear();

			await commands["memory"].handler("unlock", ctxB());

			expect(notify.mock.calls[0]).toEqual(["Memory lock removed.", "info"]);
			expect(await readdir(dirB)).not.toContain(".lock");
			expect(await readdir(s.dir)).toContain(".lock");
		} finally {
			await s.writeConfig({ defaults: { model: "test/model", sessionPersistence: { enabled: false } } });
			await rm(cwdB, { recursive: true, force: true });
		}
	});

	// Plan E/next #2(b)：`/dream` 的守卫是 `!config || !memoryDir || !activeStore`。store 残留
	// 会真的对上一 session 的目录起一轮 dream（而不只是打错一行状态）。
	it("/dream refuses right after a misconfigured restart instead of dreaming the old dir", async () => {
		// `/dream` 的守卫是 `!config || !memoryDir || !activeStore`：store 残留会真的对上一
		// session 的目录起一轮 dream（而不只是打错一行状态）。
		const cwdB = await mkdtemp(join(tmpdir(), "mem-wiring-b-"));
		const notify = vi.fn();
		// confirm 必须返回 true：它若为假值，即使没复位 store、守卫放行，`/dream` 也会先在
		// `!ok` 处 return —— `runTaskMock` 的断言就成了假承重（review Minor #2/#3）。
		const confirm = vi.fn().mockResolvedValue(true);
		const ctxB = () => s.uiCtx({ cwd: cwdB, hasUI: true, ui: { notify, confirm, setStatus: vi.fn() } });
		try {
			const { pi, commands, handlers } = createFakePi();
			memoryFactory(pi as any);
			await handlers["session_start"][0]({}, s.uiCtx()); // healthy @ 本 session 的目录

			await s.writeConfig({ defaults: { sessionPersistence: { enabled: false } } });
			await handlers["session_start"][0]({}, s.uiCtx({ cwd: cwdB }));

			await commands["dream"].handler("", ctxB());

			expect(notify).toHaveBeenCalledWith("Memory not initialized.", "info");
			expect(runTaskMock).not.toHaveBeenCalled();
		} finally {
			await s.writeConfig({ defaults: { model: "test/model", sessionPersistence: { enabled: false } } });
			await rm(cwdB, { recursive: true, force: true });
		}
	});

	it("disables only sync for sync config errors and keeps the store, tool, and index healthy", async () => {
		await s.writeConfig({ sync: { enabled: true, remote: "" } });
		const notify = vi.fn();
		const { pi, tools, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		await expect(handlers["session_start"][0]({}, s.uiCtx(uiWith(notify)))).resolves.toBeUndefined();

		expect(tools).toHaveLength(1);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][1]).toBe("error");
		expect(notify.mock.calls[0][0]).toContain("pi-memory sync error:");
		expect(notify.mock.calls[0][0]).toContain('sync is enabled but "sync.remote" is empty');
		expect(notify.mock.calls[0][0]).not.toContain("pi-memory config error:");

		const event = sectionsEvent();
		await handlers["before_agent_start"][0](event, s.uiCtx());
		expect(event.systemPromptOptions.sections["memory_index"]).toBe(DISK_INDEX);
		await expect(tools[0].execute("sync-config-list", { action: "list" }, undefined, undefined, undefined)).resolves.toBeDefined();

		notify.mockClear();
		await commands["memory"].handler("", s.uiCtx(uiWith(notify)));
		expect(notify.mock.calls[0][0]).toContain(`Dir: ${s.dir}`);
		expect(notify.mock.calls[0][0]).toContain('sync is enabled but "sync.remote" is empty');
		expect(notify.mock.calls[0][0]).not.toContain("Memory: misconfigured");
	});

	it("keeps explicitly disabled sync silent even when every child value is invalid", async () => {
		await s.writeConfig({
			sync: {
				enabled: false,
				pullOnStart: "no",
				pushOnWrite: 1,
				remote: 42,
				branch: "",
				pushDebounceMs: 0,
				autoTimeoutMs: "auto",
				timeoutMs: null,
			},
		});
		const notify = vi.fn();
		const { pi, tools, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		await expect(handlers["session_start"][0]({}, s.uiCtx(uiWith(notify)))).resolves.toBeUndefined();

		expect(notify).not.toHaveBeenCalled();
		expect(tools).toHaveLength(1);
		await commands["memory"].handler("", s.uiCtx(uiWith(notify)));
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][0]).not.toContain("Sync:");
		await expect(
			tools[0].execute("disabled-sync-list", { action: "list" }, undefined, undefined, undefined),
		).resolves.toBeDefined();
	});

	// ── 模型校验（设计 §2）─────────────────────────────────────────────
	it("reports missing models and does not initialise anything", async () => {
		await s.writeConfig({ defaults: { sessionPersistence: { enabled: false } }, autoSurfacing: { enabled: true } });
		const notify = vi.fn();
		const { pi, tools, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		await handlers["session_start"][0]({}, s.uiCtx(uiWith(notify)));

		expect(tools).toHaveLength(0);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][1]).toBe("error");
		expect(notify.mock.calls[0][0].split("\n")).toEqual([
			"pi-memory config error:",
			'- no model for dream — set "dream.model" or "defaults.model" in settings.json (extensionSettings.pi-memory)',
			'- no model for autoSurfacing — set "autoSurfacing.model" or "defaults.model" in settings.json (extensionSettings.pi-memory)',
		]);

		// `Memory: misconfigured` + 同样的错误行，且不解析目录
		await commands["memory"].handler("", s.uiCtx(uiWith(notify)));
		const status = notify.mock.calls[1][0].split("\n");
		expect(status.slice(0, 2)).toEqual(["Memory: misconfigured", "Dir: not initialized"]);
		expect(status.slice(2)).toEqual([
			'- no model for dream — set "dream.model" or "defaults.model" in settings.json (extensionSettings.pi-memory)',
			'- no model for autoSurfacing — set "autoSurfacing.model" or "defaults.model" in settings.json (extensionSettings.pi-memory)',
		]);
	});


	it("reports a configured model that cannot be resolved", async () => {
		// 三种形状都必须落进同一个配置错误态：未知 id、模型存在但没凭据、有别的可用模型时精确匹配失败。
		const rows = [
			{
				name: "unknown id",
				dreamModel: "nope/nope" as string | undefined,
				registry: fakeRegistry(["test/model"]),
				check: (text: string, row: string) =>
					expect(text, row).toBe(
						'pi-memory config error:\n- model "nope/nope" for dream is not resolvable (unknown id or missing credentials)',
					),
			},
			{
				name: "no credentials (nothing available)",
				dreamModel: undefined,
				// getAll 认得 test/model，getAvailable 里没有它 = 模型存在但没凭据
				registry: fakeRegistry(["test/model"], []),
				check: (text: string, row: string) =>
					expect(text, row).toContain('model "test/model" for dream is not resolvable'),
			},
			{
				// 上一条走的是 resolveModel 的「一个可用模型都没有」早退；这一条让 getAvailable 非空，
				// 真正走到「精确匹配只认 available 集合 → 模糊匹配也匹不上」那条路径（同样是 missing
				// credentials）。两行不是重复，别把它们合并掉。
				name: "getAll but not getAvailable while other models are available",
				dreamModel: undefined,
				registry: fakeRegistry(["test/model", "other/thing"], ["other/thing"]),
				check: (text: string, row: string) =>
					expect(text, row).toContain(
						'model "test/model" for dream is not resolvable (unknown id or missing credentials)',
					),
			},
		];

		for (const row of rows) {
			// 逐行写进扩展配置：`undefined` 会被 JSON.stringify 丢掉，正好等于「没配这个键」。
			await s.writeConfig({ dream: { model: row.dreamModel } });
			const notify = vi.fn();
			const { pi, tools, handlers } = createFakePi();
			memoryFactory(pi as any);

			await handlers["session_start"][0]({}, s.uiCtx({ ...uiWith(notify), modelRegistry: row.registry }));

			expect(tools, row.name).toHaveLength(0);
			expect(notify.mock.calls[0][1], row.name).toBe("error");
			row.check(notify.mock.calls[0][0], row.name);
		}
	});


	it("turns an initialisation failure into the config error state", async () => {
		// 目录解析本身炸了（HOME 不可写 / git 探测抛错）：§7.4 允许的一次性失败注入
		resolveMemoryDirMock.mockRejectedValueOnce(new Error("no writable home"));
		const notify = vi.fn();
		const { pi, tools, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		await expect(handlers["session_start"][0]({}, s.uiCtx(uiWith(notify)))).resolves.toBeUndefined();

		expect(tools).toHaveLength(0);
		expect(notify.mock.calls[0][1]).toBe("error");
		expect(notify.mock.calls[0][0]).toBe(
			"pi-memory config error:\n- Failed to initialize memory: no writable home",
		);
		await commands["memory"].handler("", s.uiCtx(uiWith(notify)));
		expect(notify.mock.calls[1][0].split("\n")[0]).toBe("Memory: misconfigured");
	});


	// 宿主契约之外的抛错（registry 既没有 getAvailable 也没有 getAll，或 loadConfig 里的
	// pi.getSettings 炸了）必须在**复位之后**才发生：否则 session_start 一抛出，三条复位路径一条都
	// 不会跑，上一 session 的 store / memoryDir 就留在**已注册**的 `memory` 工具背后 ——
	// 项目 B 的 agent 能写进项目 A 的目录（Plan C ledger R51）。
	it("clears the previous session's state when the model registry violates the contract", async () => {
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		const ctxUI = () => s.uiCtx({ hasUI: true, ui: { notify, confirm, setStatus: vi.fn() } });
		const { pi, tools, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		// ① 健康会话：工具已注册、store 已建
		await handlers["session_start"][0]({}, ctxUI());
		expect(tools).toHaveLength(1);
		notify.mockClear();

		// ② 换一个既没有 getAvailable 也没有 getRegisteredProviderIds 的 registry：resolveModel 里
		//    `registry.getAvailable()` 直接 TypeError。session_start 不得 reject，而是落到同一个配置错误态。
		await expect(
			handlers["session_start"][0]({}, { ...ctxUI(), modelRegistry: { find: () => undefined } as any }),
		).resolves.toBeUndefined();
		expect(notify.mock.calls[0][1]).toBe("error");
		expect(notify.mock.calls[0][0]).toContain("pi-memory config error:\n- Failed to initialize memory:");

		// ③ 上一 session 的目录 / store 必须已经清空：工具虽然还注册着（只注册一次），现在也必须
		//    拒绝，而不是写进上一个 session 的目录；`/memory` 说 misconfigured；`/dream` 拒绝。
		await expect(
			tools[0].execute("c1", { action: "list" }, undefined, undefined, undefined),
		).rejects.toThrow(/Memory not initialized/);
		await commands["memory"].handler("", ctxUI());
		expect(notify.mock.calls[1][0].split("\n").slice(0, 2)).toEqual([
			"Memory: misconfigured",
			"Dir: not initialized",
		]);
		expect(notify.mock.calls[1][0]).not.toContain(s.dir);
		await commands["dream"].handler("", ctxUI());
		expect(notify.mock.calls[2]).toEqual(["Memory not initialized.", "info"]);
		expect(runTaskMock).not.toHaveBeenCalled();
		expect(tools).toHaveLength(1);
	});


	// pi.getSettings() 抛错时也不再冒给宿主（spec §2.4）：转成配置错误态。复位由两处共同保证 ——
	// `session_start` 开头（在任何可抛调用之前）与 `failConfig` 自身；本用例钉的是**可观测结果**：
	// 工具与 /memory 都报真实原因，且不再显示上一会话的 s.dir。
	it("turns a getSettings failure into the config error state without rejecting", async () => {
		const notify = vi.fn();
		const ctxUI = () => s.uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn(), setStatus: vi.fn() } });
		const { pi, tools, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		await handlers["session_start"][0]({}, ctxUI());
		expect(tools).toHaveLength(1);
		notify.mockClear();
		loadConfigMock.mockClear();

		s.setSettingsProvider(() => {
			throw new Error("getSettings failed");
		});
		// 不再把裸 reject 冒给宿主（spec §2.4）：转成配置错误态
		await expect(handlers["session_start"][0]({}, ctxUI())).resolves.toBeUndefined();
		expect(loadConfigMock).not.toHaveBeenCalled();
		expect(notify.mock.calls[0][1]).toBe("error");
		expect(notify.mock.calls[0][0]).toBe(
			"pi-memory config error:\n- Failed to load memory config: getSettings failed",
		);

		// 已注册的工具报真实原因，而不是笼统的「未初始化」
		await expect(
			tools[0].execute("c1", { action: "list" }, undefined, undefined, undefined),
		).rejects.toThrow(
			"Memory not initialized — Failed to load memory config: getSettings failed; run /memory for details",
		);

		// 复位仍然生效：/memory 不显示上一会话的 s.dir
		await commands["memory"].handler("", ctxUI());
		const lines = notify.mock.calls[1][0].split("\n");
		expect(lines.slice(0, 2)).toEqual(["Memory: misconfigured", "Dir: not initialized"]);
		expect(lines[2]).toBe("- Failed to load memory config: getSettings failed");
		expect(notify.mock.calls[1][0]).not.toContain(s.dir);
	});


	it("reports the config error on /memory even when the very first loadConfig fails", async () => {
		vi.mocked(loadConfig).mockImplementationOnce(async () => {
			throw new Error("no agent dir");
		});
		const notify = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["memory"].handler("", s.uiCtx(uiWith(notify)));
		expect(notify.mock.calls[0][0].split("\n")).toEqual([
			"Memory: misconfigured",
			"Dir: not initialized",
			"- Failed to load memory config: no agent dir",
		]);
	});


	it("tells the tool caller the real reason when a later session is misconfigured", async () => {
		const notify = vi.fn();
		const { pi, tools, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx()); // healthy：工具已注册
		expect(tools).toHaveLength(1);

		// 同一个工厂再来一个配置错误的会话：模型一个都不配（extract 默认 disabled，故错误行是 dream + autoSurfacing）
		await s.writeConfig({ defaults: { sessionPersistence: { enabled: false } } });
		await handlers["session_start"][0]({}, s.uiCtx(uiWith(notify)));

		await expect(
			tools[0].execute("c1", { action: "list" }, undefined, undefined, undefined),
		).rejects.toThrow(
			'Memory not initialized — no model for dream — set "dream.model" or "defaults.model" in settings.json (extensionSettings.pi-memory); run /memory for details',
		);
	});


	// ── 错误态的跨 session 生命周期（design §2.5）──────────────────────────
	// 同一个工厂（= 同一个常驻进程）里 healthy → misconfigured → healthy：
	// · misconfigured 那次重启必须**不沿用**上一 session 的目录（`/memory` 只能说 not initialized，
	//   `/dream` 必须拒绝，否则会对上一个项目的目录起一轮 dream）；
	// · 改好配置再重启必须回到 `Memory: enabled` —— `session_start` 里的 `configError = null`
	//   是这一行为的唯一实现（少了它，错误态会一直粘在工厂作用域里）；
	// · 工具只在第一次健康会话注册一次（`tools` 恒为 1，钉住不重复注册）。
	it("/memory reports the healthy status block again after a misconfigured session is fixed and restarted", async () => {
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		const ctxUI = () => s.uiCtx({ hasUI: true, ui: { notify, confirm, setStatus: vi.fn() } });
		const errorLines = [
			'- no model for dream — set "dream.model" or "defaults.model" in settings.json (extensionSettings.pi-memory)',
			'- no model for autoSurfacing — set "autoSurfacing.model" or "defaults.model" in settings.json (extensionSettings.pi-memory)',
		];
		const { pi, tools, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		// ① 健康会话：状态块直接以目录起头
		await handlers["session_start"][0]({}, ctxUI());
		expect(tools).toHaveLength(1);
		await commands["memory"].handler("", ctxUI());
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][1]).toBe("info");
		expect(notify.mock.calls[0][0].split("\n")[0]).toBe(`Dir: ${s.dir}`);
		notify.mockClear();

		// ② 用户删掉模型配置后重启：misconfigured，且不得沿用上一 session 的目录
		await s.writeConfig({ defaults: { sessionPersistence: { enabled: false } } });
		await handlers["session_start"][0]({}, ctxUI());
		expect(notify.mock.calls[0][1]).toBe("error");
		expect(notify.mock.calls[0][0].split("\n")).toEqual(["pi-memory config error:", ...errorLines]);

		await commands["memory"].handler("", ctxUI());
		expect(notify.mock.calls[1][0].split("\n")).toEqual([
			"Memory: misconfigured",
			"Dir: not initialized",
			...errorLines,
		]);
		expect(notify.mock.calls[1][0]).not.toContain(s.dir);

		// confirm 返回 true：守卫若失效，`/dream` 就会真的对上一 session 的目录跑一轮
		await commands["dream"].handler("", ctxUI());
		expect(notify.mock.calls[2]).toEqual(["Memory not initialized.", "info"]);
		expect(runTaskMock).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
		// 已注册的工具不会因为错误态再注册一次
		expect(tools).toHaveLength(1);
		notify.mockClear();

		// ③ 改好配置再重启：错误态被清掉，状态块回到健康态
		await s.writeConfig({ defaults: { model: "test/model", sessionPersistence: { enabled: false } } });
		await handlers["session_start"][0]({}, ctxUI());
		expect(notify).not.toHaveBeenCalled();
		await commands["memory"].handler("", ctxUI());
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][0].split("\n")[0]).toBe(`Dir: ${s.dir}`);
		expect(notify.mock.calls[0][0]).not.toContain("misconfigured");
		expect(tools).toHaveLength(1);
	});

	// issue #12：另一个平台写法的绝对 memoryDir 会被 `resolve()` 悄悄改写成「相对 cwd」的路径，
	// 于是记忆落进 `E:` 这种目录、用户看到的是「记忆全丢了」。它必须是一条配置错误。
	it.skipIf(process.platform === "win32")(
		"reports a config error for a Windows memoryDir on POSIX and creates nothing",
		async () => {
			await s.writeConfig({ memoryDir: "E:/shared/pi-memory" });
			const notify = vi.fn();
			const ui = () => s.uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn().mockResolvedValue(true), setStatus: vi.fn() } });
			const { pi, commands, handlers } = createFakePi();
			memoryFactory(pi as any);

			await handlers["session_start"][0]({}, ui());

			expect(notify).toHaveBeenCalledTimes(1);
			expect(notify.mock.calls[0][1]).toBe("error");
			expect(notify.mock.calls[0][0].split("\n")[0]).toBe("pi-memory config error:");
			expect(notify.mock.calls[0][0]).toContain('"memoryDir"');
			expect(notify.mock.calls[0][0]).toContain("E:/shared/pi-memory");

			// 关键断言：cwd 下不得出现 `E:` 目录 —— 那正是静默分叉的产物
			expect(await readdir(s.cwd)).not.toContain("E:");

			// store 没建：状态块报 misconfigured，且不沿用任何目录
			await commands["memory"].handler("", ui());
			expect(notify.mock.calls[1][0].split("\n")[0]).toBe("Memory: misconfigured");
			expect(notify.mock.calls[1][0]).toContain('"memoryDir"');
		},
	);

	it.skipIf(process.platform !== "win32")(
		"reports a config error for a POSIX-rooted memoryDir on win32",
		async () => {
			await s.writeConfig({ memoryDir: "/mnt/shared/pi-memory" });
			const notify = vi.fn();
			const { pi, handlers } = createFakePi();
			memoryFactory(pi as any);

			await handlers["session_start"][0]({}, s.uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn(), setStatus: vi.fn() } }));

			expect(notify).toHaveBeenCalledTimes(1);
			expect(notify.mock.calls[0][0]).toContain('"memoryDir"');
			expect(notify.mock.calls[0][0]).toContain("/mnt/shared/pi-memory");
		},
	);
});

describe("index wiring — default sync config", () => {
	let s: Awaited<ReturnType<typeof setupSession>>;

	beforeEach(async () => {
		s = await setupSession({ useDefaultSync: true });
		resetWiringMocks();
	});

	afterEach(async () => {
		await s.cleanup();
	});

	it("defaults sync on and explains how to disable it without harming local memory", async () => {
		const notify = vi.fn();
		const { pi, tools, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		await expect(handlers["session_start"][0]({}, s.uiCtx(uiWith(notify)))).resolves.toBeUndefined();

		expect(tools).toHaveLength(1);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][1]).toBe("error");
		expect(notify.mock.calls[0][0]).toContain("pi-memory sync error:");
		expect(notify.mock.calls[0][0]).toContain(
			'set "sync.remote" to a git remote URL in settings.json (extensionSettings.pi-memory)',
		);
		expect(notify.mock.calls[0][0]).not.toContain("pi-memory config error:");

		const event = sectionsEvent();
		await handlers["before_agent_start"][0](event, s.uiCtx());
		expect(event.systemPromptOptions.sections["memory_index"]).toBe(DISK_INDEX);
		await expect(
			tools[0].execute("default-sync-list", { action: "list" }, undefined, undefined, undefined),
		).resolves.toBeDefined();

		notify.mockClear();
		await commands["memory"].handler("", s.uiCtx(uiWith(notify)));
		expect(notify.mock.calls[0][0]).toContain(`Dir: ${s.dir}`);
		expect(notify.mock.calls[0][0]).toContain('setting "sync.enabled": false in settings.json (extensionSettings.pi-memory)');
		expect(notify.mock.calls[0][0]).not.toContain("Memory: misconfigured");
	});
});
