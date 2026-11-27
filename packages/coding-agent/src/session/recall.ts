import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { changedRegionsWithin, toLines } from "../commit/selective/attribution";
import { ChangeJournal, type ChangeRecord, type JournalRecord } from "../commit/selective/journal";
import { isEnoent, prompt } from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../utils/atomic-file";
import undoTurnResultTemplate from "../prompts/tools/undo-turn-result.md" with { type: "text" };
import type { SessionEntry } from "./session-entries";
import { isUserRequestEntry, isUserTurnEntry, userTurnLabel } from "./transcript/transcript-entry";

const READ_ONLY_TOOLS: Record<string, true> = {
	ask: true,
	ast_grep: true,
	checkpoint: true,
	context_notes: true,
	find: true,
	glob: true,
	grep: true,
	learn: true,
	lsp: true,
	manage_skill: true,
	memory_edit: true,
	new_context: true,
	read: true,
	recall: true,
	reflect: true,
	retain: true,
	rewind: true,
	security_scan: true,
	think: true,
	todo: true,
	undo_turn: true,
	wait: true,
	web_search: true,
	yield: true,
};

/** Tools whose file writes are restored from the change journal. */
const FILE_RESTORE_TOOLS: Record<string, true> = {
	edit: true,
	write: true,
	ast_edit: true,
	bash: true,
	eval: true,
};

/** Journaled file tools that need no irreversible-action warning once restored. */
const SILENT_FILE_TOOLS: Record<string, true> = { edit: true, write: true, ast_edit: true };

export interface RecallFileAction {
	path: string;
	action: "restore" | "delete";
	added: number;
	removed: number;
}

export interface RecallWarning {
	tool: string;
	summary: string;
}

export interface RecallPlan {
	entryId: string;
	turns: number;
	files: RecallFileAction[];
	warnings: RecallWarning[];
}

export interface RecallFileFailure {
	path: string;
	error: string;
}

export interface PlannedFileRestore extends RecallFileAction {
	content: string | null;
}

export interface PlannedRecall {
	plan: RecallPlan;
	restores: PlannedFileRestore[];
}

function isTranscriptEntry(entry: SessionEntry): entry is Extract<SessionEntry, { type: "message" | "custom_message" }> {
	return entry.type === "message" || entry.type === "custom_message";
}

function toolName(entry: SessionEntry): string | undefined {
	if (entry.type !== "message") return undefined;
	const message = entry.message;
	if (message.role === "toolResult") return message.toolName;
	if (message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
	const call = message.content.find(block => block.type === "toolCall");
	return call?.type === "toolCall" ? call.name : undefined;
}

function warningFor(tool: string): string {
	if (tool === "bash") return "Shell commands can change processes, permissions, downloads, and files outside the text journal.";
	if (tool === "eval") return "Eval cells can change files, processes, browsers, and external state.";
	if (tool === "fetch" || tool === "read") return "Fetched or downloaded content may have changed files outside the text journal.";
	if (tool === "task") return "A subagent may have made changes that this session cannot restore.";
	if (tool === "debug") return "A debugger can change a running process.";
	return `${tool} can make changes outside the restorable text journal.`;
}

function lineStats(before: string | null, after: string | null): { added: number; removed: number } {
	const from = toLines(before);
	const to = toLines(after);
	const regions = changedRegionsWithin(from, to, 1024) ?? [{ i1: 0, i2: from.length, j1: 0, j2: to.length }];
	let added = 0;
	let removed = 0;
	for (const region of regions) {
		removed += region.i2 - region.i1;
		added += region.j2 - region.j1;
	}
	return { added, removed };
}

export async function planRecall(input: {
	branch: readonly SessionEntry[];
	entryId: string;
	journal: ChangeJournal | null;
	now?: number;
}): Promise<PlannedRecall> {
	const start = input.branch.findIndex(entry => entry.id === input.entryId);
	if (start < 0) throw new Error(`Entry ${input.entryId} is not on the active branch`);
	const target = input.branch[start];
	if (!target || !isTranscriptEntry(target) || !isUserRequestEntry(target)) {
		throw new Error("Recall target must be a user message on the active branch");
	}
	const removed = input.branch.slice(start);
	const from = Date.parse(target.timestamp);
	const lastAt = Date.parse(input.branch.at(-1)?.timestamp ?? target.timestamp);
	const until = Math.max(Number.isNaN(lastAt) ? 0 : lastAt, input.now ?? Date.now());
	const records = input.journal ? await input.journal.read() : [];
	const selected = records.filter(
		(record): record is ChangeRecord =>
			record.type === "change" &&
			Object.hasOwn(FILE_RESTORE_TOOLS, record.tool) &&
			record.at >= from &&
			record.at <= until,
	);
	const byPath = new Map<string, ChangeRecord[]>();
	for (const record of selected) {
		const recordsForPath = byPath.get(record.path) ?? [];
		recordsForPath.push(record);
		byPath.set(record.path, recordsForPath);
	}
	const restores: PlannedFileRestore[] = [];
	for (const [file, recordsForPath] of byPath) {
		const writes = input.journal ? await input.journal.snapshots(recordsForPath) : undefined;
		const before = writes?.[0]?.before;
		const after = writes?.at(-1)?.after;
		if (before === undefined || after === undefined) continue;
		const stats = lineStats(before, after);
		restores.push({
			path: file,
			action: before === null ? "delete" : "restore",
			content: before,
			added: stats.added,
			removed: stats.removed,
		});
	}
	const seen = new Set<string>();
	const warnings: RecallWarning[] = [];
	for (const entry of removed) {
		const tool = toolName(entry);
		if (!tool || Object.hasOwn(READ_ONLY_TOOLS, tool) || Object.hasOwn(SILENT_FILE_TOOLS, tool) || seen.has(tool)) {
			continue;
		}
		seen.add(tool);
		warnings.push({ tool, summary: warningFor(tool) });
	}
	return {
		plan: {
			entryId: input.entryId,
			turns: removed.filter(entry => isTranscriptEntry(entry) && isUserTurnEntry(entry)).length,
			files: restores.map(({ path: file, action, added, removed: removedLines }) => ({
				path: file,
				action,
				added,
				removed: removedLines,
			})),
			warnings,
		},
		restores,
	};
}

export function publicRecallPlan(plan: RecallPlan): RecallPlan {
	return {
		...plan,
		files: plan.files.map(file => ({ ...file, path: path.basename(file.path) })),
	};
}

export async function confirmRecall(context: AgentToolContext | undefined, plan: RecallPlan): Promise<boolean> {
	if (!context?.hasUI || !context.ui) return false;
	const summary = [
		`Remove ${plan.turns} user turn${plan.turns === 1 ? "" : "s"} and later replies.`,
		...plan.files.map(
			file => `${file.action === "delete" ? "Delete" : "Restore"} ${file.path} (+${file.added}/-${file.removed})`,
		),
		...plan.warnings.map(warning => `${warning.tool}: ${warning.summary}`),
	].join("\n");
	if (context.ui.confirm) return context.ui.confirm("Recall this turn?", summary);
	const answer = await context.ui.select?.("Recall this turn?", ["Recall", "Cancel"]);
	return answer === "Recall";
}

async function restoreFile(file: PlannedFileRestore): Promise<void> {
	const resolved = path.resolve(file.path);
	if (file.action === "delete") {
		const stat = await fs.lstat(resolved);
		if (!stat.isFile()) throw new Error("Refusing to delete a non-file path");
		await fs.rm(resolved);
		return;
	}
	await fs.mkdir(path.dirname(resolved), { recursive: true });
	await writeFileAtomically(resolved, file.content ?? "");
}

export async function applyRecallFiles(restores: readonly PlannedFileRestore[]): Promise<RecallFileFailure[]> {
	const failed: RecallFileFailure[] = [];
	for (const restore of restores) {
		try {
			await restoreFile(restore);
		} catch (error) {
			if (restore.action === "delete" && isEnoent(error)) continue;
			failed.push({ path: restore.path, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return failed;
}

export function recallResultText(input: {
	turns: number;
	restored: RecallFileAction[];
	failed: RecallFileFailure[];
	warnings: RecallWarning[];
	editorText?: string;
}): string {
	return prompt.render(undoTurnResultTemplate, {
		turns: input.turns,
		restored: input.restored,
		failed: input.failed,
		warnings: input.warnings,
		editorText: input.editorText,
	});
}

export function recallImages(images: readonly ImageContent[] | undefined): ImageContent[] {
	return images ? [...images] : [];
}

export function journalRecords(records: readonly JournalRecord[]): ChangeRecord[] {
	return records.filter((record): record is ChangeRecord => record.type === "change");
}

export function recallTargetLabel(entry: SessionEntry): string | undefined {
	return isTranscriptEntry(entry) ? userTurnLabel(entry) : undefined;
}
