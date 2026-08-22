import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { SessionTarget } from "../src/core/session-target.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { assistantMsg, writeLegacySession } from "./utilities.ts";

describe("SessionInfo.modified", () => {
	beforeAll(() => initTheme());

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("uses last user/assistant message timestamp instead of file mtime", async () => {
		const filePath = join(tmpdir(), `pi-session-${Date.now()}-modified.jsonl`);
		const msgTime = Date.now() - 10_000;
		writeLegacySession(SessionTarget.open(filePath, dirname(filePath), "/tmp"), [
			{ ...assistantMsg("later"), timestamp: msgTime },
		]);

		const before = await stat(filePath);

		const sessions = await SessionTarget.list("/tmp", dirname(filePath));
		const s = sessions.find((x) => x.path === filePath);
		expect(s).toBeDefined();
		expect(s!.modified.getTime()).toBe(msgTime);
		expect(s!.modified.getTime()).not.toBe(before.mtime.getTime());
	});
});
