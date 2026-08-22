import * as os from "node:os";
import { pathToFileURL } from "node:url";
import {
	Box,
	Container,
	getCapabilities,
	getImageDimensions,
	hyperlink,
	imageFallback,
	Spacer,
	Text,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { BashToolDetails } from "../../core/tools/bash.ts";
import { computeEditsDiff, type Edit, type EditDiffError, type EditDiffResult } from "../../core/tools/edit-diff.ts";
import type { EditToolDetails } from "../../core/tools/edit.ts";
import { createAllToolDefinitions } from "../../core/tools/index.ts";
import { DEFAULT_MAX_BYTES, formatSize } from "../../core/tools/truncate.ts";
import type { ToolRenderResultOptions } from "../../core/extensions/types.ts";
import type { UiTheme } from "../../ui-theme.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import { resolvePath } from "../../utils/paths.ts";
import { sanitizeBinaryOutput } from "../../utils/shell.ts";
import { keyHint } from "./components/keybinding-hints.ts";
import { renderDiff } from "./components/diff.ts";
import { truncateToVisualLines } from "./components/visual-truncate.ts";
import { getLanguageFromPath, highlightCode, theme } from "./theme/theme.ts";

type RenderContent = { type: string; text?: string; data?: string; mimeType?: string };

export function getTextOutput(result: { content: RenderContent[] } | undefined, showImages: boolean): string {
	if (!result) return "";

	const textBlocks = result.content.filter((content) => content.type === "text");
	const imageBlocks = result.content.filter((content) => content.type === "image");
	let output = textBlocks
		.map((content) => sanitizeBinaryOutput(stripAnsi(content.text || "")).replace(/\r/g, ""))
		.join("\n");

	const capabilities = getCapabilities();
	if (imageBlocks.length > 0 && (!capabilities.images || !showImages)) {
		const indicators = imageBlocks
			.map((image) => {
				const mimeType = image.mimeType ?? "image/unknown";
				const dimensions =
					image.data && image.mimeType ? (getImageDimensions(image.data, image.mimeType) ?? undefined) : undefined;
				return imageFallback(mimeType, dimensions);
			})
			.join("\n");
		output = output ? `${output}\n${indicators}` : indicators;
	}

	return output;
}

function str(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (value == null) return "";
	return null;
}

function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

function normalizeDisplayText(text: string): string {
	return text.replace(/\r/g, "");
}

function renderToolPath(rawPath: string | null, activeTheme: UiTheme, cwd: string): string {
	if (rawPath === null) return activeTheme.fg("error", "[invalid arg]");
	if (!rawPath) return activeTheme.fg("toolOutput", "...");
	const home = os.homedir();
	const shortPath = rawPath.startsWith(home) ? `~${rawPath.slice(home.length)}` : rawPath;
	const styledPath = activeTheme.fg("accent", shortPath);
	if (!getCapabilities().hyperlinks) return styledPath;
	return hyperlink(styledPath, pathToFileURL(resolvePath(rawPath, cwd)).href);
}

const BASH_PREVIEW_LINES = 5;

type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

type BashResultRenderState = {
	cachedWidth: number | undefined;
	cachedLines: string[] | undefined;
	cachedSkipped: number | undefined;
};

class BashResultRenderComponent extends Container {
	state: BashResultRenderState = {
		cachedWidth: undefined,
		cachedLines: undefined,
		cachedSkipped: undefined,
	};
}

function formatBashCall(args: { command?: string; timeout?: number } | undefined): string {
	const command = str(args?.command);
	const timeoutSuffix = args?.timeout ? theme.fg("muted", ` (timeout ${args.timeout}s)`) : "";
	const commandDisplay =
		command === null ? theme.fg("error", "[invalid arg]") : command ? command : theme.fg("toolOutput", "...");
	return theme.fg("toolTitle", theme.bold(`$ ${commandDisplay}`)) + timeoutSuffix;
}

function rebuildBashResultRenderComponent(
	component: BashResultRenderComponent,
	result: { content: RenderContent[]; details?: BashToolDetails },
	options: ToolRenderResultOptions,
	showImages: boolean,
	startedAt: number | undefined,
	endedAt: number | undefined,
): void {
	const state = component.state;
	component.clear();

	let output = getTextOutput(result, showImages).trim();
	const truncation = result.details?.truncation;
	const fullOutputPath = result.details?.fullOutputPath;
	if (!options.isPartial && truncation?.truncated && fullOutputPath && output.endsWith("]")) {
		const footerStart = output.lastIndexOf("\n\n[");
		if (footerStart !== -1 && output.slice(footerStart).includes(fullOutputPath)) {
			output = output.slice(0, footerStart).trimEnd();
		}
	}

	if (output) {
		const styledOutput = output
			.split("\n")
			.map((line) => theme.fg("toolOutput", line))
			.join("\n");

		if (options.expanded) {
			component.addChild(new Text(`\n${styledOutput}`, 0, 0));
		} else {
			component.addChild({
				render: (width: number) => {
					if (state.cachedLines === undefined || state.cachedWidth !== width) {
						const preview = truncateToVisualLines(styledOutput, BASH_PREVIEW_LINES, width);
						state.cachedLines = preview.visualLines;
						state.cachedSkipped = preview.skippedCount;
						state.cachedWidth = width;
					}
					if (state.cachedSkipped && state.cachedSkipped > 0) {
						const hint =
							theme.fg("muted", `... (${state.cachedSkipped} earlier lines,`) +
							` ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
						return ["", truncateToWidth(hint, width, "..."), ...(state.cachedLines ?? [])];
					}
					return ["", ...(state.cachedLines ?? [])];
				},
				invalidate: () => {
					state.cachedWidth = undefined;
					state.cachedLines = undefined;
					state.cachedSkipped = undefined;
				},
			});
		}
	}

	if (truncation?.truncated || fullOutputPath) {
		const warnings: string[] = [];
		if (fullOutputPath) warnings.push(`Full output: ${fullOutputPath}`);
		if (truncation?.truncated) {
			if (truncation.truncatedBy === "lines") {
				warnings.push(`Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`);
			} else {
				warnings.push(
					`Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`,
				);
			}
		}
		component.addChild(new Text(`\n${theme.fg("warning", `[${warnings.join(". ")}]`)}`, 0, 0));
	}

	if (startedAt !== undefined) {
		const label = options.isPartial ? "Elapsed" : "Took";
		const endTime = endedAt ?? Date.now();
		component.addChild(
			new Text(`\n${theme.fg("muted", `${label} ${((endTime - startedAt) / 1000).toFixed(1)}s`)}`, 0, 0),
		);
	}
}

type EditPreview = EditDiffResult | EditDiffError;
type RenderableEditArgs = {
	path?: string;
	file_path?: string;
	edits?: Edit[];
	oldText?: string;
	newText?: string;
};
type EditToolResultLike = { content: RenderContent[]; details?: EditToolDetails };
type EditCallRenderComponent = Box & {
	preview?: EditPreview;
	previewArgsKey?: string;
	previewPending?: boolean;
	settledError?: boolean;
};
type EditRenderState = { callComponent?: EditCallRenderComponent };

function createEditCallRenderComponent(): EditCallRenderComponent {
	return Object.assign(new Box(1, 1, (text: string) => text), {
		preview: undefined as EditPreview | undefined,
		previewArgsKey: undefined as string | undefined,
		previewPending: false,
		settledError: false,
	});
}

function getEditCallRenderComponent(state: EditRenderState, lastComponent: unknown): EditCallRenderComponent {
	if (lastComponent instanceof Box) {
		const component = lastComponent as EditCallRenderComponent;
		state.callComponent = component;
		return component;
	}
	if (state.callComponent) return state.callComponent;
	const component = createEditCallRenderComponent();
	state.callComponent = component;
	return component;
}

function getRenderablePreviewInput(args: RenderableEditArgs | undefined): { path: string; edits: Edit[] } | null {
	if (!args) return null;
	const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null;
	if (!path) return null;
	if (
		Array.isArray(args.edits) &&
		args.edits.length > 0 &&
		args.edits.every((edit) => typeof edit?.oldText === "string" && typeof edit?.newText === "string")
	) {
		return { path, edits: args.edits };
	}
	if (typeof args.oldText === "string" && typeof args.newText === "string") {
		return { path, edits: [{ oldText: args.oldText, newText: args.newText }] };
	}
	return null;
}

function buildEditCallComponent(
	component: EditCallRenderComponent,
	args: RenderableEditArgs | undefined,
	activeTheme: UiTheme,
	cwd: string,
): EditCallRenderComponent {
	const background = component.preview
		? "error" in component.preview
			? "toolErrorBg"
			: "toolSuccessBg"
		: component.settledError
			? "toolErrorBg"
			: "toolPendingBg";
	component.setBgFn((text: string) => activeTheme.bg(background, text));
	component.clear();
	const pathDisplay = renderToolPath(str(args?.file_path ?? args?.path), activeTheme, cwd);
	component.addChild(new Text(`${activeTheme.fg("toolTitle", activeTheme.bold("edit"))} ${pathDisplay}`, 0, 0));
	if (component.preview) {
		const body =
			"error" in component.preview
				? activeTheme.fg("error", component.preview.error)
				: renderDiff(component.preview.diff);
		component.addChild(new Spacer(1));
		component.addChild(new Text(body, 0, 0));
	}
	return component;
}

function setEditPreview(
	component: EditCallRenderComponent,
	preview: EditPreview,
	argsKey: string | undefined,
): boolean {
	const current = component.preview;
	const changed =
		current === undefined ||
		("error" in current && "error" in preview
			? current.error !== preview.error
			: "error" in current !== "error" in preview) ||
		(!("error" in current) &&
			!("error" in preview) &&
			(current.diff !== preview.diff || current.firstChangedLine !== preview.firstChangedLine));
	component.preview = preview;
	component.previewArgsKey = argsKey;
	component.previewPending = false;
	return changed;
}

function formatEditResult(
	args: RenderableEditArgs | undefined,
	preview: EditPreview | undefined,
	result: EditToolResultLike,
	activeTheme: UiTheme,
	isError: boolean,
): string | undefined {
	const rawPath = str(args?.file_path ?? args?.path);
	const previewDiff = preview && !("error" in preview) ? preview.diff : undefined;
	const previewError = preview && "error" in preview ? preview.error : undefined;
	if (isError) {
		const errorText = result.content
			.filter((content) => content.type === "text")
			.map((content) => content.text || "")
			.join("\n");
		if (!errorText || errorText === previewError) return undefined;
		return activeTheme.fg("error", errorText);
	}
	const resultDiff = result.details?.diff;
	return resultDiff && resultDiff !== previewDiff
		? renderDiff(resultDiff, { filePath: rawPath ?? undefined })
		: undefined;
}

type WriteHighlightCache = {
	rawPath: string | null;
	lang: string;
	rawContent: string;
	normalizedLines: string[];
	highlightedLines: string[];
};

class WriteCallRenderComponent extends Text {
	cache?: WriteHighlightCache;

	constructor() {
		super("", 0, 0);
	}
}

const WRITE_PARTIAL_FULL_HIGHLIGHT_LINES = 50;

function highlightSingleLine(line: string, lang: string): string {
	return highlightCode(line, lang)[0] ?? "";
}

function refreshWriteHighlightPrefix(cache: WriteHighlightCache): void {
	const prefixCount = Math.min(WRITE_PARTIAL_FULL_HIGHLIGHT_LINES, cache.normalizedLines.length);
	if (prefixCount === 0) return;
	const prefixHighlighted = highlightCode(cache.normalizedLines.slice(0, prefixCount).join("\n"), cache.lang);
	for (let index = 0; index < prefixCount; index++) {
		cache.highlightedLines[index] =
			prefixHighlighted[index] ?? highlightSingleLine(cache.normalizedLines[index] ?? "", cache.lang);
	}
}

function rebuildWriteHighlightCache(rawPath: string | null, fileContent: string): WriteHighlightCache | undefined {
	const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
	if (!lang) return undefined;
	const normalized = replaceTabs(normalizeDisplayText(fileContent));
	return {
		rawPath,
		lang,
		rawContent: fileContent,
		normalizedLines: normalized.split("\n"),
		highlightedLines: highlightCode(normalized, lang),
	};
}

function updateWriteHighlightCache(
	cache: WriteHighlightCache | undefined,
	rawPath: string | null,
	fileContent: string,
): WriteHighlightCache | undefined {
	const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
	if (!lang) return undefined;
	if (!cache || cache.lang !== lang || cache.rawPath !== rawPath || !fileContent.startsWith(cache.rawContent)) {
		return rebuildWriteHighlightCache(rawPath, fileContent);
	}
	if (fileContent.length === cache.rawContent.length) return cache;

	const segments = replaceTabs(normalizeDisplayText(fileContent.slice(cache.rawContent.length))).split("\n");
	cache.rawContent = fileContent;
	if (cache.normalizedLines.length === 0) {
		cache.normalizedLines.push("");
		cache.highlightedLines.push("");
	}
	const lastIndex = cache.normalizedLines.length - 1;
	cache.normalizedLines[lastIndex] += segments[0];
	cache.highlightedLines[lastIndex] = highlightSingleLine(cache.normalizedLines[lastIndex], cache.lang);
	for (let index = 1; index < segments.length; index++) {
		cache.normalizedLines.push(segments[index]);
		cache.highlightedLines.push(highlightSingleLine(segments[index], cache.lang));
	}
	refreshWriteHighlightPrefix(cache);
	return cache;
}

function formatWriteCall(
	args: { path?: string; file_path?: string; content?: string } | undefined,
	expanded: boolean,
	activeTheme: UiTheme,
	cache: WriteHighlightCache | undefined,
	cwd: string,
): string {
	const rawPath = str(args?.file_path ?? args?.path);
	const fileContent = str(args?.content);
	let text = `${activeTheme.fg("toolTitle", activeTheme.bold("write"))} ${renderToolPath(rawPath, activeTheme, cwd)}`;
	if (fileContent === null) {
		return `${text}\n\n${activeTheme.fg("error", "[invalid content arg - expected string]")}`;
	}
	if (!fileContent) return text;

	const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
	const renderedLines = lang
		? (cache?.highlightedLines ?? highlightCode(replaceTabs(normalizeDisplayText(fileContent)), lang))
		: normalizeDisplayText(fileContent).split("\n");
	let end = renderedLines.length;
	while (end > 0 && renderedLines[end - 1] === "") end--;
	const lines = renderedLines.slice(0, end);
	const maxLines = expanded ? lines.length : 10;
	const displayLines = lines.slice(0, maxLines);
	const remaining = lines.length - maxLines;
	text += `\n\n${displayLines.map((line) => (lang ? line : activeTheme.fg("toolOutput", replaceTabs(line)))).join("\n")}`;
	if (remaining > 0) {
		text += `${activeTheme.fg("muted", `\n... (${remaining} more lines, ${lines.length} total,`)} ${keyHint("app.tools.expand", "to expand")}${activeTheme.fg("muted", ")")}`;
	}
	return text;
}

export function createAllBuiltInToolDefinitions(cwd: string) {
	const definitions = createAllToolDefinitions(cwd);

	definitions.bash.renderCall = (args, _activeTheme, context) => {
		const state = context.state as BashRenderState;
		if (context.executionStarted && state.startedAt === undefined) {
			state.startedAt = Date.now();
			state.endedAt = undefined;
		}
		const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
		component.setText(formatBashCall(args as { command?: string; timeout?: number } | undefined));
		return component;
	};
	definitions.bash.renderResult = (result, options, _activeTheme, context) => {
		const state = context.state as BashRenderState;
		if (state.startedAt !== undefined && options.isPartial && !state.interval) {
			state.interval = setInterval(() => context.invalidate(), 1000);
		}
		if (!options.isPartial || context.isError) {
			state.endedAt ??= Date.now();
			if (state.interval) {
				clearInterval(state.interval);
				state.interval = undefined;
			}
		}
		const component =
			(context.lastComponent as BashResultRenderComponent | undefined) ?? new BashResultRenderComponent();
		rebuildBashResultRenderComponent(component, result, options, context.showImages, state.startedAt, state.endedAt);
		component.invalidate();
		return component;
	};

	definitions.edit.renderShell = "self";
	definitions.edit.renderCall = (args, activeTheme, context) => {
		const state = context.state as EditRenderState;
		const component = getEditCallRenderComponent(state, context.lastComponent);
		const renderArgs = args as RenderableEditArgs;
		const previewInput = getRenderablePreviewInput(renderArgs);
		const argsKey = previewInput ? JSON.stringify(previewInput) : undefined;
		if (component.previewArgsKey !== argsKey) {
			component.preview = undefined;
			component.previewArgsKey = argsKey;
			component.previewPending = false;
			component.settledError = false;
		}
		if (context.argsComplete && previewInput && !component.preview && !component.previewPending) {
			component.previewPending = true;
			void computeEditsDiff(previewInput.path, previewInput.edits, context.cwd).then((preview) => {
				if (component.previewArgsKey === argsKey) {
					setEditPreview(component, preview, argsKey);
					context.invalidate();
				}
			});
		}
		return buildEditCallComponent(component, renderArgs, activeTheme, context.cwd);
	};
	definitions.edit.renderResult = (result, _options, activeTheme, context) => {
		const state = context.state as EditRenderState;
		const callComponent = state.callComponent;
		const renderArgs = context.args as RenderableEditArgs;
		const previewInput = getRenderablePreviewInput(renderArgs);
		const argsKey = previewInput ? JSON.stringify(previewInput) : undefined;
		const resultDiff = !context.isError ? result.details?.diff : undefined;
		let changed = false;
		if (callComponent) {
			if (typeof resultDiff === "string") {
				changed =
					setEditPreview(
						callComponent,
						{ diff: resultDiff, firstChangedLine: result.details?.firstChangedLine },
						argsKey,
					) || changed;
			}
			if (callComponent.settledError !== context.isError) {
				callComponent.settledError = context.isError;
				changed = true;
			}
			if (changed) buildEditCallComponent(callComponent, renderArgs, activeTheme, context.cwd);
		}
		const output = formatEditResult(renderArgs, callComponent?.preview, result, activeTheme, context.isError);
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		if (output) {
			component.addChild(new Spacer(1));
			component.addChild(new Text(output, 1, 0));
		}
		return component;
	};

	definitions.write.renderCall = (args, activeTheme, context) => {
		const renderArgs = args as { path?: string; file_path?: string; content?: string };
		const rawPath = str(renderArgs?.file_path ?? renderArgs?.path);
		const fileContent = str(renderArgs?.content);
		const component =
			(context.lastComponent as WriteCallRenderComponent | undefined) ?? new WriteCallRenderComponent();
		component.cache =
			fileContent === null
				? undefined
				: context.argsComplete
					? rebuildWriteHighlightCache(rawPath, fileContent)
					: updateWriteHighlightCache(component.cache, rawPath, fileContent);
		component.setText(formatWriteCall(renderArgs, context.expanded, activeTheme, component.cache, context.cwd));
		return component;
	};
	definitions.write.renderResult = (result, _options, activeTheme, context) => {
		const output = context.isError
			? result.content
					.filter((content) => content.type === "text")
					.map((content) => content.text || "")
					.join("\n")
			: "";
		if (!output) {
			const component = (context.lastComponent as Container | undefined) ?? new Container();
			component.clear();
			return component;
		}
		const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
		component.setText(`\n${activeTheme.fg("error", output)}`);
		return component;
	};

	return definitions;
}
