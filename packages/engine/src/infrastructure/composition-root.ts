import { ExerciseService } from "../exercises/exercises.js";
import { ImportService } from "../importer/importer.js";
import { buildLlmRuntimeProvider, getLlmRuntimeSettings, restoreLlmRuntimeSettings } from "../adapter/outbound/llm/runtime.js";
import { LearnerStore } from "../adapter/outbound/persistence/learner-store.js";
import type { LlmProvider } from "../application/port/llm-provider.js";
import { tboot } from "../boot.js";

/**
  引擎的运行中单例：`importer`、`exercises`、LLM 角色取用口，路由与用例模块都从这里拿。
  进程入口与监听在 `server.ts`，开机读数与信号收尾在 `infrastructure/bootstrap.ts`。
  */

export const importer = new ImportService();
// 启动只读地址簿里的路径，不读产物；挂载推迟到按仓访问时。
tboot(`ImportService（地址簿 ${importer.catalog().length} 条，挂载 0 条）`);

export const exercises = new ExerciseService();
tboot("ExerciseService");

/** 全局学习库：主题、跨仓贡献与仓库元信息；与仓内 `.tutor` 产物分家。 */
export const learnerStore = new LearnerStore();
tboot("LearnerStore");

/** LLM 运行时设置：GUI 可改并落盘，空项回落 `.env`。 */
restoreLlmRuntimeSettings();
const restored = getLlmRuntimeSettings();
if (restored.provider || restored.model || restored.baseUrl || restored.apiKey) console.log(`[startup] 已恢复 GUI 的 LLM 设置（${restored.provider || "服务商回落 .env"} · ${restored.model || "模型回落 .env"}）`);

/** 按角色取 LLM：每次现取，改设置后下一次取用生效。 */
export function teachingLlm(): LlmProvider | undefined {
  return buildLlmRuntimeProvider("teaching");
}

export function lightLlm(): LlmProvider | undefined {
  return buildLlmRuntimeProvider("light");
}

/**
  应用层只认组合根：画像、LLM 配置与 MCP 配置的实现在适配器里，
  经由这里转出，避免用例直接依赖具体适配器（architecture.test 的分层守卫）。
*/
export * as profileStore from "../adapter/outbound/profile.js";
export * as profileMemory from "../adapter/outbound/auto-memory.js";
export * as llmProfileStore from "../adapter/outbound/llm/profiles.js";
export * as llmProvider from "../adapter/outbound/llm/provider.js";
export * as llmRuntime from "../adapter/outbound/llm/runtime.js";
export * as llmThinking from "../adapter/outbound/llm/thinking.js";
export { contextWindowTokens } from "../adapter/outbound/llm/context-window.js";
export * as llmCallLog from "../adapter/outbound/llm/call-log.js";
export * as mcpConfig from "../adapter/outbound/integrations/clients.js";
export * as chatArchive from "../adapter/outbound/persistence/chat-store.js";
export * as skillsFs from "../adapter/outbound/integrations/skills.js";

/** 仓库未挂载时给界面的一句话，各路由共用。 */
export const REPOSITORY_NOT_MOUNTED = "这个仓库现在打不开；请重新导入。";

/** 取已挂载的仓库实例，不触发挂载；未挂载时返回 undefined，由调用方回 404。 */
export function repositoryOr404(repositoryId: string) {
  return importer.getRepository(repositoryId);
}
