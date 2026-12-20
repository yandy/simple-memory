import { describe, expect, it } from "vitest";
import { MEMORY_TOOL_GUIDELINES } from "../src/tool/texts.js";

describe("memory tool guidelines", () => {
	it("keeps the write gate and low-value-fact exclusions", () => {
		const gate = MEMORY_TOOL_GUIDELINES[0] ?? "";

		for (const phrase of [
			"future sessions",
			"project constraints",
			"user preferences",
			"process rules",
			"durable decisions",
			"lessons learned",
			"completed work",
			"repository status",
			"one command",
			"one-time",
			"obvious",
			"When in doubt, skip",
		]) {
			expect(gate, phrase).toContain(phrase);
		}
		expect(gate).not.toContain("Each memory lives in its own file");
	});
});
