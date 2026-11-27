import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { ChangeJournal, type JournalRecord } from "../src/commit/selective/journal";
import { applyRecallFiles, planRecall } from "../src/session/recall";
import type { SessionEntry } from "../src/session/session-entries";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

async function artifactsDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-recall-"));
	tempDirs.push(dir);
	return dir;
}

function userMessage(id: string, text: string, at: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: at,
		message: { role: "user", content: text, timestamp: Date.parse(at) },
	} as SessionEntry;
}

async function stampChanges(journal: ChangeJournal, at: number): Promise<void> {
	await journal.flush();
	const records = await journal.read();
	const stamped: JournalRecord[] = records.map(record => (record.type === "change" ? { ...record, at } : record));
	await Bun.write(path.join(journal.dir, "changes.jsonl"), `${stamped.map(record => JSON.stringify(record)).join("\n")}\n`);
}

describe("planRecall", () => {
	it("restores bash/eval writes and reports added/removed lines", async () => {
		const dir = await artifactsDir();
		const file = path.join(dir, "tracked.txt");
		const before = "one\ntwo\nthree\n";
		const after = "one\ntwo edited\nthree\nfour\n";
		await Bun.write(file, after);
		const journal = new ChangeJournal(dir);
		journal.recordChange({ agent: "Main", tool: "bash", path: file, before, after });
		await stampChanges(journal, Date.parse("2026-01-01T00:00:01.000Z"));

		const planned = await planRecall({
			branch: [
				userMessage("u1", "edit the file", "2026-01-01T00:00:00.000Z"),
				userMessage("u2", "later", "2026-01-01T00:00:02.000Z"),
			],
			entryId: "u1",
			journal: ChangeJournal.at(dir),
		});

		expect(planned.plan.turns).toBe(2);
		expect(planned.plan.files).toEqual([
			{
				path: file,
				action: "restore",
				added: 2,
				removed: 1,
			},
		]);
		expect(planned.restores[0]?.content).toBe(before);

		const failed = await applyRecallFiles(planned.restores);
		expect(failed).toEqual([]);
		expect(await Bun.file(file).text()).toBe(before);
	});

	it("deletes files that did not exist before the recalled writes", async () => {
		const dir = await artifactsDir();
		const file = path.join(dir, "created.txt");
		await Bun.write(file, "new");
		const journal = new ChangeJournal(dir);
		journal.recordChange({ agent: "Main", tool: "eval", path: file, before: null, after: "new" });
		await stampChanges(journal, Date.parse("2026-01-01T00:00:01.000Z"));

		const planned = await planRecall({
			branch: [userMessage("u1", "create file", "2026-01-01T00:00:00.000Z")],
			entryId: "u1",
			journal: ChangeJournal.at(dir),
		});
		expect(planned.plan.files[0]).toMatchObject({ action: "delete", added: 1, removed: 0 });
		expect(await applyRecallFiles(planned.restores)).toEqual([]);
		expect(await Bun.file(file).exists()).toBe(false);
	});
});
