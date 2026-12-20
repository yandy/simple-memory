import type { OrchestratedModelTask } from "../config.js";
import { dream } from "./dream.js";
import { extractMemories } from "./extract.js";
import { autoSurfacing } from "./surfacing.js";
import type { MemoryTask } from "./task.js";

/**
 * 任务注册表：描述符的唯一声明处。
 *
 * 这一层单独成文件是为了让依赖方向单向：`tasks.ts → 描述符 → task.ts`。注册表与 `runTask`
 * 放在同一模块会形成环，描述符的顶层使用可能在初始化前读到未绑定的值；拆开后该环消失。
 *
 * `satisfies Record<OrchestratedModelTask, MemoryTask<any, any>>` 让注册表**可证明完整**：漏一个
 * 描述符、或键名写错，这里直接编译报错，而不是等调用方在运行时撞 `TASKS.dream === undefined`。
 *
 * 注册表只收单 store、单轮的任务（`OrchestratedModelTask`）。deep-dream 是手动任务，跨项目、
 * 两轮、不写当前 store，因此**不在**这里：它的编排自己一份，套进 `runTask` 只会把两轮语义
 * 压成一轮。
 */
export const TASKS = { autoSurfacing, extractMemories, dream } as const satisfies Record<
	OrchestratedModelTask,
	// biome-ignore lint/suspicious/noExplicitAny: registry completeness needs per-descriptor type erasure
	MemoryTask<any, any>
>;
