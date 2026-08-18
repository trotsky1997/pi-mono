import { defineConfig } from "vite-plus";

export default defineConfig({
	fmt: {
		ignorePatterns: [
			"packages/coding-agent/npm-shrinkwrap.json",
			"packages/coding-agent/src/core/export-html/template.css",
		],
		printWidth: 120,
		tabWidth: 3,
		useTabs: true,
	},
	lint: {
		ignorePatterns: [
			".pi/**",
			"scripts/**",
			"packages/*/*.d.ts",
			"packages/*/scripts/**",
			"packages/*/vitest*.config.ts",
			"packages/coding-agent/examples/extensions/gondolin/**",
			"packages/session-backends/*/vitest*.config.ts",
		],
		categories: {
			correctness: "off",
			pedantic: "off",
			perf: "off",
			restriction: "off",
			style: "off",
			suspicious: "off",
		},
		jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
		rules: { "vite-plus/prefer-vite-plus-imports": "error" },
		options: { typeAware: true, typeCheck: true },
	},
});
