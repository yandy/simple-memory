/**
 * index wiring — session_shutdown
 *
 * harness 必须排在本文件其他 import 之前：它注册了 `vi.mock`，顺序错了 mock 不生效。
 */
import type { DeepDreamResult, SyncRoundResult } from "@yandy0725/memory-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureUnhandledRejections, createFakePi, disposableCtx, enableTestSync, flush, resetWiringMocks, runDeepDreamMock, runTaskMock, setupSession, syncEngines, uiCtx, uiWith, waitFor } from "./helpers/wiring-harness";
import memoryFactory from "../index";
import { loadConfig } from "../src/config";


describe("index wiring — session_shutdown", () => {
	let s: Awaited<ReturnType<typeof setupSession>>;

	beforeEach(async () => {
		s = await setupSession();
		resetWiringMocks();
	});

	afterEach(async () => {
		for (const engine of syncEngines) engine.dispose();
		await s.cleanup();
	});

	it("setupSession writes a memory.json that the real loadConfig reads", async () => {
		// 这条钉住 C 阶段的核心机制：配置来自磁盘上真实的 memory.json（经 PI_CODING_AGENT_DIR），
		// 不是另一个手写对象。它同时是 harness 的分派开关自检（setupSession 之后 loadConfig 走真实实现）。
		const s = await setupSession();
		try {
			const { loadConfig } = await import("../src/config");
			const loaded = await loadConfig({ cwd: s.cwd, isProjectTrusted: () => true });
			expect(loaded.config.memoryDir).toBe(s.memoryDirRoot);
			expect(loaded.config.defaults?.model).toBe("test/model");
		} finally {
			await s.cleanup();
		}
	});

	it("session_shutdown waits for an in-flight extract", async () => {
		await s.writeConfig({ extractMemories: { enabled: true } });
		let release: (() => void) | undefined;
		runTaskMock.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ skipped: false, result: "ok" });
				}),
		);
		const { pi, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		await handlers["agent_end"][0]({ messages: [{ role: "user", content: "hi" }] }, s.uiCtx());

		let settled = false;
		const shutdown = handlers["session_shutdown"][0]({ type: "session_shutdown", reason: "quit" }, s.uiCtx()).then(
			() => {
				settled = true;
			},
		);
		await Promise.resolve();
		expect(settled).toBe(false);

		release?.();
		await shutdown;
		expect(settled).toBe(true);
	});

	// deep-dream 是超长后台任务（两轮各 600s）：shutdown 不能等它自然结束，必须先中止在途运行，
	// 而中止产生的 rejection 不得漏成未处理 rejection（pi 没有全局 handler，Node 会直接杀进程）。
	it("session_shutdown aborts the in-flight deep-dream run and swallows its rejection", async () => {
		let signal: AbortSignal | undefined;
		runDeepDreamMock.mockImplementationOnce(
			(call: { signal: AbortSignal }) =>
				new Promise((_resolve, reject) => {
					signal = call.signal;
					call.signal.addEventListener("abort", () => reject(new Error("aborted at shutdown")));
				}),
		);
		const notify = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		const caught = await captureUnhandledRejections(async () => {
			await commands["deep-dream"].handler(
				"",
				s.uiCtx({ hasUI: true, ui: { notify, confirm: vi.fn().mockResolvedValue(true), setStatus: vi.fn() } }),
			);
			expect(signal?.aborted).toBe(false);

			await handlers["session_shutdown"][0](
				{ type: "session_shutdown", reason: "quit" },
				s.uiCtx(),
			);

			expect(signal?.aborted).toBe(true);
			await flush();
		});

		expect(caught).toEqual([]);
		expect(notify).toHaveBeenCalledWith("Deep dream failed: aborted at shutdown", "error");
	});

	// 与换代共享同一个取消口：退出后 `ui.confirm()` 永不 settle 时，处理器不能留在内存里。
	it("session_shutdown ends a deep-dream confirmation that never settles", async () => {
		const confirm = vi.fn(() => new Promise<boolean>(() => {}));
		const notify = vi.fn();
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		let done = false;
		const caught = await captureUnhandledRejections(async () => {
			const pending = commands["deep-dream"]
				.handler("", s.uiCtx({ hasUI: true, ui: { notify, confirm, setStatus: vi.fn() } }))
				.then(() => {
					done = true;
				});
			await flush();
			expect(done).toBe(false);

			await handlers["session_shutdown"][0]({ type: "session_shutdown", reason: "quit" }, s.uiCtx());

			await waitFor(() => done, "deep-dream handler to end after shutdown");
			await pending;
		});

		expect(caught).toEqual([]);
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(runDeepDreamMock).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	// 取消不是「不等」：还在收尾的那一份仍然进 `inFlight` 账本，shutdown 有界等它
	// （否则原子发布的 tmp 文件会在进程退出时被截在半个状态）。
	it("session_shutdown waits for a deep-dream run that ignores the abort and keeps settling", async () => {
		let release: (() => void) | undefined;
		runDeepDreamMock.mockImplementationOnce(
			() =>
				new Promise<DeepDreamResult>((resolve) => {
					release = () => resolve({
						reportPath: "deep-dream/CANDIDATES.md",
						projectCount: 3,
						entryCount: 2,
						candidateCount: 1,
						stats: { drafted: 1, reviewKept: 1, rejectedByReview: 0, rejectedByGate: 0 },
						mode: "full",
						corpusBytes: 2048,
						distilledEntryCount: 0,
						summaryOnlyCitedIds: [],
					});
				}),
		);
		const { pi, commands, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());
		await commands["deep-dream"].handler(
			"",
			s.uiCtx({ hasUI: true, ui: { notify: vi.fn(), confirm: vi.fn().mockResolvedValue(true), setStatus: vi.fn() } }),
		);

		let settled = false;
		const shutdown = handlers["session_shutdown"][0]({ type: "session_shutdown", reason: "quit" }, s.uiCtx()).then(
			() => {
				settled = true;
			},
		);
		// 一个宏任务足够让「不等」的 shutdown 跑完：它还挂着就说明在等这一份。
		await flush();
		expect(settled).toBe(false);

		release?.();
		await shutdown;
		expect(settled).toBe(true);
	});

	it("session_shutdown gives up after lock.timeoutMs rather than hanging", async () => {
		await s.writeConfig({ extractMemories: { enabled: true } });
		await s.writeConfig({ lock: { timeoutMs: 30, snapshotKeep: 5 } });
		runTaskMock.mockImplementationOnce(() => new Promise(() => {}));
		const { pi, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());
		await handlers["agent_end"][0]({ messages: [{ role: "user", content: "hi" }] }, s.uiCtx());

		const started = Date.now();
		await handlers["session_shutdown"][0]({ type: "session_shutdown", reason: "quit" }, s.uiCtx());

		expect(Date.now() - started).toBeLessThan(2000);
	});

	it("session_shutdown resolves immediately when nothing is in flight", async () => {
		const { pi, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());

		// 空闲路径的契约是「根本不创建 give-up 定时器」（index.ts：`inFlight.size === 0` 直接 return）。
		// fake timers 下：若回归成「先挂定时器再 race」，调用一返回 getTimerCount 就 > 0，且
		// `await` 会悬死在不会推进的 fake 定时器上；`getTimerCount() === 0` 直接钉住「不挂 timer」。
		vi.useFakeTimers();
		try {
			const shutdown = handlers["session_shutdown"][0]({ type: "session_shutdown", reason: "quit" }, s.uiCtx());
			expect(vi.getTimerCount()).toBe(0);
			await shutdown;
		} finally {
			vi.useRealTimers();
		}
	});

	it("clears the shutdown give-up timer when the in-flight write finishes first", async () => {
		await s.writeConfig({ extractMemories: { enabled: true } });
		await s.writeConfig({ lock: { timeoutMs: 30, snapshotKeep: 5 } });
		let release: (() => void) | undefined;
		runTaskMock.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ skipped: true });
				}),
		);
		const { pi, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());
		await handlers["agent_end"][0]({ messages: [{ role: "user", content: "hi" }] }, s.uiCtx());

		vi.useFakeTimers();
		try {
			const shutdown = handlers["session_shutdown"][0]({ type: "session_shutdown", reason: "quit" }, s.uiCtx());
			// 兜底定时器已挂上（在途任务还没收尾）
			expect(vi.getTimerCount()).toBeGreaterThan(0);
			release?.();
			await shutdown;
			// race 由 in-flight 胜出：定时器不能继续挂在事件循环上（会拖长进程退出）
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["quit", "new", "resume", "fork", "reload"])(
		"%s uses the same flush path with sync.autoTimeoutMs and never presents null as success",
		async (reason) => {
			await enableTestSync(s, { autoTimeoutMs: 1234 });
			const notify = vi.fn();
			const { pi, handlers } = createFakePi();
			memoryFactory(pi as any);
			await handlers["session_start"][0]({}, s.uiCtx(uiWith(notify)));
			const engine = syncEngines.at(-1);
			if (!engine) throw new Error("sync engine was not prepared");
			const flush = vi.spyOn(engine, "flush").mockResolvedValue(null);
			const dispose = vi.spyOn(engine, "dispose");

			await handlers["session_shutdown"][0]({ type: "session_shutdown", reason }, s.uiCtx(uiWith(notify)));

			expect(flush).toHaveBeenCalledTimes(1);
			expect(flush).toHaveBeenCalledWith(1234);
			expect(dispose).toHaveBeenCalledTimes(1);
			expect(notify).not.toHaveBeenCalled();
		},
	);

	it("an ok:false flush result warns with its reason and next-session catch-up", async () => {
		await enableTestSync(s);
		const notify = vi.fn();
		const { pi, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());
		const engine = syncEngines.at(-1);
		if (!engine) throw new Error("sync engine was not prepared");
		const result: SyncRoundResult = {
			ok: false,
			skipped: { reason: "remote offline" },
			pulled: [],
			pushed: [],
			deletedLocal: [],
			deletedRemote: [],
			conflicts: [],
			rejected: [],
			unparsableLocal: [],
			outOfScopeRemote: [],
		};
		vi.spyOn(engine, "flush").mockResolvedValue(result);

		await handlers["session_shutdown"][0]({ reason: "quit" }, s.uiCtx(uiWith(notify)));

		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][0]).toContain("remote offline");
		expect(notify.mock.calls[0][0]).toMatch(/next session/);
	});

	it("registers existing inFlight before flush and awaits the current inFlight again after dispose", async () => {
		await enableTestSync(s);
		const { pi, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());
		const engine = syncEngines.at(-1);
		if (!engine) throw new Error("sync engine was not prepared");
		let releaseExisting!: () => void;
		const existing = new Promise<void>((resolve) => {
			releaseExisting = resolve;
		});
		let releaseLeftover!: () => void;
		const leftover = new Promise<void>((resolve) => {
			releaseLeftover = resolve;
		});
		let currentInFlight: Promise<unknown> | null = existing;
		vi.spyOn(engine, "inFlight", "get").mockImplementation(() => currentInFlight);
		const flush = vi.spyOn(engine, "flush").mockResolvedValue(null);
		const originalDispose = engine.dispose;
		const dispose = vi.spyOn(engine, "dispose").mockImplementation(() => {
			currentInFlight = leftover;
			originalDispose();
		});

		let settled = false;
		const shutdown = handlers["session_shutdown"][0]({ reason: "quit" }, s.uiCtx()).then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(flush).toHaveBeenCalledTimes(1);
		expect(dispose).not.toHaveBeenCalled();
		expect(settled).toBe(false);

		releaseExisting();
		await waitFor(() => dispose.mock.calls.length === 1, "shutdown dispose after existing inFlight");
		expect(settled).toBe(false);
		releaseLeftover();
		await shutdown;

		expect(settled).toBe(true);
		expect(flush).toHaveBeenCalledTimes(1);
		expect(dispose).toHaveBeenCalledTimes(1);
	});

	it("bounds the post-dispose inFlight wait by lock.timeoutMs and starts no new flush", async () => {
		await enableTestSync(s);
		await s.writeConfig({ lock: { timeoutMs: 30, snapshotKeep: 5 } });
		const { pi, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());
		const engine = syncEngines.at(-1);
		if (!engine) throw new Error("sync engine was not prepared");
		let currentInFlight: Promise<unknown> | null = null;
		vi.spyOn(engine, "inFlight", "get").mockImplementation(() => currentInFlight);
		const flush = vi.spyOn(engine, "flush").mockResolvedValue(null);
		const originalDispose = engine.dispose;
		vi.spyOn(engine, "dispose").mockImplementation(() => {
			currentInFlight = new Promise(() => {});
			originalDispose();
		});

		const started = Date.now();
		await handlers["session_shutdown"][0]({ reason: "reload" }, s.uiCtx());

		expect(Date.now() - started).toBeLessThan(2000);
		expect(flush).toHaveBeenCalledTimes(1);
	});

	it("does not create a give-up timer for an idle engine whose flush is already clean", async () => {
		await enableTestSync(s);
		const { pi, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());
		const engine = syncEngines.at(-1);
		if (!engine) throw new Error("sync engine was not prepared");
		const flush = vi.spyOn(engine, "flush");

		vi.useFakeTimers();
		try {
			const shutdown = handlers["session_shutdown"][0]({ reason: "quit" }, s.uiCtx());
			expect(vi.getTimerCount()).toBe(0);
			await shutdown;
			expect(flush).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("warns only once when the flush times out first and rejects later", async () => {
		await enableTestSync(s);
		await s.writeConfig({ lock: { timeoutMs: 30, snapshotKeep: 5 } });
		const notify = vi.fn();
		const { pi, handlers } = createFakePi();
		memoryFactory(pi as any);
		await handlers["session_start"][0]({}, s.uiCtx());
		const engine = syncEngines.at(-1);
		if (!engine) throw new Error("sync engine was not prepared");
		let rejectFlush!: (reason: Error) => void;
		vi.spyOn(engine, "flush").mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectFlush = reject;
				}),
		);

		const shutdown = handlers["session_shutdown"][0]({ reason: "quit" }, s.uiCtx(uiWith(notify)));
		await waitFor(() => notify.mock.calls.length === 1, "shutdown timeout warning");
		await expect(shutdown).resolves.toBeUndefined();
		rejectFlush(new Error("late remote failure"));
		await flush();

		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][0]).toContain("timed out");
	});

	it("handles a late flush rejection after the session context is disposed", async () => {
		await enableTestSync(s);
		const { pi, handlers } = createFakePi();
		memoryFactory(pi as any);
		const session = disposableCtx(s.cwd);
		await handlers["session_start"][0]({}, session.ctx);
		const engine = syncEngines.at(-1);
		if (!engine) throw new Error("sync engine was not prepared");
		let rejectFlush!: (reason: Error) => void;
		vi.spyOn(engine, "flush").mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectFlush = reject;
				}),
		);

		const caught = await captureUnhandledRejections(async () => {
			const shutdown = handlers["session_shutdown"][0]({ reason: "quit" }, session.ctx);
			session.dispose();
			rejectFlush(new Error("remote gone"));
			await expect(shutdown).resolves.toBeUndefined();
		});

		expect(caught).toEqual([]);
		expect(session.notify.mock.calls[0]?.[0]).toContain("remote gone");
	});
});
