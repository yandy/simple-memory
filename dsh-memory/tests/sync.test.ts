import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
	createGitSyncBackend,
	createSyncEngine,
	DEFAULT_CONFIG,
	devicePath,
	gitAvailable,
	manifestPath,
	MemoryStore,
	readManifest,
	remoteProjectKey,
	syncRootPath,
	withFsRetry,
} from "@yandy0725/memory-core";
import type {
	MemoryConfig,
	ProjectIdentity,
	SyncBackend,
	SyncConfig,
	SyncEngine,
} from "@yandy0725/memory-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDshSyncRuntime } from "../src/sync.js";
import type { DshSyncRuntime } from "../src/sync.js";

const execFileP = promisify(execFile);
const GIT = await gitAvailable();
const IDENTITY: ProjectIdentity = { kind: "git", key: "example.com/owner/repo" };
const PROJECT_KEY = "example.com__owner__repo";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolvePromise!: () => void;
	const promise = new Promise<void>((resolvePromiseFn) => {
		resolvePromise = resolvePromiseFn;
	});
	return { promise, resolve: resolvePromise };
}

describe.skipIf(!GIT)("dsh sync runtime", { timeout: 60_000 }, () => {
	let dir: string;
	let remote: string;
	let secondRemote: string;
	let thirdRemote: string;
	let runtimes: DshSyncRuntime[];
	/** 工厂捕获缝的账本：里面的实例都是真实现，core 的 runtime 刻意不把 backend 放上公开面。 */
	let backends: SyncBackend[];
	let engines: SyncEngine[];

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "am-dsh-sync-"));
		const emptyGitConfig = join(dir, "gitconfig-empty");
		await writeFile(emptyGitConfig, "", "utf8");
		vi.stubEnv("GIT_CONFIG_GLOBAL", emptyGitConfig);
		vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
		remote = join(dir, "remote.git");
		secondRemote = join(dir, "second.git");
		thirdRemote = join(dir, "third.git");
		for (const path of [remote, secondRemote, thirdRemote]) {
			await execFileP("git", ["init", "--bare", "--quiet", "--initial-branch=main", path]);
		}
		runtimes = [];
		backends = [];
		engines = [];
	});

	afterEach(async () => {
		for (const runtime of runtimes.reverse()) await runtime.dispose();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		// 即使 dispose() 已经 await 过 tail/inFlight，Windows 上被 abort 的 git 子进程也可能还没完全
		// 释放文件句柄，直接 rm 会撞 EBUSY（CI 实测）。withFsRetry 就是为这类瞬时占用设计的。
		await withFsRetry(() => rm(dir, { recursive: true, force: true }));
	});

	function config(over: Partial<SyncConfig> = {}, memoryDir = join(dir, "memory-root")): MemoryConfig {
		return {
			...DEFAULT_CONFIG,
			memoryDir,
			sync: {
				...DEFAULT_CONFIG.sync,
				enabled: true,
				remote,
				branch: "main",
				pullOnStart: false,
				pushOnWrite: false,
				pushDebounceMs: 10,
				autoTimeoutMs: 10_000,
				timeoutMs: 10_000,
				...over,
			},
		};
	}

	function storeFor(cfg: MemoryConfig, projectDir = join(dir, "project-memory")): MemoryStore {
		return new MemoryStore({
			memoryDir: projectDir,
			indexMaxLines: cfg.memIndexMaxLines,
			indexMaxBytes: cfg.memIndexMaxBytes,
			lock: cfg.lock,
		});
	}

	async function makeRuntime(
		cfg: MemoryConfig,
		store = storeFor(cfg),
		identity = IDENTITY,
		projectDir = join(dir, "project-memory"),
	): Promise<{ runtime: DshSyncRuntime | null; errors: string[]; notices: string[] }> {
		const assembled = await createDshSyncRuntime({
			config: cfg,
			store,
			projectDir,
			identity,
			now: () => new Date("2026-11-16T01:02:03.000Z"),
			// 只记录、不替换：装配出来的仍是 core 的公开真实现，spy 与 origin 断言都命中它。
			createBackend: (context) => {
				const backend = createGitSyncBackend(context);
				backends.push(backend);
				return backend;
			},
			createEngine: (engineOptions) => {
				const engine = createSyncEngine(engineOptions);
				engines.push(engine);
				return engine;
			},
		});
		if (assembled.runtime) runtimes.push(assembled.runtime);
		return assembled;
	}

	function currentBackend(): SyncBackend {
		const backend = backends.at(-1);
		if (!backend) throw new Error("sync backend was not assembled");
		return backend;
	}

	function paths(cfg: MemoryConfig) {
		const syncRoot = syncRootPath(resolve(cfg.memoryDir));
		return {
			syncRoot,
			manifest: manifestPath(syncRoot, remoteProjectKey(IDENTITY.key)),
			device: devicePath(syncRoot),
		};
	}

	async function exists(path: string): Promise<boolean> {
		try {
			await stat(path);
			return true;
		} catch {
			return false;
		}
	}

	async function remoteFile(remotePath: string, file: string): Promise<string> {
		const { stdout } = await execFileP("git", [
			"--git-dir",
			remotePath,
			"show",
			`main:git/${PROJECT_KEY}/${file}`,
		]);
		return stdout;
	}

	function remoteHash(remotePath: string): string {
		return createHash("sha256").update(remotePath).digest("hex");
	}

	async function seedRemote(fileName = "Remote-note.md"): Promise<void> {
		const cfg = config({}, join(dir, "seed-root"));
		const store = storeFor(cfg, join(dir, "seed-project"));
		await store.addEntry({ name: "Remote note", description: "from another device", body: "remote body" });
		const { runtime, errors } = await makeRuntime(cfg, store, IDENTITY, join(dir, "seed-project"));
		expect(errors).toEqual([]);
		if (!runtime) throw new Error("seed runtime was not created");
		expect((await runtime.startup()).ok).toBe(true);
		const pushed = await runtime.run("push", 10_000);
		expect(pushed).toMatchObject({ ok: true, value: { ok: true } });
		await expect(remoteFile(remote, fileName)).resolves.toContain("remote body");
	}

	it("gates disabled, non-git and invalid sync without creating sync state", async () => {
		const disabled = await makeRuntime(config({ enabled: false, remote: "" }));
		expect(disabled).toEqual({ runtime: null, errors: [], notices: [] });

		const nonGit = await makeRuntime(config(), storeFor(config()), { kind: "local", key: resolve(dir) });
		expect(nonGit.runtime).toBeNull();
		expect(nonGit.errors).toEqual([]);
		expect(nonGit.notices.join("\n")).toContain("only supports git projects");

		// 非 git 项目 + 未配置 remote：只报环境预告，不叠加用户无法兑现的 missing-remote 错误。
		const nonGitNoRemote = await makeRuntime(config({ remote: "" }), storeFor(config()), {
			kind: "local",
			key: resolve(dir),
		});
		expect(nonGitNoRemote.runtime).toBeNull();
		expect(nonGitNoRemote.errors).toEqual([]);
		expect(nonGitNoRemote.notices.join("\n")).toContain("only supports git projects");

		const invalid = await makeRuntime(config({ remote: "" }));
		expect(invalid.runtime).toBeNull();
		expect(invalid.errors.join("\n")).toContain('"sync.remote" is empty');
		expect(invalid.errors.join("\n")).toContain("plugin row config");
		expect(invalid.errors.join("\n")).not.toMatch(/settings\.json|extensionSettings\.pi-memory/);
		expect(await exists(syncRootPath(resolve(dir, "memory-root")))).toBe(false);
	});

	it("keeps status dry-run, initializes a v2 empty baseline lazily, and does not init twice", async () => {
		const cfg = config();
		const { runtime, errors } = await makeRuntime(cfg);
		expect(errors).toEqual([]);
		if (!runtime) throw new Error("runtime was not created");
		const state = paths(cfg);
		expect(runtime.engine).toBeNull();
		expect(await exists(state.device)).toBe(false);

		const dry = await runtime.status(10_000);
		expect(dry).toEqual({ ok: true, value: { initialized: false, origin: null } });
		expect(await exists(state.syncRoot)).toBe(false);
		expect(await exists(state.manifest)).toBe(false);

		const backend = currentBackend();
		const init = vi.spyOn(backend, "init");
		expect((await runtime.startup()).ok).toBe(true);
		expect(init).toHaveBeenCalledTimes(1);
		expect(runtime.engine).not.toBeNull();
		expect(await readFile(state.device, "utf8")).toContain("2026-11-16T01:02:03.000Z");
		const initializedRevision = (
			await execFileP("git", ["--git-dir", remote, "rev-parse", "main"])
		).stdout.trim();
		expect(initializedRevision).not.toBe("");
		expect(await readManifest(state.manifest)).toEqual({
			version: 2,
			transport: { remoteHash: remoteHash(remote), branch: "main" },
			base: { revision: initializedRevision, syncedAt: "2026-11-16T01:02:03.000Z" },
			files: {},
		});

		expect((await runtime.startup()).ok).toBe(true);
		expect(init).toHaveBeenCalledTimes(1);
	});

	it("runs one startup push that converges remote and previously unpublished local entries", async () => {
		await seedRemote();
		const cfg = config({ pullOnStart: true });
		const store = storeFor(cfg);
		await store.addEntry({ name: "Local note", description: "from this device", body: "local body" });
		const { runtime } = await makeRuntime(cfg, store);
		if (!runtime) throw new Error("runtime was not created");

		const started = await runtime.startup();
		expect(started).toMatchObject({
			ok: true,
			value: { ok: true, pulled: ["Remote-note.md"], pushed: ["Local-note.md"] },
		});
		expect((await store.listEntries()).map((entry) => entry.name).sort()).toEqual(["Local note", "Remote note"]);
		await expect(remoteFile(remote, "Local-note.md")).resolves.toContain("local body");
		await expect(remoteFile(remote, "Remote-note.md")).resolves.toContain("remote body");
	});

	it("spends one automatic budget across preparation and startup push", async () => {
		await seedRemote();
		const cfg = config({ pullOnStart: true, autoTimeoutMs: 10_000 });
		const store = storeFor(cfg);
		const { runtime } = await makeRuntime(cfg, store);
		if (!runtime) throw new Error("runtime was not created");
		// prepare 完成时预算已经耗尽；若实现另给 push 一份完整预算，这条就会拉回 Remote note。
		vi.spyOn(Date, "now").mockReturnValueOnce(1_000).mockReturnValue(99_000);

		const started = await runtime.startup();
		expect(started.ok).toBe(true);
		if (started.ok) {
			expect(started.value).toBeNull();
			expect(started.warning).toContain("automatic startup budget");
		}
		expect(await store.listEntries()).toEqual([]);
	});

	it("reports the local-entry conflict warning before the startup push begins", async () => {
		const cfg = config({ pullOnStart: true });
		const store = storeFor(cfg);
		await store.addEntry({ name: "Local", description: "local", body: "local" });
		const { runtime } = await makeRuntime(cfg, store);
		if (!runtime) throw new Error("runtime was not created");
		const events: string[] = [];

		const started = await runtime.startup((warning) => {
			events.push(warning.includes("conflict copies") ? "warning" : "other warning");
			const engine = runtime.engine;
			if (!engine) throw new Error("warning arrived before the engine was prepared");
			const push = engine.push.bind(engine);
			vi.spyOn(engine, "push").mockImplementation(async (timeoutMs) => {
				events.push("push");
				return push(timeoutMs);
			});
		});

		expect(started.ok).toBe(true);
		expect(events).toEqual(["warning", "push"]);
	});

	it("continues to use the initialized origin when the configured remote drifts", async () => {
		const firstConfig = config();
		const firstStore = storeFor(firstConfig);
		const first = await makeRuntime(firstConfig, firstStore);
		if (!first.runtime) throw new Error("first runtime was not created");
		expect((await first.runtime.startup()).ok).toBe(true);
		await firstStore.addEntry({ name: "One", description: "first", body: "one" });
		expect((await first.runtime.run("push", 10_000)).ok).toBe(true);
		await first.runtime.dispose();

		const drifted = config({ remote: secondRemote });
		const driftStore = storeFor(drifted);
		const second = await makeRuntime(drifted, driftStore);
		expect(second.errors.join("\n")).toContain("continuing to use origin");
		if (!second.runtime) throw new Error("drifted runtime was not created");
		expect((await second.runtime.startup()).ok).toBe(true);
		await driftStore.addEntry({ name: "Two", description: "second", body: "two" });
		expect((await second.runtime.run("push", 10_000)).ok).toBe(true);

		await expect(remoteFile(remote, "Two.md")).resolves.toContain("two");
		await expect(remoteFile(secondRemote, "Two.md")).rejects.toThrow();
		expect((await readManifest(paths(drifted).manifest))?.transport.remoteHash).toBe(remoteHash(remote));
	});

	it("changes origin with an empty v2 baseline and never publishes the replacement delta to the old origin", async () => {
		const cfg = config();
		const store = storeFor(cfg);
		const { runtime } = await makeRuntime(cfg, store);
		if (!runtime) throw new Error("runtime was not created");
		expect((await runtime.startup()).ok).toBe(true);
		await store.addEntry({ name: "Before", description: "before", body: "before" });
		expect((await runtime.run("push", 10_000)).ok).toBe(true);

		const changed = await runtime.changeRemote(secondRemote, 10_000);
		expect(changed).toEqual({
			ok: true,
			value: null,
			warning:
				"Memory sync initialized with 1 local entry; same-named entries with different content may be kept as deterministic conflict copies.",
		});
		expect(await currentBackend().getRemote()).toBe(secondRemote);
		expect(await readManifest(paths(cfg).manifest)).toMatchObject({
			version: 2,
			transport: { remoteHash: remoteHash(secondRemote), branch: "main" },
			files: {},
		});

		await store.addEntry({ name: "After", description: "after", body: "after" });
		expect((await runtime.run("push", 10_000)).ok).toBe(true);
		await expect(remoteFile(secondRemote, "After.md")).resolves.toContain("after");
		await expect(remoteFile(remote, "After.md")).rejects.toThrow();
	});

	it("queues a status behind an in-flight manual round and gates a new activity on changeRemote", async () => {
		const cfg = config();
		const { runtime } = await makeRuntime(cfg, storeFor(cfg));
		if (!runtime) throw new Error("runtime was not created");
		const backend = currentBackend();
		const readyCalls: string[] = [];
		const initEntered = deferred();
		const releaseInit = deferred();
		const originalInit = backend.init.bind(backend);
		vi.spyOn(backend, "init").mockImplementation(async (options) => {
			initEntered.resolve();
			await releaseInit.promise;
			return originalInit(options);
		});
		const originalReady = backend.ready.bind(backend);
		vi.spyOn(backend, "ready").mockImplementation(async () => {
			readyCalls.push("ready");
			return originalReady();
		});

		const round = runtime.run("pull", 10_000);
		await initEntered.promise;
		// 这一轮已经真的在跑（prepare 用掉了一次 ready 探测，engine 还没交付）。
		const status = runtime.status(10_000);
		await new Promise((resolveTimer) => setTimeout(resolveTimer, 100));
		// serial：排在后面的 status 不得在上一轮结束前开始；抢跑的话它会自己再探一次 backend.ready。
		expect(readyCalls).toEqual(["ready"]);

		const change = runtime.changeRemote(secondRemote, 10_000);
		// 换远端在公开调用时就同步关闸：之后的新活动立即 busy，而不是排到队尾共享前一活动的结果。
		const gated = await runtime.status(10_000);
		expect(gated.ok).toBe(false);
		if (!gated.ok) expect(gated.reason).toContain("already in progress");

		releaseInit.resolve();
		expect((await round).ok).toBe(true);
		expect((await status).ok).toBe(true);
		expect((await change).ok).toBe(true);
		expect(await backend.getRemote()).toBe(secondRemote);
	});

	it("rejects a second remote URL while a remote change is active", async () => {
		const cfg = config();
		const { runtime } = await makeRuntime(cfg, storeFor(cfg));
		if (!runtime) throw new Error("runtime was not created");
		expect((await runtime.startup()).ok).toBe(true);
		const backend = currentBackend();
		const original = backend.setRemote.bind(backend);
		const entered = deferred();
		const release = deferred();
		vi.spyOn(backend, "setRemote").mockImplementation(async (url, options) => {
			entered.resolve();
			await release.promise;
			await original(url, options);
		});

		const first = runtime.changeRemote(secondRemote, 10_000);
		await entered.promise;
		const second = await runtime.changeRemote(thirdRemote, 10_000);
		expect(second.ok).toBe(false);
		if (!second.ok) expect(second.reason).toContain("already in progress");
		release.resolve();
		expect((await first).ok).toBe(true);
		expect(await backend.getRemote()).toBe(secondRemote);
	});

	it("drains the old automatic round and carries a gated write into the replacement engine", async () => {
		const cfg = config({ pushOnWrite: true, pushDebounceMs: 10 });
		const store = storeFor(cfg);
		const { runtime } = await makeRuntime(cfg, store);
		if (!runtime) throw new Error("runtime was not created");
		expect((await runtime.startup()).ok).toBe(true);
		const oldEngine = runtime.engine;
		if (!oldEngine) throw new Error("engine was not prepared");
		const oldRound = deferred();
		Object.defineProperty(oldEngine, "inFlight", { configurable: true, get: () => oldRound.promise });
		const backend = currentBackend();
		const original = backend.setRemote.bind(backend);
		const setRemote = vi.spyOn(backend, "setRemote");

		await store.addEntry({ name: "Gap write", description: "during remote change", body: "gap body" });
		const changed = runtime.changeRemote(secondRemote, 10_000);
		runtime.noteWrite();
		await new Promise((resolveTimer) => setTimeout(resolveTimer, 20));
		expect(setRemote).not.toHaveBeenCalled();
		oldRound.resolve();
		expect((await changed).ok).toBe(true);
		// 收尾必须经同一注入工厂恢复一台新 engine：旧 dirty 与关闸写入才有下一次发布机会。
		expect(engines).toHaveLength(2);
		expect(engines.at(-1)).toBe(runtime.engine);

		await vi.waitFor(async () => {
			await expect(remoteFile(secondRemote, "Gap-write.md")).resolves.toContain("gap body");
		}, { timeout: 15_000, interval: 100 });
		await expect(remoteFile(remote, "Gap-write.md")).rejects.toThrow();
	});

	it("reports the local-entry conflict warning before a manual round runs", async () => {
		const cfg = config();
		const store = storeFor(cfg);
		await store.addEntry({ name: "Local", description: "local", body: "local" });
		const { runtime } = await makeRuntime(cfg, store);
		if (!runtime) throw new Error("runtime was not created");
		const events: string[] = [];

		const outcome = await runtime.run("pull", 10_000, (warning) => {
			events.push(warning.includes("conflict copies") ? "warning" : "other warning");
			const engine = runtime.engine;
			if (!engine) throw new Error("warning arrived before the engine was prepared");
			const pull = engine.pull.bind(engine);
			vi.spyOn(engine, "pull").mockImplementation(async (timeoutMs) => {
				events.push("pull");
				return pull(timeoutMs);
			});
		});

		expect(outcome.ok).toBe(true);
		expect(events).toEqual(["warning", "pull"]);
	});

	it("reports the local-entry conflict warning before changeRemote schedules the replacement write trigger", async () => {
		const cfg = config();
		const store = storeFor(cfg);
		await store.addEntry({ name: "Local", description: "local", body: "local" });
		const { runtime } = await makeRuntime(cfg, store);
		if (!runtime) throw new Error("runtime was not created");
		expect((await runtime.startup()).ok).toBe(true);
		const events: string[] = [];

		const changed = await runtime.changeRemote(secondRemote, 10_000, (warning) => {
			events.push(warning.includes("conflict copies") ? "warning" : "other warning");
			const engine = runtime.engine;
			if (!engine) throw new Error("warning arrived before the replacement engine was prepared");
			const noteWrite = engine.noteWrite.bind(engine);
			vi.spyOn(engine, "noteWrite").mockImplementation(() => {
				events.push("noteWrite");
				noteWrite();
			});
		});

		expect(changed.ok).toBe(true);
		expect(events).toEqual(["warning", "noteWrite"]);
	});

	it("clarifies that the origin already changed when preparation fails afterwards", async () => {
		const cfg = config();
		const { runtime } = await makeRuntime(cfg, storeFor(cfg));
		if (!runtime) throw new Error("runtime was not created");
		expect((await runtime.startup()).ok).toBe(true);
		const backend = currentBackend();
		vi.spyOn(backend, "init").mockRejectedValueOnce(new Error("network unreachable"));

		const changed = await runtime.changeRemote(secondRemote, 10_000);
		expect(changed.ok).toBe(false);
		if (!changed.ok) {
			expect(changed.reason).toContain("the origin was already changed to");
			expect(changed.reason).toContain(secondRemote);
			expect(changed.reason).toContain("network unreachable");
		}
		expect(await backend.getRemote()).toBe(secondRemote);
	});
});
