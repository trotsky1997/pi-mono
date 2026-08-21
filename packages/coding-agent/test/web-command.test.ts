// oxlint-disable-next-line vite-plus/prefer-vite-plus-imports -- vite-plus/test resolves outside Vite+'s active runner under pnpm.
import { describe, expect, it, vi } from "vitest";
import { runWebCommand } from "../src/cli/web.ts";

describe("web command", () => {
	it("prints subcommand help without starting the server", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			await expect(runWebCommand(["--help"])).resolves.toBe(0);
			expect(log.mock.calls.map(([message]) => String(message)).join("\n")).toContain("pi web [--port <port>]");
		} finally {
			log.mockRestore();
		}
	});
});
