import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import {
	deleteManagedSkill,
	getManagedSkillsDir,
	sanitizeSkillName,
	writeManagedSkill,
} from "../autolearn/managed-skills";
import { recordSkillSighting } from "../autolearn/skill-promotion";
import { isNameClaimedByAuthoredSkill } from "../extensibility/skills";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import manageSkillDescription from "../prompts/tools/manage-skill.md" with { type: "text" };
import type { ToolSession } from ".";

const manageSkillSchema = type({
	action: "'create' | 'update' | 'delete'",
	name: type("string").describe("kebab-case skill name"),
	"description?": type("string").describe(
		"one-line description of when to use the skill (required for create/update)",
	),
	"body?": type("string").describe("the SKILL.md body in markdown, no frontmatter (required for create/update)"),
	"trigger?": type("string").describe(
		"the situation that should trigger this procedure, with no paths, ids, or numbers (required for create)",
	),
	"steps?": type("string[]").describe(
		"the step skeleton, one verb phrase per entry, with concrete values removed (required for create, at least two)",
	),
}).narrow((p, ctx) => {
	if (p.action === "delete") return true;
	if (p.description === undefined || p.body === undefined) {
		// A narrow, not a discriminated union: strict mode and Anthropic tool schemas need a single root object.
		return ctx.mustBe('used with both "description" and "body" for "create" and "update"');
	}
	if (p.action === "create" && (p.trigger === undefined || p.steps === undefined)) {
		return ctx.mustBe('used with both "trigger" and "steps" for "create"');
	}
	return true;
});

export type ManageSkillParams = typeof manageSkillSchema.infer;

/**
 * Direct create/update/delete of isolated managed skills, gated behind `autolearn.enabled`.
 *
 * `create` does not write a skill on the first sighting. It records a candidate
 * whose signature a later session must match before the skill is promoted.
 */
export class ManageSkillTool implements AgentTool<typeof manageSkillSchema> {
	readonly name = "manage_skill";
	readonly approval = "write" as const;
	readonly label = "Manage Skill";
	readonly description = manageSkillDescription;
	readonly parameters = manageSkillSchema;
	readonly strict = true;
	readonly loadMode = "essential" as const;
	readonly summary = "Create, update, or delete an isolated managed skill";

	constructor(private readonly session: ToolSession) { }

	static createIf(session: ToolSession): ManageSkillTool | null {
		if (!cfgAutolearnEnabled.get(session.settings)) return null;
		return new ManageSkillTool(session);
	}

	async execute(_id: string, params: ManageSkillParams): Promise<AgentToolResult> {
		if (params.action === "delete") {
			await deleteManagedSkill(params.name);
			await this.session.refreshSkills?.();
			return {
				content: [{ type: "text", text: `Deleted managed skill "${params.name}".` }],
				details: { action: "delete", name: params.name },
			};
		}

		// Unreachable past the schema narrow; proves the strings to `writeManagedSkill`.
		if (!params.description || !params.body) {
			throw new Error(`"${params.action}" requires both "description" and "body".`);
		}
		const origin = {
			generator: "manage_skill" as const,
			sessionId: this.session.getSessionId?.(),
			project: this.session.cwd,
		};
		if (params.action === "update") {
			const { path: skillPath } = await writeManagedSkill({
				action: "update",
				name: params.name,
				description: params.description,
				body: params.body,
				origin,
			});
			await this.session.refreshSkills?.();
			const relativePath = path.relative(getManagedSkillsDir(), skillPath);
			return {
				content: [{ type: "text", text: `Updated managed skill "${params.name}" (managed-skills/${relativePath}).` }],
				details: { action: "update", name: params.name },
			};
		}

		// A managed skill resolves below an authored one of the same (sanitized) name, so it would never surface.
		if (isNameClaimedByAuthoredSkill(sanitizeSkillName(params.name))) {
			return {
				content: [
					{
						type: "text",
						text: `Cannot create managed skill "${params.name}": an authored skill of that name already exists, and managed skills cannot override authored ones. Choose a different name.`,
					},
				],
				isError: true,
				details: { action: "create", name: params.name, shadowed: true },
			};
		}
		// Defensive: the schema narrow already requires both on create.
		if (!params.trigger || !params.steps) {
			throw new Error(`"create" requires both "trigger" and "steps".`);
		}
		const decision = await recordSkillSighting(params.name, params.description, params.body, {
			trigger: params.trigger,
			steps: params.steps,
			sessionId: this.session.getSessionId?.() ?? "unknown-session",
		});
		if (decision.kind !== "promoted") {
			const reason =
				decision.kind === "same-session"
					? "The same session already recorded it, so a retry does not count as a second sighting."
					: "A later session that hits the same trigger and step skeleton will promote it.";
			return {
				content: [
					{
						type: "text",
						text: `Recorded candidate "${decision.candidate.name}". No skill was written. ${reason}`,
					},
				],
				details: { action: "create", name: decision.candidate.name, promoted: false },
			};
		}
		const promoted = decision.candidate;
		const { path: skillPath } = await writeManagedSkill({
			action: "create",
			name: promoted.name,
			description: promoted.description,
			body: promoted.body,
			origin,
		});
		await this.session.refreshSkills?.();
		const relativePath = path.relative(getManagedSkillsDir(), skillPath);
		return {
			content: [
				{
					type: "text",
					text: `Promoted candidate "${promoted.name}" to a managed skill (managed-skills/${relativePath}).`,
				},
			],
			details: { action: "create", name: promoted.name, promoted: true },
		};
	}
}
