/**
 * Second-sighting gate for auto-learned skills.
 *
 * A `manage_skill` / `learn` create does not write `SKILL.md` the first time a
 * procedure is seen. It stores a candidate: a signature (the trigger and the
 * verb skeleton, which matching uses) plus the instance (the concrete values,
 * which matching ignores). A later sighting from a different session promotes
 * the candidate only when the code — not the model — finds the same trigger
 * class and the same step skeleton.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEnoent } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";

import { getManagedSkillsDir, sanitizeSkillName } from "./managed-skills";

/** A pending procedure that has been seen once and is not yet a skill. */
export interface SkillCandidate {
	name: string;
	description: string;
	body: string;
	/** Trigger, kept as the model wrote it; matching uses {@link normalizeSignatureText}. */
	trigger: string;
	/** Step skeleton, one verb phrase per entry. */
	steps: string[];
	sessionId: string;
	seenAt: string;
}

export interface SkillSighting {
	trigger: string;
	steps: readonly string[];
	sessionId: string;
}

export type PromotionDecision =
	| { kind: "promoted"; candidate: SkillCandidate }
	| { kind: "recorded"; candidate: SkillCandidate }
	| { kind: "same-session"; candidate: SkillCandidate };

const CANDIDATES_FILE = "candidates.yml";
/** Cap a stored signature so one capture cannot pin an unbounded file. */
const MAX_SIGNATURE_CHARS = 500;

/** Directory that holds promotion candidates, a sibling of each managed skill. */
export function getSkillCandidatesPath(agentDir: string = getAgentDir()): string {
	return path.join(getManagedSkillsDir(agentDir), CANDIDATES_FILE);
}

/**
 * Reduce a trigger or a step to what matching compares: lowercase words, with
 * paths, uuids, urls, numbers, and dates removed. Two sightings of one
 * procedure keep the same words here; a one-off's concrete values do not.
 */
export function normalizeSignatureText(raw: string): string {
	return raw
		.toLowerCase()
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, " ")
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/(?:[a-z]:)?(?:[\\/][\w.-]+)+/g, " ")
		.replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
		.replace(/\d+/g, " ")
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function clampSignature(raw: string): string {
	const text = raw.trim();
	return text.length > MAX_SIGNATURE_CHARS ? text.slice(0, MAX_SIGNATURE_CHARS) : text;
}

function cleanSteps(steps: readonly string[]): string[] {
	const seen = new Set<string>();
	const cleaned: string[] = [];
	for (const step of steps) {
		const text = clampSignature(step);
		const key = normalizeSignatureText(text);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		cleaned.push(text);
	}
	return cleaned;
}

/**
 * Whether two sightings are the same procedure. The trigger must share a
 * content word, and at least half of the shorter step list (minimum two) must
 * match after normalization. A shared tool name with a different verb does not
 * qualify: only the step phrase does.
 */
export function signaturesMatch(
	left: { trigger: string; steps: readonly string[] },
	right: { trigger: string; steps: readonly string[] },
): boolean {
	const leftTrigger = new Set(normalizeSignatureText(left.trigger).split(" ").filter(word => word.length > 2));
	const rightTrigger = normalizeSignatureText(right.trigger)
		.split(" ")
		.filter(word => word.length > 2);
	if (!rightTrigger.some(word => leftTrigger.has(word))) return false;

	const leftSteps = new Set(left.steps.map(normalizeSignatureText).filter(Boolean));
	const rightSteps = right.steps.map(normalizeSignatureText).filter(Boolean);
	if (leftSteps.size < 2 || rightSteps.length < 2) return false;
	let shared = 0;
	for (const step of rightSteps) if (leftSteps.has(step)) shared++;
	const shorter = Math.min(leftSteps.size, new Set(rightSteps).size);
	return shared >= 2 && shared * 2 >= shorter;
}

interface CandidateFile {
	candidates: SkillCandidate[];
}

function isCandidate(value: unknown): value is SkillCandidate {
	if (!value || typeof value !== "object") return false;
	const item = value as Partial<SkillCandidate>;
	return (
		typeof item.name === "string" &&
		typeof item.description === "string" &&
		typeof item.body === "string" &&
		typeof item.trigger === "string" &&
		Array.isArray(item.steps) &&
		item.steps.every(step => typeof step === "string") &&
		typeof item.sessionId === "string" &&
		typeof item.seenAt === "string"
	);
}

async function readCandidates(file: string): Promise<SkillCandidate[]> {
	let text: string;
	try {
		text = await fs.readFile(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const parsed: unknown = YAML.parse(text);
	if (!parsed || typeof parsed !== "object" || !("candidates" in parsed) || !Array.isArray(parsed.candidates)) {
		return [];
	}
	return parsed.candidates.filter(isCandidate);
}

async function writeCandidates(file: string, candidates: readonly SkillCandidate[]): Promise<void> {
	const payload: CandidateFile = { candidates: [...candidates] };
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, YAML.stringify(payload));
}

const candidateChains = new Map<string, Promise<unknown>>();

function serializeCandidates<T>(file: string, op: () => Promise<T>): Promise<T> {
	const prev = candidateChains.get(file) ?? Promise.resolve();
	const run = prev.then(op, op);
	const guarded = run.catch(() => { });
	candidateChains.set(file, guarded);
	void guarded.finally(() => {
		if (candidateChains.get(file) === guarded) candidateChains.delete(file);
	});
	return run;
}

/**
 * Record `sighting` or promote the candidate it matches.
 *
 * A sighting from the session that stored the candidate never promotes: a retry
 * or the capture turn re-reading its own note is not a second task. A sighting
 * whose signature does not match is stored as its own candidate.
 */
export async function recordSkillSighting(
	name: string,
	description: string,
	body: string,
	sighting: SkillSighting,
	agentDir?: string,
): Promise<PromotionDecision> {
	const safeName = sanitizeSkillName(name);
	const file = getSkillCandidatesPath(agentDir);
	const sessionId = sighting.sessionId.trim();
	if (!sessionId) throw new Error("A skill sighting needs the session it came from.");
	const trigger = clampSignature(sighting.trigger);
	const steps = cleanSteps(sighting.steps);
	if (!normalizeSignatureText(trigger) || steps.length < 2) {
		throw new Error(
			`Managed skill "${safeName}" needs a trigger and at least two steps before it can be saved as a candidate.`,
		);
	}
	return serializeCandidates(file, async () => {
		const candidates = await readCandidates(file);
		const incoming = { trigger, steps };
		const index = candidates.findIndex(
			candidate => candidate.name === safeName && signaturesMatch(candidate, incoming),
		);
		if (index === -1) {
			const candidate: SkillCandidate = {
				name: safeName,
				description,
				body,
				trigger,
				steps,
				sessionId,
				seenAt: new Date().toISOString(),
			};
			candidates.push(candidate);
			await writeCandidates(file, candidates);
			return { kind: "recorded", candidate };
		}
		const candidate = candidates[index];
		if (!candidate) return { kind: "recorded", candidate: candidates[0]! };
		if (candidate.sessionId === sessionId) return { kind: "same-session", candidate };
		candidates.splice(index, 1);
		await writeCandidates(file, candidates);
		return { kind: "promoted", candidate };
	});
}
