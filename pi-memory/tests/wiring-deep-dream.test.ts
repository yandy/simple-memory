/**
 * index wiring — deep-dream
 *
 * harness 必须排在本文件其他 import 之前：它注册了 `vi.mock`，顺序错了 mock 不生效。
 */
import { join } from "node:path";
import type { DeepDreamContext, DeepDreamResult } from "@yandy0725/memory-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	captureUnhandledRejections,
	createFakePi,
	disposableCtx,
	flush,
	resetWiringMocks,
	runDeepDreamMock,
	setupSession,
	uiCtx,
	waitFor,
} from "./helpers/wiring-harness";
import memoryFactory, { IMPLEMENTED_TASKS } from "../index";

function deepDreamResult(over: Partial<DeepDreamResult> = {}): DeepDreamResult {
	return {
		reportPath: "deep-dream/CANDIDATES.md",
		projectCount: 3,
		entryCount: 12,
		candidateCount: 2,
		stats: { drafted: 2, reviewKept: 2, rejectedByReview: 0, rejectedByGate: 0 },
		mode: "full",
		corpusBytes: 4096,
		distilledEntryCount: 0,
		summaryOnlyCitedIds: [],
		...over,
	};
}

/** 三个启动任务的模型各自显式配好、`deepDream` 故意留空：健康的会话里手动任务没有模型。 */
const STARTUP_MODELS_WITHOUT_DEFAULTS = {
	defaults: { sessionPersistence: { enabled: false } },
	dream: { model: "test/model" },
	autoSurfacing: { model: "test/model" },
};

describe("index wiring — deep-dream", () => {
	let s: Awaited<ReturnType<typeof setupSession>>;

	beforeEach(async () => {
		s = await setupSession();
		resetWiringMocks();
	});

	afterEach(async () => {
		await s.cleanup();
	});

	// `/deep-dream` 是手动任务：注册它不得把 deepDream 塞进启动必需集合，也不得让 `/memory`
	// 的模块行多出一行（那条行只描述自动模块）。
	it("registers /deep-dream without adding it to the startup task set", async () => {
		const { pi, commands } = createFakePi();
		memoryFactory(pi as any);

		expect(typeof commands["deep-dream"].handler).toBe("function");
		expect(IMPLEMENTED_TASKS).toEqual(["dream", "extractMemories", "autoSurfacing"]);
		expect(runDeepDreamMock).not.toHaveBeenCalled();
	});

	it("/deep-dream refuses when memory was never initialized", async () => {
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		const { pi, commands } = createFakePi();
		memoryFactory(pi as any);

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm, setStatus: vi.fn() } }),
		);

		expect(notify).toHaveBeenCalledWith("Memory not initialized.", "info");
		expect(confirm).not.toHaveBeenCalled();
		expect(runDeepDreamMock).not.toHaveBeenCalled();
	});

	it("/deep-dream reports the real config error instead of a generic refusal", async () => {
		// 启动校验失败 = 本会话完全不初始化。命令仍然要能说清「为什么」，
		// 否则用户只会看到一句「未初始化」而去翻文档。
		await s.writeConfig({ defaults: { sessionPersistence: { enabled: false } } });
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm, setStatus: vi.fn() } }),
		);

		expect(notify).toHaveBeenCalledWith(
			'Memory not initialized — no model for dream — set "dream.model" or "defaults.model" in settings.json (extensionSettings.pi-memory); run /memory for details',
			"info",
		);
		expect(confirm).not.toHaveBeenCalled();
		expect(runDeepDreamMock).not.toHaveBeenCalled();
	});

	it("a declined confirmation starts nothing", async () => {
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(false);
		const setStatus = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm, setStatus } }),
		);

		expect(confirm).toHaveBeenCalledTimes(1);
		expect(runDeepDreamMock).not.toHaveBeenCalled();
		expect(setStatus).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	it("a failing confirmation dialog never starts a run and never rejects", async () => {
		// session dispose / 无 UI 的后台执行都会让 confirm 抛错：那等于「没有同意」，不是失败。
		const notify = vi.fn();
		const confirm = vi.fn().mockRejectedValue(new Error("Extension instance is no longer active"));
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await expect(
			commands["deep-dream"].handler(
				"",
				uiCtx({ hasUI: true, ui: { notify, confirm, setStatus: vi.fn() } }),
			),
		).resolves.toBeUndefined();

		expect(runDeepDreamMock).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	// 隐私边界（spec 隐私与安全边界）：显式运行会把**完整 entry 正文**发给配置的分析模型，
	// 而确认框是唯一一处向用户披露范围、根目录与生效模型的地方。
	it("confirmation discloses every local project, the root, the effective model and the read-only sources", async () => {
		await s.writeConfig({ deepDream: { model: "test/model" } });
		const confirm = vi.fn().mockResolvedValue(false);
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify: vi.fn(), confirm, setStatus: vi.fn() } }),
		);

		expect(confirm).toHaveBeenCalledTimes(1);
		expect(confirm.mock.calls[0][0]).toBe("Deep dream");
		expect(confirm.mock.calls[0][1]).toBe(
			`Analyze all project memories under ${s.memoryDirRoot} with test/model; full entry contents are sent to that model; source memories remain read-only`,
		);
	});

	// 确认框是唯一的安全边界：拿不到 UI（headless / 已失效）就不能取得同意，于是不跑。
	it("/deep-dream never runs without a UI to ask for consent", async () => {
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler("", uiCtx());

		expect(runDeepDreamMock).not.toHaveBeenCalled();
	});

	it("/deep-dream reports a missing deepDream model against settings extension config without running", async () => {
		// 健康的会话不需要 deepDream 的模型：三个启动任务各自配好，手动任务留空。
		await s.writeConfig(STARTUP_MODELS_WITHOUT_DEFAULTS);
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		const setStatus = vi.fn();
		const { pi, tools, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		await handlers["session_start"][0]({}, s.uiCtx());
		expect(tools).toHaveLength(1);

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm, setStatus } }),
		);

		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][1]).toBe("error");
		// 整段错误必须自带来源：unresolvable 那条（见下一个用例）本身不点文件名，
		// 只靠拼在每条错误里的文件名会让用户拿到一条不知去哪改的通知。
		expect(notify.mock.calls[0][0]).toBe(
			'Deep dream unavailable — check settings.json (extensionSettings.pi-memory):\n- no model for deepDream — set "deepDream.model" or "defaults.model" in settings.json (extensionSettings.pi-memory)',
		);
		expect(notify.mock.calls[0][0]).toContain("extensionSettings.pi-memory");
		expect(confirm).not.toHaveBeenCalled();
		expect(setStatus).not.toHaveBeenCalled();
		expect(runDeepDreamMock).not.toHaveBeenCalled();
	});

	// 手动任务的坏模型只让这条命令失败：启动集合不变，记忆层其余部分照常。
	it("a bad deepDream.model does not poison session startup", async () => {
		await s.writeConfig({ deepDream: { model: "nope/nope" } });
		const startupNotify = vi.fn();
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		const { pi, tools, commands, handlers } = createFakePi();
		memoryFactory(pi as any);

		await handlers["session_start"][0]({}, s.uiCtx({ hasUI: true, ui: { notify: startupNotify, confirm, setStatus: vi.fn() } }));

		expect(tools).toHaveLength(1);
		expect(startupNotify).not.toHaveBeenCalled();

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm, setStatus: vi.fn() } }),
		);

		expect(notify).toHaveBeenCalledWith(
			'Deep dream unavailable — check settings.json (extensionSettings.pi-memory):\n- model "nope/nope" for deepDream is not resolvable (unknown id or missing credentials)',
			"error",
		);
		// 这一条是来源缺失的原始受害者：核心错误只说“不可解析”，配置文件只能由适配层点明。
		expect(notify.mock.calls[0][0]).toContain("extensionSettings.pi-memory");
		expect(confirm).not.toHaveBeenCalled();
		expect(runDeepDreamMock).not.toHaveBeenCalled();
	});

	it.each([42, "", "   "])("rejects a non-string or blank deepDream.model (%j) without resolver TypeErrors or a run", async (value) => {
		await s.writeConfig({ deepDream: { model: value } });
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await expect(
			commands["deep-dream"].handler(
				"",
				uiCtx({ hasUI: true, ui: { notify, confirm, setStatus: vi.fn() } }),
			),
		).resolves.toBeUndefined();

		expect(notify).toHaveBeenCalledWith(
			`Deep dream unavailable — check settings.json (extensionSettings.pi-memory):\n- model "${String(value)}" for deepDream is not resolvable (unknown id or missing credentials)`,
			"error",
		);
		expect(confirm).not.toHaveBeenCalled();
		expect(runDeepDreamMock).not.toHaveBeenCalled();
	});

	it("forwards cfg, the headless port and the tracked signal, then reports counts, path and clears the status", async () => {
		const reportPath = join(s.memoryDirRoot, "deep-dream", "CANDIDATES.md");
		runDeepDreamMock.mockResolvedValueOnce(deepDreamResult({ reportPath, projectCount: 3, entryCount: 12, candidateCount: 2 }));
		const notify = vi.fn();
		const setStatus = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn().mockResolvedValue(true), setStatus } }),
		);

		expect(runDeepDreamMock).toHaveBeenCalledTimes(1);
		const call = runDeepDreamMock.mock.calls[0][0];
		expect(call.cfg.memoryDir).toBe(s.memoryDirRoot);
		expect(call.cfg.deepDream.thinkLevel).toBe("high");
		expect(call.cfg.deepDream.maxCorpusBytes).toBe(2097152);
		expect(typeof call.ports.headless.run).toBe("function");
		expect(call.signal).toBeInstanceOf(AbortSignal);
		expect(call.signal.aborted).toBe(false);

		await waitFor(() => notify.mock.calls.length > 0, "deep-dream completion notify");
		expect(notify).toHaveBeenCalledWith(
			`Deep dream: 2 candidates from 3 projects, 12 entries. Report: ${reportPath}`,
			"info",
		);
		expect(setStatus).toHaveBeenCalledWith("deep-dream", "Analyzing project memories...");
		expect(setStatus).toHaveBeenCalledWith("deep-dream", undefined);
		// 全量模式没有任何警告：摘要保持逐字不变，也没有第二条通知。
		expect(notify.mock.calls.some(([, level]) => level === "warning")).toBe(false);

		// 收尾之后控制器已释放：再跑一次不是「重复调用」。
		runDeepDreamMock.mockResolvedValueOnce(deepDreamResult({ reportPath }));
		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify: vi.fn(), confirm: vi.fn().mockResolvedValue(true), setStatus: vi.fn() } }),
		);
		expect(runDeepDreamMock).toHaveBeenCalledTimes(2);
	});

	// 语料超预算时 core 自动改用压缩模式：适配层要先把代价说清楚（warning），成功通知也要点明压缩了多少条。
	it.each([
		{ count: 4, noun: "entries" },
		{ count: 1, noun: "entry" },
	])("warns about distilled mode and names $count distilled large $noun in the success summary", async ({ count, noun }) => {
		const reportPath = join(s.memoryDirRoot, "deep-dream", "CANDIDATES.md");
		runDeepDreamMock.mockImplementationOnce(async (call: { onProgress?: (event: unknown) => void }) => {
			call.onProgress?.({ type: "mode", mode: "distilled", corpusBytes: 3_456_789, maxCorpusBytes: 2_097_152 });
			return deepDreamResult({
				reportPath,
				mode: "distilled",
				corpusBytes: 3_456_789,
				distilledEntryCount: count,
				summaryOnlyCitedIds: [],
			});
		});
		const notify = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn().mockResolvedValue(true), setStatus: vi.fn() } }),
		);

		await waitFor(() => notify.mock.calls.length > 1, "deep-dream distilled-mode notify");
		expect(notify).toHaveBeenNthCalledWith(
			1,
			"Deep dream: the corpus is 3456789 bytes, over the 2097152-byte budget; running in distilled mode — the largest entries will be summarised for analysis",
			"warning",
		);
		expect(notify).toHaveBeenNthCalledWith(
			2,
			`Deep dream: 2 candidates from 3 projects, 12 entries; distilled mode: ${count} large ${noun} summarised during analysis. Report: ${reportPath}`,
			"info",
		);
	});

	// 全量模式也会收到一次 mode 事件：那只是「不需要压缩」的判定结果，不能变成警告，
	// 摘要也必须保持全量文案（不出现 compressed/distilled 的痕迹）。
	it("emits no warning when the mode event says full", async () => {
		const reportPath = join(s.memoryDirRoot, "deep-dream", "CANDIDATES.md");
		runDeepDreamMock.mockImplementationOnce(async (ctx: DeepDreamContext) => {
			ctx.onProgress?.({ type: "mode", mode: "full", corpusBytes: 4096, maxCorpusBytes: 2_097_152 });
			return deepDreamResult({
				reportPath,
				projectCount: 3,
				entryCount: 12,
				candidateCount: 2,
				mode: "full",
				corpusBytes: 4096,
				distilledEntryCount: 0,
				summaryOnlyCitedIds: [],
			});
		});
		const notify = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn().mockResolvedValue(true), setStatus: vi.fn() } }),
		);

		await waitFor(() => notify.mock.calls.some(([, level]) => level === "info"), "deep-dream full-mode notify");
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(
			`Deep dream: 2 candidates from 3 projects, 12 entries. Report: ${reportPath}`,
			"info",
		);
		expect(notify.mock.calls[0][0]).not.toContain("distilled mode");
		expect(notify.mock.calls.some(([, level]) => level === "warning")).toBe(false);
	});

	// 压缩阶段可能跑多批：状态行要给出批号与累计条数，而不是一直停在 “Analyzing”。
	it("shows distillation progress on the status row", async () => {
		runDeepDreamMock.mockImplementationOnce(async (call: { onProgress?: (event: unknown) => void }) => {
			call.onProgress?.({ type: "distill", batch: 1, entries: 2, distilledTotal: 2 });
			return deepDreamResult({ mode: "distilled", distilledEntryCount: 2 });
		});
		const setStatus = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify: vi.fn(), confirm: vi.fn().mockResolvedValue(true), setStatus } }),
		);

		expect(setStatus).toHaveBeenCalledWith("deep-dream", "Distilling entries (batch 1, 2 so far)...");
		await waitFor(() => setStatus.mock.calls.some(([, text]) => text === undefined), "status clear");
		expect(setStatus).toHaveBeenLastCalledWith("deep-dream", undefined);
	});

	// 警告只为告知：宿主已失效时 notify 会抛错，运行必须照常完成并清掉状态行，不能留下未处理 rejection。
	it("a throwing warning notify does not break the run", async () => {
		const reportPath = join(s.memoryDirRoot, "deep-dream", "CANDIDATES.md");
		runDeepDreamMock.mockImplementationOnce(async (call: { onProgress?: (event: unknown) => void }) => {
			call.onProgress?.({ type: "mode", mode: "distilled", corpusBytes: 3_456_789, maxCorpusBytes: 2_097_152 });
			return deepDreamResult({ reportPath, mode: "distilled", corpusBytes: 3_456_789, distilledEntryCount: 4 });
		});
		const notify = vi.fn((_message: string, level?: string) => {
			if (level === "warning") throw new Error("UI is no longer active");
		});
		const setStatus = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		const caught = await captureUnhandledRejections(async () => {
			await commands["deep-dream"].handler(
				"",
				uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn().mockResolvedValue(true), setStatus } }),
			);
			await waitFor(() => notify.mock.calls.length > 1, "deep-dream success notify after a throwing warning");
		});

		expect(caught).toEqual([]);
		expect(notify.mock.calls[0][1]).toBe("warning");
		expect(notify).toHaveBeenNthCalledWith(
			2,
			`Deep dream: 2 candidates from 3 projects, 12 entries; distilled mode: 4 large entries summarised during analysis. Report: ${reportPath}`,
			"info",
		);
		expect(setStatus).toHaveBeenCalledWith("deep-dream", "Analyzing project memories...");
		await waitFor(() => setStatus.mock.calls.some(([, text]) => text === undefined), "status clear");
		expect(setStatus).toHaveBeenLastCalledWith("deep-dream", undefined);
	});

	// 零候选是**正常结果**（没有合格共性时正确输出就是零条），不能渲染成失败，也不能丢掉报告路径。
	it("/deep-dream reports a zero-candidate run as a success with the report path", async () => {
		const reportPath = join(s.memoryDirRoot, "deep-dream", "CANDIDATES.md");
		runDeepDreamMock.mockResolvedValueOnce(
			deepDreamResult({ reportPath, projectCount: 2, entryCount: 4, candidateCount: 0 }),
		);
		const notify = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn().mockResolvedValue(true), setStatus: vi.fn() } }),
		);

		await waitFor(() => notify.mock.calls.length > 0, "deep-dream zero-candidate notify");
		expect(notify).toHaveBeenCalledWith(
			`Deep dream: no candidates cleared the cross-project evidence bar; analyzed 2 projects, 4 entries. Report: ${reportPath}`,
			"info",
		);
	});

	it.each([
		{ projectCount: 0, entryCount: 0, scope: "0 projects, 0 entries" },
		{ projectCount: 1, entryCount: 1, scope: "1 project, 1 entry" },
	])("reports the insufficient-project branch without claiming analysis: $scope", async ({ projectCount, entryCount, scope }) => {
		const reportPath = join(s.memoryDirRoot, "deep-dream", "CANDIDATES.md");
		runDeepDreamMock.mockResolvedValueOnce(
			deepDreamResult({ reportPath, projectCount, entryCount, candidateCount: 0 }),
		);
		const notify = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn().mockResolvedValue(true), setStatus: vi.fn() } }),
		);

		await waitFor(() => notify.mock.calls.length > 0, "deep-dream insufficient-project notify");
		expect(notify).toHaveBeenCalledWith(
			`Deep dream: did not run; found ${scope}; cross-project analysis needs at least 2 projects, so no model was called. Report: ${reportPath}`,
			"info",
		);
		expect(notify.mock.calls[0][0]).not.toContain("analyzed");
		expect(notify.mock.calls[0][0]).not.toContain("evidence bar");
	});

	// rejected 的值不一定是 Error（pi 的模型层可能抛字符串）；状态行必须无条件清掉，
	// 而且没有任何未处理 rejection（pi 没有全局 handler，Node 会直接杀进程）。
	it("/deep-dream renders a non-Error failure, clears the status and leaves no unhandled rejection", async () => {
		runDeepDreamMock.mockRejectedValueOnce("model exploded");
		const notify = vi.fn();
		const setStatus = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		const caught = await captureUnhandledRejections(async () => {
			await commands["deep-dream"].handler(
				"",
				uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn().mockResolvedValue(true), setStatus } }),
			);
			await waitFor(() => notify.mock.calls.length > 0, "deep-dream failure notify");
		});

		expect(caught).toEqual([]);
		expect(notify).toHaveBeenCalledWith("Deep dream failed: model exploded", "error");
		expect(setStatus).toHaveBeenCalledWith("deep-dream", "Analyzing project memories...");
		expect(setStatus).toHaveBeenCalledWith("deep-dream", undefined);
	});

	// 两轮 headless 每轮 600s：完成时 session 早已被 /new、切换、fork、reload 销毁是常态路径，
	// 回调只能用同步段快照的 ui，且任何 UI 抛错都不能逃逸成 rejection。
	it("settles a deep-dream run without touching a disposed ctx", async () => {
		let resolveRun: ((result: DeepDreamResult) => void) | undefined;
		runDeepDreamMock.mockImplementationOnce(
			() =>
				new Promise<DeepDreamResult>((resolve) => {
					resolveRun = resolve;
				}),
		);
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		const session = disposableCtx(s.cwd);
		session.ctx.ui.confirm.mockResolvedValue(true);
		const caught = await captureUnhandledRejections(async () => {
			await commands["deep-dream"].handler("", session.ctx);
			session.dispose();
			resolveRun?.(deepDreamResult({ reportPath: join(s.memoryDirRoot, "deep-dream", "CANDIDATES.md") }));
			await waitFor(() => session.notify.mock.calls.length > 0, "deep-dream completion notify");
		});

		expect(caught).toEqual([]);
		expect(session.notify).toHaveBeenCalledWith(
			`Deep dream: 2 candidates from 3 projects, 12 entries. Report: ${join(s.memoryDirRoot, "deep-dream", "CANDIDATES.md")}`,
			"info",
		);
	});

	// 确认框可能开着很久：这期间换代（/new、切换、fork、reload）也算「不能跑」—— 否则新会话会
	// 拿到上一代的 cwd / 模型 / 状态行。
	it("/deep-dream does not start when the session is replaced while the confirmation is open", async () => {
		let resolveConfirm: ((confirmed: boolean) => void) | undefined;
		const confirm = vi.fn(
			() =>
				new Promise<boolean>((resolve) => {
					resolveConfirm = resolve;
				}),
		);
		const notify = vi.fn();
		const setStatus = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		const pending = commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify, confirm, setStatus } }),
		);
		// 新会话的复位会 abort 在途 controller（这与 shutdown 共用同一个取消口）。
		await handlers["session_start"][0]({}, s.uiCtx());
		resolveConfirm?.(true);
		await pending;

		expect(runDeepDreamMock).not.toHaveBeenCalled();
		expect(setStatus).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	// 宿主 dispose 之后 `ui.confirm()` 可能永远不 settle。只等它就等于把命令处理器连同它捕获的
	// 整代运行时（store / cwd / 模型）永久挂在内存里 —— 取消必须结束这段等待。
	it("a new session ends a confirmation that never settles", async () => {
		const confirm = vi.fn(() => new Promise<boolean>(() => {}));
		const notify = vi.fn();
		const setStatus = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		let done = false;
		const caught = await captureUnhandledRejections(async () => {
			const pending = commands["deep-dream"]
				.handler("", uiCtx({ hasUI: true, ui: { notify, confirm, setStatus } }))
				.then(() => {
					done = true;
				});
			await flush();
			expect(done).toBe(false);

			await handlers["session_start"][0]({}, s.uiCtx());

			await waitFor(() => done, "deep-dream handler to end after session reset");
			await pending;
		});

		expect(caught).toEqual([]);
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(runDeepDreamMock).not.toHaveBeenCalled();
		expect(setStatus).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	// 同进程重复调用：core 的进程锁只兜底「已经跑到发布阶段」的那一份，宿主必须给出可读文案
	// 并不再起第二轮（两轮全量正文分析的代价太大）。
	it("/deep-dream refuses a duplicate local invocation while one run is in flight", async () => {
		let resolveRun: ((result: DeepDreamResult) => void) | undefined;
		runDeepDreamMock.mockImplementationOnce(
			() =>
				new Promise<DeepDreamResult>((resolve) => {
					resolveRun = resolve;
				}),
		);
		const firstNotify = vi.fn();
		const secondNotify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify: firstNotify, confirm, setStatus: vi.fn() } }),
		);
		await commands["deep-dream"].handler(
			"",
			uiCtx({ hasUI: true, ui: { notify: secondNotify, confirm, setStatus: vi.fn() } }),
		);

		expect(runDeepDreamMock).toHaveBeenCalledTimes(1);
		expect(secondNotify).toHaveBeenCalledWith("Deep dream is already running.", "info");
		// 重复调用连确认框都不该弹第二次。
		expect(confirm).toHaveBeenCalledTimes(1);

		resolveRun?.(deepDreamResult());
		await flush();
	});

	// 换会话（session_start 的复位路径）必须中止在途运行：它的 cwd / UI / 模型都属于上一个会话，
	// 而深梦要跑很久，收摊不能等它自然结束。
	it("a new session aborts the active deep-dream controller", async () => {
		let signal: AbortSignal | undefined;
		runDeepDreamMock.mockImplementationOnce(
			(call: { signal: AbortSignal }) =>
				new Promise<DeepDreamResult>((_resolve, reject) => {
					signal = call.signal;
					call.signal.addEventListener("abort", () => reject(new Error("aborted by session reset")));
				}),
		);
		const notify = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		const caught = await captureUnhandledRejections(async () => {
			await commands["deep-dream"].handler(
				"",
				uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn().mockResolvedValue(true), setStatus: vi.fn() } }),
			);
			expect(signal?.aborted).toBe(false);

			await handlers["session_start"][0]({}, s.uiCtx());

			expect(signal?.aborted).toBe(true);
			await waitFor(() => notify.mock.calls.length > 0, "aborted deep-dream notify");
		});

		expect(caught).toEqual([]);
		expect(notify).toHaveBeenCalledWith("Deep dream failed: aborted by session reset", "error");
	});
});
