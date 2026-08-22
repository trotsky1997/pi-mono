import { describe, expect, it } from "vite-plus/test";
import { parseSkillBlock } from "../src/core/skill-block.ts";

describe("parseSkillBlock", () => {
	it("parses a skill block and optional user message", () => {
		expect(
			parseSkillBlock('<skill name="review" location="/skills/review">\ninstructions\n</skill>\n\n  inspect this  '),
		).toEqual({
			name: "review",
			location: "/skills/review",
			content: "instructions",
			userMessage: "inspect this",
		});
		expect(parseSkillBlock("plain text")).toBeNull();
	});
});
