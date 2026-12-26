import type { AdvancedSkillRegistry } from "./advanced-skill-runtime.js";
import { ADVANCED_SKILLS } from "./advanced-skill-catalog.js";
import type { SofiaTool } from "../tools/types.js";

/** Expose only verified, read-only research and analysis skills to the existing Brain tool gateway. */
export function createBrainSkillTools(registry: AdvancedSkillRegistry): SofiaTool[] {
  return ADVANCED_SKILLS
    .filter((skill) =>
      skill.status === "verified" &&
      skill.risk === "read-only" &&
      (skill.category === "Research & Knowledge" ||
        skill.category === "Advanced Analysis & Decision Intelligence"),
    )
    .map((skill) => ({
      name: "sofia.skill." + skill.id,
      description: skill.description + " This is a read-only skill. Pass its structured arguments in the input object.",
      effects: [],
      inputSchema: {
        type: "object",
        properties: {
          input: { type: "object", additionalProperties: true },
        },
        required: ["input"],
        additionalProperties: false,
      },
      async execute(args, context) {
        const input = args.input;
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw new TypeError("Skill input must be an object.");
        }
        return registry.execute(
          skill.id,
          input,
          {
            principalId: context.principalId?.trim() || "sofia-brain",
            signal: context.signal ?? new AbortController().signal,
          },
        );
      },
    }));
}
