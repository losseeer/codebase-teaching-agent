import { readFileSync } from "node:fs";
import { join } from "node:path";

import { externalToolSurface, mcpConfigFile, readMcpConfigs } from "../../adapter/outbound/integrations/clients.js";
import { bundledSkillSource, listSkills, restoreBundledSkills, skillDirectories } from "../../adapter/outbound/integrations/skills.js";
import { checkSkillSet } from "../../exercises/skill-check.js";

/** 只读能力面的静态读数：技能清单与 MCP 配置；不连 server、不发模型。 */
export function staticIntegrationsUseCase() {
  const skills = listSkills();
  const mcp = readMcpConfigs();
  return {
    skills: skills.skills,
    skillSkipped: skills.skipped,
    skillDirectories: skillDirectories(),
    mcpConfigured: mcp.servers.length > 0,
    // 从配置读白名单：不连 server 就能说清「接了哪台、开了哪些工具」
    mcpServers: mcp.servers.map((server) => ({ name: server.name, allowedTools: server.allowedTools ?? [] }))
  };
}

/** 外部能力面的读数口（零 token）：技能清单、MCP 配置、本轮工具清单与连接失败原因；读时会把没连上的 server 拉起一次。 */
export async function externalSurfaceUseCase() {
  const skills = listSkills();
  const surface = await externalToolSurface();
  return {
    skillDirectories: skillDirectories(),
    skills: skills.skills,
    skillSkipped: skills.skipped,
    mcpConfigFile: mcpConfigFile(),
    mcpConfigSkipped: readMcpConfigs().skipped,
    tools: (surface?.tools ?? []).map((tool) => tool.name),
    errors: surface?.errors ?? []
  };
}

/** 恢复出厂技能：先校验出厂包，再把用户目录里的副本逐文件覆盖回出厂版本（含用户配置）。用户自建的技能不动。 */
export function restoreSkillsUseCase(): { restored: string[]; files: number } | { error: string } {
  const source = bundledSkillSource();
  if (source) {
    const bodyOf = (name: string, file = "SKILL.md"): string | undefined => {
      try {
        return readFileSync(join(source, name, file), "utf8");
      } catch {
        return undefined;
      }
    };
    const loaded = listSkills([source]);
    const report = checkSkillSet(bodyOf, loaded.skills.map((skill) => skill.name), loaded.skipped);
    if (report.errorCount) {
      const details = [
        ...report.results.flatMap((item) => item.result.errors.map((error) => `${item.name}：${error}`)),
        ...report.skipped.map((entry) => `${entry.dir}：${entry.reason}`)
      ];
      return { error: `出厂技能结构校验失败：${details.join("；")}` };
    }
  }
  return restoreBundledSkills({ includeUserOwned: true });
}
