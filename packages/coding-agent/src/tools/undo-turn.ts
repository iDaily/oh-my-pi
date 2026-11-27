import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import undoTurnDescription from "../prompts/tools/undo-turn.md" with { type: "text" };
import { recallResultText } from "../session/recall";
import type { ToolSession } from ".";
import type { OutputMeta } from "./output-meta-format";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

const undoTurnSchema = type({
	entryId: type("string").describe("Session entry id of the user message to recall"),
});

type UndoTurnParams = typeof undoTurnSchema.infer;

export interface UndoTurnDetails {
	cancelled: boolean;
	turns: number;
	restored: string[];
	failed: string[];
	warnings: string[];
	meta?: OutputMeta;
}

export class UndoTurnTool implements AgentTool<typeof undoTurnSchema, UndoTurnDetails> {
	readonly name = "undo_turn";
	readonly approval = "read" as const;
	readonly label = "Undo turn";
	readonly summary = "Recall a user turn in place after confirmation";
	readonly description = prompt.render(undoTurnDescription);
	readonly parameters = undoTurnSchema;
	readonly strict = true;
	readonly loadMode = "discoverable" as const;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: UndoTurnParams,
		_signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<UndoTurnDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<UndoTurnDetails>> {
		if (!this.session.recallTurn) throw new ToolError("Recall is not available in this session.");
		if (!context?.hasUI || !context.ui) {
			return toolResult<UndoTurnDetails>({ cancelled: true, turns: 0, restored: [], failed: [], warnings: [] })
				.text("Recall needs the user to confirm. No changes were made.")
				.done();
		}
		const result = await this.session.recallTurn(params.entryId, { context });
		const details: UndoTurnDetails = {
			cancelled: result.cancelled,
			turns: result.plan.turns,
			restored: result.restored.map(file => file.path),
			failed: result.failed.map(file => file.path),
			warnings: result.plan.warnings.map(warning => warning.tool),
		};
		const text = result.cancelled
			? "Recall cancelled. No changes were made."
			: recallResultText({ ...details, editorText: result.editorText, warnings: result.plan.warnings, restored: result.restored, failed: result.failed, turns: result.plan.turns });
		return toolResult(details).text(text).done();
	}
}
