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
 * 共享数据根：按平台给默认值。
 *
 * 这个函数是「跨 harness 共享同一份记忆」的地基：pi 与任何其他宿主都必须独立算出**同一个**
 * 目录，所以规则里绝不出现宿主名。平台做成参数是为了可注入 —— 用例因此不必依赖 runner 的真实平台。
 */
describe("defaultMemoryRoot", () => {
	it("uses XDG_DATA_HOME when it is an absolute path", () => {
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "/data" }, "/home/u", "linux")).toBe(
			join("/data", "simple-memory"),
		);
	});

	it("falls back to ~/.local/share when XDG_DATA_HOME is unset", () => {
		expect(defaultMemoryRoot({}, "/home/u", "linux")).toBe(join("/home/u", ".local", "share", "simple-memory"));
	});

	// 相对根会让「哪个项目用哪个目录」取决于 cwd，共享就失效了。
	it("ignores a relative XDG_DATA_HOME", () => {
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "data" }, "/home/u", "linux")).toBe(
			join("/home/u", ".local", "share", "simple-memory"),
		);
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "../data" }, "/home/u", "linux")).toBe(
			join("/home/u", ".local", "share", "simple-memory"),
		);
	});

	it("ignores an empty or whitespace-only XDG_DATA_HOME", () => {
		for (const value of ["", "   ", "\t"]) {
			expect(defaultMemoryRoot({ XDG_DATA_HOME: value }, "/home/u", "linux")).toBe(
				join("/home/u", ".local", "share", "simple-memory"),
			);
		}
	});

	it("trims surrounding whitespace of a valid XDG_DATA_HOME", () => {
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "  /data  " }, "/home/u", "linux")).toBe(
			join("/data", "simple-memory"),
		);
	});

	// XDG_DATA_HOME 是显式覆盖，全平台优先 —— Windows 上忽略它等于把设过它的人的记忆搬走。
	it("lets XDG_DATA_HOME win on win32 too", () => {
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "/data", LOCALAPPDATA: "/local" }, "/home/u", "win32")).toBe(
			join("/data", "simple-memory"),
		);
		// win32 上同样先 trim 再判绝对：带空白的值不能把 `%LOCALAPPDATA%` 的默认值顶回来。
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "  /data  ", LOCALAPPDATA: "/local" }, "/home/u", "win32")).toBe(
			join("/data", "simple-memory"),
		);
	});

	// 相对 XDG_DATA_HOME 在 win32 上同样不算覆盖：回落到 LOCALAPPDATA。
	it("falls back to LOCALAPPDATA when XDG_DATA_HOME is relative on win32", () => {
		expect(defaultMemoryRoot({ XDG_DATA_HOME: "data", LOCALAPPDATA: "/local" }, "/home/u", "win32")).toBe(
			join("/local", "simple-memory"),
		);
	});

	it("uses LOCALAPPDATA on win32", () => {
		expect(defaultMemoryRoot({ LOCALAPPDATA: "/local" }, "/home/u", "win32")).toBe(
			join("/local", "simple-memory"),
		);
	});

	it("falls back to <home>/AppData/Local when LOCALAPPDATA is missing, empty, relative or whitespace", () => {
		for (const env of [{}, { LOCALAPPDATA: "" }, { LOCALAPPDATA: "   " }, { LOCALAPPDATA: "AppData/Local" }]) {
			expect(defaultMemoryRoot(env, "/home/u", "win32")).toBe(
				join("/home/u", "AppData", "Local", "simple-memory"),
			);
		}
	});

	// Windows 形状的 home：平台参数决定公式，`home` 只是拼接的基址（`join()` 用 runner 自身的语义）。
	it("puts a Windows-shaped home under AppData/Local on win32", () => {
		expect(defaultMemoryRoot({}, "C:\\Users\\u", "win32")).toBe(
			join("C:\\Users\\u", "AppData", "Local", "simple-memory"),
		);
	});

	it("trims a valid LOCALAPPDATA and ignores it on non-Windows platforms", () => {
		expect(defaultMemoryRoot({ LOCALAPPDATA: "  /local  " }, "/home/u", "win32")).toBe(
			join("/local", "simple-memory"),
		);
		expect(defaultMemoryRoot({ LOCALAPPDATA: "/local" }, "/home/u", "linux")).toBe(
			join("/home/u", ".local", "share", "simple-memory"),
		);
		expect(defaultMemoryRoot({ LOCALAPPDATA: "/local" }, "/home/u", "darwin")).toBe(
			join("/home/u", ".local", "share", "simple-memory"),
		);
	});

	it("defaults to the real environment, home and platform", () => {
		const xdg = process.env.XDG_DATA_HOME?.trim();
		const local = process.env.LOCALAPPDATA?.trim();
		const expected =
			xdg && isAbsolute(xdg)
				? join(xdg, "simple-memory")
				: process.platform === "win32"
					? join(local && isAbsolute(local) ? local : join(homedir(), "AppData", "Local"), "simple-memory")
					: join(homedir(), ".local", "share", "simple-memory");
		expect(defaultMemoryRoot()).toBe(expected);
	});
});
