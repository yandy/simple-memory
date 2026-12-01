import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, MemoryStore, mergeConfig, withFsRetry } from "@yandy0725/memory-core";
import type { HeadlessAgentPort, HeadlessOutcome, HeadlessRunRequest, MemoryConfig } from "@yandy0725/memory-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeepDreamCommand } from "../src/commands.js";
import type { SessionMemoryRuntime } from "../src/store-registry.js";

/**
 * `/deep-dream` 的测试：它是**手动任务**，走的是既有零工具端口（两轮独立 `llm.stream()`），
 * 不建常驻 worker、不落调试会话。这些属性都在这里钉住。
 *
 * 每个用例都用**真**临时记忆根与真 entry 文件：语料发现、证据闸门与报告发布都是 core 在真盘上
 * 完成的，假根会让「三个 fixture 项目 → 3/3 证据门槛」这条断言失去意义。
 */

/** 显式的长等待：`vi.waitFor` 默认只有 1s，Windows CI 上的首次 fs 冷启动会撞它。 */
const WAIT = { timeout: 15_000 };

let dir: string;
let memoryDir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "am-deep-dream-cmd-"));
	memoryDir = join(dir, "mem");
});

afterEach(async () => {
	// 直接 rm 在 Windows 上会撞 EBUSY（CI 实测）：报告发布与语料复核都刚放掉句柄。
	await withFsRetry(() => rm(dir, { recursive: true, force: true }));
});

/** 一份合法 entry（frontmatter + 空行 + 正文），逐字按 core 的序列化格式手写。 */
function entryFile(body: string): string {
	return [
		"---",
		"name: Note",
		"description: a cross-project note",
		"type: feedback",
		"created: 2026-11-20",
		"modified: 2026-11-20T09:00:00.000Z",
		"---",
		"",
		body,
		"",
	].join("\n");
}

/** 真项目目录：`<memoryDir>/git/project-<n>`，每个项目一条 entry（`P00<n>-E001`）。 */
async function seedProjects(count: number): Promise<void> {
	for (let index = 0; index < count; index += 1) {
		const projectDir = join(memoryDir, "git", `project-${index}`);
		await mkdir(projectDir, { recursive: true });
		await writeFile(join(projectDir, "Note.md"), entryFile(`PROJECT-${index}-FULL-BODY 的完整正文。`), "utf8");
	}
}

function reportPath(): string {
	return join(memoryDir, "deep-dream", "CANDIDATES.md");
}

function sessionsPath(): string {
	return join(memoryDir, "deep-dream", "sessions");
}

function makeConfig(over: Record<string, unknown> = {}): MemoryConfig {
	return mergeConfig(structuredClone(DEFAULT_CONFIG), {
		memoryDir,
		deepDream: { model: "prov/deep", thinkLevel: "medium" },
		...over,
	});
}

/** 合法 entry 的模型回复：三个项目各一条证据，正好满足「3 个项目 ≥ 3」的门槛。 */
function reply(rule = "Each project logs the same release checklist."): HeadlessOutcome {
	const candidates = [
		{
			id: "C01",
			title: "Reuse the release checklist",
			rule,
			kind: "convention",
			rationale: "Three projects independently recorded the same checklist.",
			evidence: ["P001-E001", "P002-E001", "P003-E001"],
		},
	];
	return { status: "completed", text: JSON.stringify({ candidates }) };
}

function makeRuntime(cfg: MemoryConfig, over: Partial<SessionMemoryRuntime> = {}): SessionMemoryRuntime {
	return {
		sessionId: "s1",
		cwd: dir,
		config: cfg,
		store: new MemoryStore({
			memoryDir: cfg.memoryDir,
			indexMaxLines: cfg.memIndexMaxLines,
			indexMaxBytes: cfg.memIndexMaxBytes,
			lock: cfg.lock,
		}),
		memoryDir: cfg.memoryDir,
		error: null,
		surfacing: { available: false, reason: "off" },
		...over,
	};
}

function makeDeps(rt: SessionMemoryRuntime | undefined) {
	const requests: HeadlessRunRequest[] = [];
	const warnings: string[] = [];
	const infos: string[] = [];
	const replies: HeadlessOutcome[] = [];
	let hold: Promise<void> | undefined;
	const headless: HeadlessAgentPort = {
		async run(req) {
			requests.push(req);
			// 让用例能在「命令已经返回、两轮还没跑完」的窗口里观察后台行为。
			if (hold !== undefined) await hold;
			const next = replies.shift();
			if (next === undefined) {
				return { status: "not-run", cause: "host-refused", detail: "no scripted reply" };
			}
			return next;
		},
	};
	return {
		requests,
		warnings,
		infos,
		replies,
		/** 门闩：设置后每个请求都会停在这里，直到用例放行。 */
		setHold(gate: Promise<void>) {
			hold = gate;
		},
		deps: {
			registry: { get: (sessionId: string) => (rt !== undefined && rt.sessionId === sessionId ? rt : undefined) },
			headlessFor: () => headless,
			warn: (message: string, ...params: unknown[]) => warnings.push([message, ...params].join(" ")),
			info: (message: string, ...params: unknown[]) => infos.push([message, ...params].join(" ")),
		},
	};
}

function makeInv(signal?: AbortSignal) {
	return { agent: { session: { id: "s1" } }, rawInput: "", signal };
}

describe("/deep-dream — 发起前的门禁", () => {
	it("reports the missing runtime instead of pretending to start", async () => {
		await seedProjects(3);
		const rig = makeDeps(undefined);

		const result = await createDeepDreamCommand(rig.deps).handler(makeInv(new AbortController().signal));

		expect(result.kind).toBe("error");
		expect(result.text).toContain("no memory runtime");
		expect(rig.requests).toEqual([]);
	});

	it("reports a broken memory layer", async () => {
		await seedProjects(3);
		const rt = makeRuntime(makeConfig(), { store: null, memoryDir: null, error: "no writable dir" });
		const rig = makeDeps(rt);

		const result = await createDeepDreamCommand(rig.deps).handler(makeInv(new AbortController().signal));

		expect(result.kind).toBe("error");
		expect(result.text).toContain("no writable dir");
		expect(rig.requests).toEqual([]);
	});

	it("names deepDream.model in the plugin row config when no model is configured", async () => {
		await seedProjects(3);
		// core 的 `requiredModel` 用的是 pi 词汇（"set deepDream.model … in memory.json"），dsh 自己报这条错：
		// 提到 memory.json 会把用户引到一个 dsh 根本不读的文件上。
		const cfg = makeConfig();
		const withoutModel: MemoryConfig = { ...cfg, deepDream: { ...cfg.deepDream, model: undefined } };
		const rig = makeDeps(makeRuntime(withoutModel));

		const result = await createDeepDreamCommand(rig.deps).handler(makeInv(new AbortController().signal));

		expect(result.kind).toBe("error");
		expect(result.text).toContain("deepDream.model");
		expect(result.text).not.toContain("memory.json");
		expect(rig.requests).toEqual([]);
	});

	it("rejects a deepDream model ref that is not provider/model", async () => {
		await seedProjects(3);
		const rig = makeDeps(makeRuntime(makeConfig({ deepDream: { model: "deepseek-flash" } })));

		const result = await createDeepDreamCommand(rig.deps).handler(makeInv(new AbortController().signal));

		expect(result.kind).toBe("error");
		expect(result.text).toContain("<provider>/<model>");
		expect(result.text).not.toContain("memory.json");
		expect(rig.requests).toEqual([]);
	});
});

describe("/deep-dream — 发起之后", () => {
	it("returns immediately, then logs two zero-tool rounds, the candidate count and the report path", async () => {
		await seedProjects(3);
		const rig = makeDeps(makeRuntime(makeConfig()));
		rig.replies.push(reply(), reply("Reviewed rule kept verbatim."));
		const controller = new AbortController();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		rig.setHold(gate);

		const result = await createDeepDreamCommand(rig.deps).handler(makeInv(controller.signal));

		// dsh 没有状态行：回执立刻返回，结果写宿主日志。命令不 await 两轮 headless（各 600s）。
		expect(result.kind).toBe("success");
		expect(result.text).toContain("Deep dream started");
		// 回执是唯一的隐私披露点：分析范围（本机 memory 根的全部项目）、完整正文外发、生效模型。
		expect(result.text).toContain(memoryDir);
		expect(result.text).toContain("prov/deep");
		expect(result.text).toContain("full entry contents");
		expect(result.text).toContain("read-only");
		expect(rig.infos).toEqual([]);
		// 后台才开始的证据：命令返回时端口一次都还没被调用。
		expect(rig.requests).toEqual([]);

		release();
		await vi.waitFor(() => expect(rig.infos.join("\n")).toContain("Report:"), WAIT);

		// 两轮彼此独立的零工具请求（不共用上下文），都拿调用方的 inv.signal。
		expect(rig.requests).toHaveLength(2);
		expect(rig.requests[0]).not.toBe(rig.requests[1]);
		for (const request of rig.requests) {
			expect(request.builtinTools).toBe("none");
			expect(request.memoryTool).toBeNull();
			expect(request.maxTurns).toBe(1);
			expect(request.model).toBe("prov/deep");
			expect(request.effort).toBe("medium");
			expect(request.cwd).toBe(memoryDir);
			expect(request.signal).toBe(controller.signal);
		}

		const logged = rig.infos.join("\n");
		expect(logged).toContain("deep-dream finished");
		expect(logged).toContain("1 candidate");
		expect(logged).toContain("3 projects");
		expect(logged).toContain("3 entries");
		expect(logged).toContain(reportPath());
		expect(rig.warnings).toEqual([]);

		// 报告真的落盘，且候选来自两轮之后。
		const report = await readFile(reportPath(), "utf8");
		expect(report).toContain("Reuse the release checklist");
		expect(report).toContain("Reviewed rule kept verbatim.");
	});

	it.each([
		{ count: 0, scope: "0 projects, 0 entries" },
		{ count: 1, scope: "1 project, 1 entry" },
	])("logs an honest did-not-run summary for $scope", async ({ count, scope }) => {
		await seedProjects(count);
		const rig = makeDeps(makeRuntime(makeConfig()));

		const result = await createDeepDreamCommand(rig.deps).handler(makeInv(new AbortController().signal));

		expect(result.kind).toBe("success");
		await vi.waitFor(() => expect(rig.infos.join("\n")).toContain("Report:"), WAIT);
		const logged = rig.infos.join("\n");
		expect(logged).toContain(
			`did not run; found ${scope}; cross-project analysis needs at least 2 projects, so no model was called. Report: ${reportPath()}`,
		);
		expect(logged).not.toContain("analyzed");
		expect(logged).not.toContain("evidence bar");
		expect(rig.requests).toEqual([]);
		expect(rig.warnings).toEqual([]);
	});

	it("ignores deepDream.sessionPersistence: no debug session directory is created", async () => {
		await seedProjects(3);
		const rig = makeDeps(
			makeRuntime(makeConfig({ deepDream: { model: "prov/deep", sessionPersistence: { enabled: true } } })),
		);
		rig.replies.push(reply(), reply());

		const result = await createDeepDreamCommand(rig.deps).handler(makeInv(new AbortController().signal));
		expect(result.kind).toBe("success");

		await vi.waitFor(() => expect(rig.infos.join("\n")).toContain("Report:"), WAIT);

		// 配置字段照旧被接受并原样交给 core（两轮请求都带着它），但 dsh 的零工具端口没有会话可落盘：
		// 明确忽略且不建调试目录 —— 首版不为它另造持久化机制。
		expect(rig.requests).toHaveLength(2);
		for (const request of rig.requests) {
			expect(request.sessionPersistence).toEqual({ enabled: true, sessionDir: sessionsPath() });
		}
		expect(existsSync(sessionsPath())).toBe(false);
		expect(existsSync(reportPath())).toBe(true);
	});

	it("logs a readable failure when a round did not complete, without a success line", async () => {
		await seedProjects(3);
		const rig = makeDeps(makeRuntime(makeConfig()));
		rig.replies.push({ status: "not-run", cause: "host-refused", detail: "MODEL_UNAVAILABLE: no such model" });

		await createDeepDreamCommand(rig.deps).handler(makeInv(new AbortController().signal));

		await vi.waitFor(() => expect(rig.warnings.join("\n")).toContain("deep-dream failed"), WAIT);

		const logged = rig.warnings.join("\n");
		expect(logged).toContain("deep-dream failed");
		// core 把 not-run 的 cause/detail 变成错误文案：用户能看到真实原因，而不是一句「失败了」。
		expect(logged).toContain("host-refused");
		expect(logged).toContain("MODEL_UNAVAILABLE: no such model");
		expect(rig.infos).toEqual([]);
		// 失败轮发生在发布之前：旧报告不存在，也不该出现半份新报告。
		expect(existsSync(reportPath())).toBe(false);
	});
});

describe("/deep-dream — 命令元数据", () => {
	it("omits `input` entirely, because the host rejects an empty hint", () => {
		// 与 `/dream` 同一条真机回归：`input: { hint: "" }` 会让宿主的 `normalizeDefinition` 抛错，
		// `apply` 抛错 = cordis 回滚整个 bundle。/deep-dream 不收参数，就不该给 `input`。
		const command = createDeepDreamCommand(makeDeps(undefined).deps);
		expect(command.name).toBe("deep-dream");
		expect(command.input).toBeUndefined();
		expect(command.description.length).toBeGreaterThan(0);
		expect(typeof command.handler).toBe("function");
	});
});
