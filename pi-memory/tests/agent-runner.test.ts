import { join } from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

// Hoisted mocks — plain vi.fn() so vi.mock factory can reference them.
// Configuration (mockResolvedValue, etc.) happens after vi.mock.
const mocks = vi.hoisted(() => ({
	promptMock: vi.fn(),
	abortMock: vi.fn(),
	steerMock: vi.fn(),
	disposeMock: vi.fn(),
	subscribeMock: vi.fn(),
	createAgentSessionMock: vi.fn(),
	inMemoryMock: vi.fn().mockReturnValue({ getSessionId: () => "s1" }),
	createSessionMock: vi.fn().mockReturnValue({ getSessionId: () => "s2" }),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	createAgentSession: mocks.createAgentSessionMock,
	DefaultResourceLoader: vi.fn().mockImplementation(function () {
		return { reload: vi.fn().mockResolvedValue(undefined) };
	}),
	SessionManager: {
		inMemory: mocks.inMemoryMock,
		create: mocks.createSessionMock,
	},
	SettingsManager: { inMemory: vi.fn().mockReturnValue({}) },
	getAgentDir: vi.fn().mockReturnValue("/home/fake/.pi/agent"),
}));

// Configure mocks after vi.mock (but before any tests run)
mocks.promptMock.mockResolvedValue(undefined);
mocks.abortMock.mockResolvedValue(undefined);
mocks.steerMock.mockResolvedValue(undefined);
mocks.subscribeMock.mockReturnValue(() => {});
mocks.createAgentSessionMock.mockResolvedValue({
	session: {
		prompt: mocks.promptMock,
		subscribe: mocks.subscribeMock,
		abort: mocks.abortMock,
		steer: mocks.steerMock,
		dispose: mocks.disposeMock,
		getLastAssistantText: vi.fn().mockReturnValue(""),
		getActiveToolNames: () => ["read", "write", "edit", "ls"],
		setActiveToolsByName: vi.fn(),
	},
	extensionsResult: {},
});

import type { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createPiHeadlessAgent, replayRegisteredProviders, runHeadlessAgent } from "../src/agent-runner";

const { promptMock, abortMock, steerMock, disposeMock, subscribeMock, createAgentSessionMock, inMemoryMock, createSessionMock } = mocks;

const fakeRegistry = {
	find: vi.fn((_p: string, id: string) => (id === "deepseek-v4-flash" ? { id } : undefined)),
	getAvailable: () => [{ provider: "deepseek", id: "deepseek-v4-flash", name: "Flash" }],
	getAll: () => [{ provider: "deepseek", id: "deepseek-v4-flash", name: "Flash" }],
	getRegisteredProviderIds: () => [] as string[],
	getRegisteredProviderConfig: () => undefined,
	getRegisteredNativeProvider: () => undefined,
} as any;

beforeEach(() => {
	promptMock.mockClear();
	abortMock.mockClear();
	steerMock.mockClear();
	disposeMock.mockClear();
	subscribeMock.mockClear();
	createAgentSessionMock.mockClear();
	inMemoryMock.mockClear();
	createSessionMock.mockClear();
});

describe("runHeadlessAgent", () => {
	it("creates session with inMemory managers, no bindExtensions, disposes in finally", async () => {
		// subscribe captures the listener; we emit agent_end to let prompt resolve
		subscribeMock.mockImplementation((listener: any) => {
			// emit turn_end + message sequence after prompt is called
			queueMicrotask(() => {
				listener({ type: "message_start", message: {} });
				listener({
					type: "message_update",
					message: {},
					assistantMessageEvent: { type: "text_delta", delta: "Hello ", contentIndex: 0 },
				});
				listener({
					type: "message_update",
					message: {},
					assistantMessageEvent: { type: "text_delta", delta: "world", contentIndex: 0 },
				});
				listener({ type: "message_end", message: {} });
				listener({ type: "turn_end", message: {}, toolResults: [] });
				listener({ type: "agent_end", messages: [], willRetry: false });
			});
			return () => {};
		});

		const result = await runHeadlessAgent({
			task: "do something",
			cwd: "/mem",
			modelRegistry: fakeRegistry,
			model: "deepseek/deepseek-v4-flash",
			thinkLevel: "high",
		});

		expect(result).toBe("Hello world");
		expect(createAgentSessionMock).toHaveBeenCalledTimes(1);
		// tools restricted to memory agent tools
		const opts = createAgentSessionMock.mock.calls[0][0];
		expect(opts.tools).toEqual(["read", "write", "edit", "ls"]);
		expect(opts.sessionManager).toBeDefined(); // inMemory
		// disposed
		expect(disposeMock).toHaveBeenCalledTimes(1);
	});

	it("resolves configured model string via resolver", async () => {
		subscribeMock.mockImplementation((listener: any) => {
			queueMicrotask(() => {
				listener({ type: "message_end", message: {} });
				listener({ type: "turn_end", message: {}, toolResults: [] });
				listener({ type: "agent_end", messages: [], willRetry: false });
			});
			return () => {};
		});

		await runHeadlessAgent({
			task: "x",
			cwd: "/mem",
			modelRegistry: fakeRegistry,
			model: "deepseek/deepseek-v4-flash",
		});

		const opts = createAgentSessionMock.mock.calls[0][0];
		expect(opts.model).toEqual({ id: "deepseek-v4-flash" });
	});

	it("disposes even when prompt throws", async () => {
		promptMock.mockRejectedValueOnce(new Error("boom"));
		await expect(
			runHeadlessAgent({
				task: "x",
				cwd: "/mem",
				modelRegistry: fakeRegistry,
				model: "deepseek/deepseek-v4-flash",
			}),
		).rejects.toThrow("boom");
		expect(disposeMock).toHaveBeenCalledTimes(1);
	});

	it("rejects an already-aborted signal before initialization creates a session", async () => {
		const controller = new AbortController();
		const reason = new Error("cancelled before initialization");
		controller.abort(reason);

		await expect(
			runHeadlessAgent({
				task: "x",
				cwd: "/mem",
				modelRegistry: fakeRegistry,
				model: "deepseek/deepseek-v4-flash",
				signal: controller.signal,
			}),
		).rejects.toBe(reason);

		expect(createAgentSessionMock).not.toHaveBeenCalled();
		expect(promptMock).not.toHaveBeenCalled();
		expect(disposeMock).not.toHaveBeenCalled();
	});

	it("disposes a session created after abort and never prompts it", async () => {
		const controller = new AbortController();
		const reason = new Error("cancelled while createAgentSession was pending");
		let releaseCreate: ((value: unknown) => void) | undefined;
		const blockedCreate = new Promise((resolve) => {
			releaseCreate = resolve;
		});
		createAgentSessionMock.mockReturnValueOnce(blockedCreate);

		const running = runHeadlessAgent({
			task: "x",
			cwd: "/mem",
			modelRegistry: fakeRegistry,
			model: "deepseek/deepseek-v4-flash",
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(createAgentSessionMock).toHaveBeenCalledTimes(1), { timeout: 15_000 });
		controller.abort(reason);
		releaseCreate?.({
			session: {
				prompt: promptMock,
				subscribe: subscribeMock,
				abort: abortMock,
				steer: steerMock,
				dispose: disposeMock,
				getLastAssistantText: vi.fn().mockReturnValue(""),
			},
			extensionsResult: {},
		});

		await expect(running).rejects.toBe(reason);
		expect(promptMock).not.toHaveBeenCalled();
		expect(disposeMock).toHaveBeenCalledTimes(1);
	});

	it("aborts on signal", async () => {
		const controller = new AbortController();

		// Make prompt hang so abort fires during execution
		let resolvePrompt: () => void;
		const pendingPrompt = new Promise<void>((r) => {
			resolvePrompt = r;
		});
		promptMock.mockReturnValueOnce(pendingPrompt);

		subscribeMock.mockImplementation((listener: any) => {
			queueMicrotask(() => {
				listener({ type: "message_end", message: {} });
				listener({ type: "turn_end", message: {}, toolResults: [] });
				listener({ type: "agent_end", messages: [], willRetry: false });
			});
			return () => {};
		});

		const p = runHeadlessAgent({
			task: "x",
			cwd: "/mem",
			modelRegistry: fakeRegistry,
			model: "deepseek/deepseek-v4-flash",
			signal: controller.signal,
		});
		// Let createAgentSession + subscribe events drain
		await new Promise((r) => setTimeout(r, 0));
		controller.abort();
		resolvePrompt!();
		await p;
		expect(abortMock).toHaveBeenCalled();
	});

	it("rejects after timeoutMs and disposes", async () => {
		// prompt stays pending forever (never resolves)
		const neverPromise = new Promise<void>(() => {});
		promptMock.mockReturnValueOnce(neverPromise);

		// subscribe mock: no-op listener that returns no-op unsubscribe
		subscribeMock.mockReturnValue(() => {});

		await expect(
			runHeadlessAgent({
				task: "x",
				cwd: "/mem",
				modelRegistry: fakeRegistry,
				model: "deepseek/deepseek-v4-flash",
				timeoutMs: 50,
			}),
		).rejects.toThrow(/timed out after 50ms/);

		// finally block still runs on timeout rejection
		expect(disposeMock).toHaveBeenCalledTimes(1);
	});

	it("enforces maxTurns soft-limit and hard-abort", async () => {
		// prompt stays pending until we explicitly resolve
		let resolvePrompt: () => void = () => {};
		const pendingPrompt = new Promise<void>((r) => {
			resolvePrompt = r;
		});
		promptMock.mockReturnValueOnce(pendingPrompt);

		let listener: any;
		subscribeMock.mockImplementation((l: any) => {
			listener = l;
			return () => {};
		});

		const promise = runHeadlessAgent({
			task: "x",
			cwd: "/mem",
			modelRegistry: fakeRegistry,
			model: "deepseek/deepseek-v4-flash",
			maxTurns: 2,
		});

		// Wait for runHeadlessAgent to reach await promptPromise
		// (loader.reload + createAgentSession both resolve in microtasks)
		await new Promise((r) => setTimeout(r, 0));

		// 1st turn_end: no limits triggered
		listener({ type: "turn_end", message: {}, toolResults: [] });
		expect(steerMock).not.toHaveBeenCalled();
		expect(abortMock).not.toHaveBeenCalled();

		// 2nd turn_end: turnCount=2 >= maxTurns=2 -> soft limit, steer called
		listener({ type: "turn_end", message: {}, toolResults: [] });
		expect(steerMock).toHaveBeenCalledTimes(1);
		expect(steerMock).toHaveBeenCalledWith(
			"You have reached your turn limit. Finish now.",
		);
		expect(abortMock).not.toHaveBeenCalled();

		// 3rd turn_end: turnCount=3 = maxTurns+GRACE_TURNS -> hard abort
		listener({ type: "turn_end", message: {}, toolResults: [] });
		expect(abortMock).toHaveBeenCalledTimes(1);

		// Resolve prompt so the function can finish and finally block runs
		resolvePrompt();
		await promise;
		expect(disposeMock).toHaveBeenCalledTimes(1);
	});


	it("passes custom tools and empty built-in tools when specified", async () => {
		subscribeMock.mockImplementation((listener: any) => {
			queueMicrotask(() => {
				listener({ type: "message_end", message: {} });
				listener({ type: "turn_end", message: {}, toolResults: [] });
				listener({ type: "agent_end", messages: [], willRetry: false });
			});
			return () => {};
		});

		const customTool = { name: "my_tool", label: "My Tool", description: "custom", parameters: {}, execute: async () => ({ details: {}, content: [] }) };
		await runHeadlessAgent({
			task: "x",
			cwd: "/mem",
			modelRegistry: fakeRegistry,
			model: "deepseek/deepseek-v4-flash",
			tools: [],
			customTools: [customTool],
		});
		const opts = createAgentSessionMock.mock.calls[0][0];
		expect(opts.tools).toEqual([]);
		expect(opts.customTools).toEqual([customTool]);
	});

	it("forwards noTools and leaves tools undefined so custom tools are not filtered out", async () => {
		subscribeMock.mockImplementation((listener: any) => {
			queueMicrotask(() => {
				listener({ type: "message_end", message: {} });
				listener({ type: "turn_end", message: {}, toolResults: [] });
				listener({ type: "agent_end", messages: [], willRetry: false });
			});
			return () => {};
		});

		const customTool = { name: "memory", label: "Memory", description: "primitives", parameters: {}, execute: async () => ({ details: {}, content: [] }) };
		await runHeadlessAgent({
			task: "x",
			cwd: "/mem",
			modelRegistry: fakeRegistry,
			model: "deepseek/deepseek-v4-flash",
			noTools: "builtin",
			customTools: [customTool],
		});

		const opts = createAgentSessionMock.mock.calls[0][0];
		expect(opts.noTools).toBe("builtin");
		// tools 必须是 undefined：白名单（哪怕空数组）会把 customTools 一起滤掉。
		expect(opts.tools).toBeUndefined();
		expect(opts.customTools).toEqual([customTool]);
	});
	it("uses SessionManager.create when sessionPersistence.enabled is true", async () => {
		subscribeMock.mockImplementation((listener: any) => {
			queueMicrotask(() => {
				listener({ type: "message_end", message: {} });
				listener({ type: "turn_end", message: {}, toolResults: [] });
				listener({ type: "agent_end", messages: [], willRetry: false });
			});
			return () => {};
		});

		await runHeadlessAgent({
			task: "x",
			cwd: "/mem",
			modelRegistry: fakeRegistry,
			model: "deepseek/deepseek-v4-flash",
			sessionPersistence: { enabled: true },
		});

		expect(createSessionMock).toHaveBeenCalledWith(
			"/mem",
			// 默认的 sessions 目录由实现内部 `join(cwd, "sessions")` 算出（src/agent-runner.ts:83），
			// 所以期望值必须用 join 构造：Windows 上它是 `\mem\sessions`，写死 `/mem/sessions` 会红。
			join("/mem", "sessions"),
		);
		expect(inMemoryMock).not.toHaveBeenCalled();
	});

	it("uses custom sessionDir when sessionPersistence.sessionDir is set", async () => {
		subscribeMock.mockImplementation((listener: any) => {
			queueMicrotask(() => {
				listener({ type: "message_end", message: {} });
				listener({ type: "turn_end", message: {}, toolResults: [] });
				listener({ type: "agent_end", messages: [], willRetry: false });
			});
			return () => {};
		});

		await runHeadlessAgent({
			task: "x",
			cwd: "/mem",
			modelRegistry: fakeRegistry,
			model: "deepseek/deepseek-v4-flash",
			sessionPersistence: { enabled: true, sessionDir: "/custom/sessions" },
		});

		expect(createSessionMock).toHaveBeenCalledWith("/mem", "/custom/sessions");
		expect(inMemoryMock).not.toHaveBeenCalled();
	});

	it("throws when the configured model cannot be resolved", async () => {
		await expect(
			runHeadlessAgent({
				task: "x",
				cwd: "/mem",
				modelRegistry: fakeRegistry,
				model: "nope/nope",
			}),
		).rejects.toThrow('model "nope/nope" is not resolvable (unknown id or missing credentials)');
	});
});

describe("createPiHeadlessAgent", () => {
	const request = {
		task: "t",
		cwd: "/mem",
		model: "deepseek/deepseek-v4-flash",
		builtinTools: "none" as const,
		memoryTool: null,
	};
	const deps = {
		modelRegistry: fakeRegistry,
		buildMemoryTool: () => ({ name: "memory", label: "Memory", description: "primitives", parameters: {} }) as any,
	};

	it("wraps a finished headless run as completed", async () => {
		subscribeMock.mockImplementation((listener: any) => {
			queueMicrotask(() => {
				listener({ type: "message_start", message: {} });
				listener({
					type: "message_update",
					message: {},
					assistantMessageEvent: { type: "text_delta", delta: "hello", contentIndex: 0 },
				});
				listener({ type: "message_end", message: {} });
				listener({ type: "turn_end", message: {}, toolResults: [] });
				listener({ type: "agent_end", messages: [], willRetry: false });
			});
			return () => {};
		});

		const port = createPiHeadlessAgent(deps);
		expect(await port.run({ ...request, task: "hello" })).toEqual({ status: "completed", text: "hello" });
	});

	it("keeps throwing on timeout instead of inventing an outcome", async () => {
		promptMock.mockReturnValueOnce(new Promise<void>(() => {}));
		subscribeMock.mockReturnValue(() => {});

		const port = createPiHeadlessAgent(deps);

		await expect(port.run({ ...request, timeoutMs: 50 })).rejects.toThrow(/timed out after 50ms/);
	});
});

describe("replayRegisteredProviders", () => {
	const fakeRuntime = () => ({ registerProvider: vi.fn(), registerNativeProvider: vi.fn() });
	const asRegistry = (over: Record<string, unknown>) => over as unknown as ModelRegistry;
	const asRuntime = (over: ReturnType<typeof fakeRuntime>) => over as unknown as ModelRuntime;

	// 宿主的默认 runtime 只有 builtin + models.json；另一扩展用 pi.registerProvider 注册的
	// provider 若不搬过去，模型会在 headless 执行时变成 `Unknown provider`（自动浮现还会吞掉错误）。
	it("replays both config-style and native runtime providers", () => {
		const native = { id: "native-only" };
		const config = { baseUrl: "https://example.test" };
		const runtime = fakeRuntime();
		const registry = asRegistry({
			getRegisteredProviderIds: () => ["native-only", "config-only"],
			getRegisteredNativeProvider: (id: string) => (id === "native-only" ? native : undefined),
			getRegisteredProviderConfig: (id: string) => (id === "config-only" ? config : undefined),
		});

		replayRegisteredProviders(registry, asRuntime(runtime));

		// native 走 registerNativeProvider，config 走 registerProvider：搬错类型在真实宿主上
		// 同样表现成 Unknown provider，所以两条路径分开钉。
		expect(runtime.registerNativeProvider).toHaveBeenCalledWith(native);
		expect(runtime.registerProvider).toHaveBeenCalledWith("config-only", config);
		expect(runtime.registerProvider).toHaveBeenCalledTimes(1);
	});

	it("skips ids that expose neither a native provider nor a config", () => {
		const runtime = fakeRuntime();
		const registry = asRegistry({
			getRegisteredProviderIds: () => ["gone"],
			getRegisteredNativeProvider: () => undefined,
			getRegisteredProviderConfig: () => undefined,
		});

		replayRegisteredProviders(registry, asRuntime(runtime));

		expect(runtime.registerNativeProvider).not.toHaveBeenCalled();
		expect(runtime.registerProvider).not.toHaveBeenCalled();
	});

	it("does nothing when the host registered no providers at runtime", () => {
		const runtime = fakeRuntime();
		const registry = asRegistry({ getRegisteredProviderIds: () => [] });

		replayRegisteredProviders(registry, asRuntime(runtime));

		expect(runtime.registerNativeProvider).not.toHaveBeenCalled();
		expect(runtime.registerProvider).not.toHaveBeenCalled();
	});
});
