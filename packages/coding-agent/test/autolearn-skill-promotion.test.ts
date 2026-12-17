import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import {
	getSkillCandidatesPath,
	normalizeSignatureText,
	recordSkillSighting,
	signaturesMatch,
} from "@oh-my-pi/pi-coding-agent/autolearn/skill-promotion";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

const SIGHTING = {
	trigger: "C: is full because ext4.vhdx at C:\\wsl\\be9a9de9-0c07-452a-99fb-95ed22eb6da4 grew",
	steps: ["shut WSL down", "compact the vhdx", "report the free space"],
};

describe("skill promotion", () => {
	let tempHome: string;
	let originalAgentDir: string;

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skill-promotion-"));
		spyOn(os, "homedir").mockReturnValue(tempHome);
		setAgentDir(path.join(tempHome, ".omp", "agent"));
	});

	afterEach(async () => {
		spyOn(os, "homedir").mockRestore();
		setAgentDir(originalAgentDir);
		await removeWithRetries(tempHome);
	});

	it("drops paths, uuids, and numbers before comparing", () => {
		expect(normalizeSignatureText(SIGHTING.trigger)).toBe("c is full because ext vhdx at grew");
		expect(normalizeSignatureText("compact the 2026-12-17 vhdx")).toBe(normalizeSignatureText("compact the vhdx"));
	});

	it("matches the same skeleton with different concrete values and rejects a different procedure", () => {
		const later = {
			trigger: "the disk filled up from the vhdx again",
			steps: ["shut WSL down", "compact the vhdx", "report the free space"],
		};
		expect(signaturesMatch(SIGHTING, later)).toBe(true);
		expect(
			signaturesMatch(SIGHTING, {
				trigger: "the disk filled up from the vhdx again",
				steps: ["export the document", "render the pdf"],
			}),
		).toBe(false);
	});

	it("records the first sighting, ignores a same-session retry, and promotes a later session", async () => {
		const file = path.join(getManagedSkillsDir(), "wsl-reclaim", "SKILL.md");
		const first = await recordSkillSighting("wsl-reclaim", "Reclaim a full vhdx.", "# First\n\nUUID stays here.", {
			...SIGHTING,
			sessionId: "session-1",
		});
		expect(first.kind).toBe("recorded");
		expect(await Bun.file(getSkillCandidatesPath()).exists()).toBe(true);

		const retry = await recordSkillSighting("wsl-reclaim", "Reclaim a full vhdx.", "# Retry", {
			...SIGHTING,
			sessionId: "session-1",
		});
		expect(retry.kind).toBe("same-session");

		const second = await recordSkillSighting("wsl-reclaim", "Reclaim a full vhdx.", "# Second", {
			trigger: "the disk filled up from the vhdx again",
			steps: ["shut WSL down", "compact the vhdx", "report the free space"],
			sessionId: "session-2",
		});
		expect(second.kind).toBe("promoted");
		if (second.kind === "promoted") expect(second.candidate.body).toBe("# First\n\nUUID stays here.");
		expect(await Bun.file(file).exists()).toBe(false);

		const unrelated = await recordSkillSighting("thesis-format", "Format a thesis.", "# Thesis", {
			trigger: "a thesis document needs the school template",
			steps: ["apply the template", "export the pdf"],
			sessionId: "session-2",
		});
		expect(unrelated.kind).toBe("recorded");
	});

	it("refuses a sighting that has no comparable signature", async () => {
		await expect(
			recordSkillSighting("bare", "Bare.", "# Bare", { trigger: "123", steps: ["do it"], sessionId: "session-1" }),
		).rejects.toThrow(/at least two steps/);
	});
});
