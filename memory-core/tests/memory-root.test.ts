import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultMemoryRoot, xdgMemoryRoot } from "../src/config.js";

/**
 * XDG 数据根公式。
 *
 * 单独抽出来是因为它不只被 `defaultMemoryRoot` 用：它同时是「上一版的数据根」的定义，
 * 需要指出旧目录的地方都得用同一份公式。
 */
describe("xdgMemoryRoot", () => {
	it("uses XDG_DATA_HOME when it is an absolute path", () => {
		expect(xdgMemoryRoot({ XDG_DATA_HOME: "/data" }, "/home/u")).toBe(join("/data", "simple-memory"));
	});

	it("falls back to ~/.local/share when XDG_DATA_HOME is unset", () => {
		expect(xdgMemoryRoot({}, "/home/u")).toBe(join("/home/u", ".local", "share", "simple-memory"));
	});

	// 相对根会让「哪个项目用哪个目录」取决于 cwd，共享就失效了。
	it("ignores a relative, empty or whitespace-only XDG_DATA_HOME", () => {
		for (const value of ["data", "../data", "", "   ", "\t"]) {
			expect(xdgMemoryRoot({ XDG_DATA_HOME: value }, "/home/u")).toBe(
				join("/home/u", ".local", "share", "simple-memory"),
			);
		}
	});

	it("trims surrounding whitespace of a valid XDG_DATA_HOME", () => {
		expect(xdgMemoryRoot({ XDG_DATA_HOME: "  /data  " }, "/home/u")).toBe(join("/data", "simple-memory"));
	});
});

/**
 * 共享数据根。
 *
 * 这个函数是「跨 harness 共享同一份记忆」的地基：pi 与任何其他宿主都必须独立算出**同一个**
 * 目录，所以规则里不能有任何宿主名。
 */
describe("defaultMemoryRoot", () => {
	it("uses XDG_DATA_HOME when it is an absolute path", () => {
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "/data" }, "/home/u")).toBe(join("/data", "simple-memory"));
	});

	it("falls back to ~/.local/share when XDG_DATA_HOME is unset", () => {
		expect(defaultMemoryRoot({}, "/home/u")).toBe(join("/home/u", ".local", "share", "simple-memory"));
	});

	// 相对根会让「哪个项目用哪个目录」取决于 cwd，共享就失效了。
	it("ignores a relative XDG_DATA_HOME", () => {
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "data" }, "/home/u")).toBe(
			join("/home/u", ".local", "share", "simple-memory"),
		);
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "../data" }, "/home/u")).toBe(
			join("/home/u", ".local", "share", "simple-memory"),
		);
	});

	it("ignores an empty or whitespace-only XDG_DATA_HOME", () => {
		for (const value of ["", "   ", "\t"]) {
			expect(defaultMemoryRoot({ XDG_DATA_HOME: value }, "/home/u")).toBe(
				join("/home/u", ".local", "share", "simple-memory"),
			);
		}
	});

	it("trims surrounding whitespace of a valid XDG_DATA_HOME", () => {
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "  /data  " }, "/home/u")).toBe(join("/data", "simple-memory"));
	});

	it("is platform-independent: a Windows home gets the same rule", () => {
		// 规则里没有平台分支：home 是什么形状，就在它下面拼 `.local/share/simple-memory`。
		// 注意 `isAbsolute` 用的是运行平台的语义，所以「Windows 风格的 XDG_DATA_HOME」在 POSIX 上
		// 不算绝对路径、会回落 —— 这是刻意的，不在此钉。
		expect(defaultMemoryRoot({}, "C:\\Users\\u")).toBe(join("C:\\Users\\u", ".local", "share", "simple-memory"));
	});

	it("defaults to the real environment and home directory", () => {
		const xdg = process.env.XDG_DATA_HOME?.trim();
		const expected =
			xdg && isAbsolute(xdg) ? join(xdg, "simple-memory") : join(homedir(), ".local", "share", "simple-memory");
		expect(defaultMemoryRoot()).toBe(expected);
	});
});
