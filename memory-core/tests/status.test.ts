import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config.js";
import { moduleStatusRows } from "../src/orchestration/status.js";

describe("moduleStatusRows", () => {
	it("reports all three tasks in canonical order with the effective model", () => {
		const cfg = mergeConfig(DEFAULT_CONFIG, {
			defaults: { model: "p/base" },
			autoSurfacing: { enabled: false },
		});
		expect(moduleStatusRows(cfg, ["dream", "extractMemories", "autoSurfacing"])).toEqual([
			{ id: "dream", implemented: true, enabled: true, model: "p/base" },
			{ id: "extractMemories", implemented: true, enabled: false },
			{ id: "autoSurfacing", implemented: true, enabled: false },
		]);
	});

	// deep-dream 是手动任务，不进模块状态集合：适配层即使把 id 传进来也不多一行（仍是三行）。
	it("never reports deepDream, even when the id is listed", () => {
		expect(
			moduleStatusRows(DEFAULT_CONFIG, ["dream", "deepDream", "extractMemories", "autoSurfacing"]).map((r) => r.id),
		).toEqual(["dream", "extractMemories", "autoSurfacing"]);
	});

	it("marks tasks the adapter does not implement", () => {
		expect(moduleStatusRows(DEFAULT_CONFIG, ["autoSurfacing"]).map((r) => [r.id, r.implemented])).toEqual([
			["dream", false],
			["extractMemories", false],
			["autoSurfacing", true],
		]);
	});
});
