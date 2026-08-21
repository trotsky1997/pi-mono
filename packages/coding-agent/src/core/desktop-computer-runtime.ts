import type {
	AxNode,
	AxSnapshotOptions,
	DesktopCapabilities,
	DesktopCapture,
	DesktopPoint,
	DesktopWindow,
	PointerOptions,
} from "@oh-my-pi/pi-natives";

export const COMPUTER_USE_TOOLS = [
	"list_apps",
	"get_app_state",
	"click",
	"perform_secondary_action",
	"scroll",
	"drag",
	"type_text",
	"press_key",
	"set_value",
] as const;

export type ComputerUseTool = (typeof COMPUTER_USE_TOOLS)[number];
export const DESKTOP_RESOURCE_PATHS = ["capabilities", "displays", "windows"] as const;

export interface NativeDesktopSession {
	readonly capabilities: DesktopCapabilities;
	listDisplays(): Promise<unknown[]>;
	listWindows(): Promise<DesktopWindow[]>;
	capture(target: string, caps?: { maxWidth?: number; maxHeight?: number } | null): Promise<DesktopCapture>;
	click(target: string, x: number, y: number, options?: PointerOptions | null): Promise<void>;
	drag(target: string, points: DesktopPoint[], options?: PointerOptions | null): Promise<void>;
	scroll(target: string, x: number, y: number, dx: number, dy: number, options?: PointerOptions | null): Promise<void>;
	typeText(target: string, text: string, options?: PointerOptions | null): Promise<void>;
	keyChord(target: string, keys: string[], options?: PointerOptions | null): Promise<void>;
	axSnapshot(
		target: string,
		options?: AxSnapshotOptions | null,
	): Promise<{ text: string; nodeCount: number; truncated: boolean }>;
	axNode(reference: string): Promise<AxNode>;
	axPerform(reference: string, action: string): Promise<void>;
	axSetValue(reference: string, value: string): Promise<void>;
	axClick(reference: string, options?: PointerOptions | null): Promise<void>;
	close(): Promise<void>;
}

export interface ComputerUseContent {
	type: "text" | "image";
	text?: string;
	data?: string;
	mimeType?: string;
}

export interface ComputerUseResult {
	content: ComputerUseContent[];
	structuredContent?: Record<string, unknown>;
}

interface SnapshotState {
	app: string;
	window: DesktopWindow;
	capture: Pick<DesktopCapture, "width" | "height" | "sourceWidth" | "sourceHeight" | "target">;
	references: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(input: Record<string, unknown>, name: string): string {
	const value = input[name];
	if (typeof value !== "string" || value.length === 0) throw new Error(`${name} must be a non-empty string`);
	return value;
}

function requiredNumber(input: Record<string, unknown>, name: string): number {
	const value = input[name];
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
	return value;
}

function optionalPositiveInteger(input: Record<string, unknown>, name: string): number | undefined {
	const value = input[name];
	if (value === undefined) return undefined;
	if (!Number.isInteger(value) || Number(value) <= 0) throw new Error(`${name} must be a positive integer`);
	return Number(value);
}

function parseInput(input: unknown): Record<string, unknown> {
	if (!isRecord(input)) throw new Error("Computer Use arguments must be an object");
	return input;
}

function mcpText(text: string, structuredContent?: Record<string, unknown>): ComputerUseResult {
	return { content: [{ type: "text", text }], structuredContent };
}

function chordKeys(chord: string): string[] {
	return chord
		.split("+")
		.map((key) => key.trim())
		.filter(Boolean);
}

function truncateTree(text: string, limit: unknown): string {
	if (limit === "max") return text;
	const effectiveLimit = limit ?? 500;
	if (!Number.isInteger(effectiveLimit) || Number(effectiveLimit) <= 0)
		throw new Error('text_limit must be a positive integer or "max"');
	return text
		.split("\n")
		.map((line) => (line.length <= Number(effectiveLimit) ? line : `${line.slice(0, Number(effectiveLimit))}…`))
		.join("\n");
}

/** OCU-compatible operations backed by one persistent OMP DesktopSession. */
export class DesktopComputerRuntime {
	private readonly session: NativeDesktopSession;
	private snapshotState: SnapshotState | undefined;

	constructor(session: NativeDesktopSession) {
		this.session = session;
	}

	async inspect(): Promise<Record<string, unknown>> {
		const [displays, windows] = await Promise.all([this.session.listDisplays(), this.session.listWindows()]);
		return {
			backend: "omp-native",
			capabilities: this.session.capabilities,
			displays,
			windows,
			tools: COMPUTER_USE_TOOLS,
		};
	}

	async invoke(tool: ComputerUseTool, input: unknown): Promise<ComputerUseResult> {
		const args = parseInput(input);
		switch (tool) {
			case "list_apps":
				return await this.listApps();
			case "get_app_state":
				return await this.getAppState(args);
			case "click":
				return await this.click(args);
			case "perform_secondary_action":
				return await this.performSecondaryAction(args);
			case "scroll":
				return await this.scroll(args);
			case "drag":
				return await this.drag(args);
			case "type_text":
				return await this.typeText(args);
			case "press_key":
				return await this.pressKey(args);
			case "set_value":
				return await this.setValue(args);
		}
	}

	async close(): Promise<void> {
		await this.session.close();
	}

	private async listApps(): Promise<ComputerUseResult> {
		const windows = await this.session.listWindows();
		const apps = new Map<string, { app: string; running: true; windows: DesktopWindow[] }>();
		for (const window of windows) {
			const current = apps.get(window.app) ?? { app: window.app, running: true as const, windows: [] };
			current.windows.push(window);
			apps.set(window.app, current);
		}
		const result = [...apps.values()].sort((left, right) => left.app.localeCompare(right.app));
		return mcpText(JSON.stringify(result, null, 2), { apps: result });
	}

	private async getAppState(args: Record<string, unknown>): Promise<ComputerUseResult> {
		return await this.captureState(
			requiredString(args, "app"),
			optionalPositiveInteger(args, "max_tree_nodes"),
			optionalPositiveInteger(args, "max_tree_depth"),
			args.text_limit,
		);
	}

	private async captureState(
		app: string,
		maxNodes?: number,
		maxDepth?: number,
		textLimit?: unknown,
	): Promise<ComputerUseResult> {
		const window = await this.resolveWindow(app);
		const [capture, tree] = await Promise.all([
			this.session.capture(window.id),
			this.session.axSnapshot(window.id, { maxNodes, maxDepth }),
		]);
		const references: string[] = [];
		const indexes = new Map<string, number>();
		const indexedTree = truncateTree(tree.text, textLimit).replace(
			/\[ref=([^\]\s]+)\]/g,
			(_match, reference: string) => {
				let index = indexes.get(reference);
				if (index === undefined) {
					index = references.length;
					indexes.set(reference, index);
					references.push(reference);
				}
				return `[element_index=${index}]`;
			},
		);
		const next: SnapshotState = {
			app,
			window,
			capture: {
				width: capture.width,
				height: capture.height,
				sourceWidth: capture.sourceWidth,
				sourceHeight: capture.sourceHeight,
				target: capture.target,
			},
			references,
		};
		const summary = `App: ${window.app}\nWindow: ${window.title || "(untitled)"}\n${indexedTree}`;
		const result: ComputerUseResult = {
			content: [
				{ type: "text", text: summary },
				{
					type: "image",
					data: Buffer.from(capture.data.buffer, capture.data.byteOffset, capture.data.byteLength).toString(
						"base64",
					),
					mimeType: "image/png",
				},
			],
			structuredContent: {
				app: window.app,
				window,
				image: { width: capture.width, height: capture.height, mimeType: "image/png" },
				nodeCount: tree.nodeCount,
				truncated: tree.truncated,
			},
		};
		this.snapshotState = next;
		return result;
	}

	private async resolveWindow(selector: string): Promise<DesktopWindow> {
		const windows = await this.session.listWindows();
		const expected = selector.toLocaleLowerCase();
		const exact = windows.filter(
			(window) =>
				window.id === selector ||
				window.app.toLocaleLowerCase() === expected ||
				window.title.toLocaleLowerCase() === expected,
		);
		const candidates =
			exact.length > 0
				? exact
				: windows.filter(
						(window) =>
							window.app.toLocaleLowerCase().includes(expected) ||
							window.title.toLocaleLowerCase().includes(expected),
					);
		if (candidates.length === 0) throw new Error(`App window not found: ${selector}`);
		return candidates.find((window) => window.focused) ?? candidates[0];
	}

	private async activeSnapshot(app: string): Promise<SnapshotState> {
		const state = this.snapshotState;
		if (!state) throw new Error("get_app_state must be called before an action");
		const window = await this.resolveWindow(app);
		if (window.id !== state.window.id) throw new Error("get_app_state must be refreshed for this app window");
		return state;
	}

	private reference(args: Record<string, unknown>, state: SnapshotState): string {
		const indexText = requiredString(args, "element_index");
		if (!/^\d+$/.test(indexText)) throw new Error("element_index must be a non-negative integer string");
		const reference = state.references[Number(indexText)];
		if (!reference) throw new Error(`Unknown element_index: ${indexText}`);
		return reference;
	}

	private async refreshed(state: SnapshotState): Promise<ComputerUseResult> {
		return await this.captureState(state.app);
	}

	private async click(args: Record<string, unknown>): Promise<ComputerUseResult> {
		const state = await this.activeSnapshot(requiredString(args, "app"));
		const options: PointerOptions = {
			button: typeof args.mouse_button === "string" ? args.mouse_button : undefined,
			count: args.click_count === undefined ? undefined : requiredNumber(args, "click_count"),
		};
		if (args.element_index !== undefined) {
			await this.session.axClick(this.reference(args, state), options);
		} else {
			await this.session.click(state.window.id, requiredNumber(args, "x"), requiredNumber(args, "y"), options);
		}
		return await this.refreshed(state);
	}

	private async performSecondaryAction(args: Record<string, unknown>): Promise<ComputerUseResult> {
		const state = await this.activeSnapshot(requiredString(args, "app"));
		await this.session.axPerform(this.reference(args, state), requiredString(args, "action"));
		return await this.refreshed(state);
	}

	private async scroll(args: Record<string, unknown>): Promise<ComputerUseResult> {
		const state = await this.activeSnapshot(requiredString(args, "app"));
		const node = await this.session.axNode(this.reference(args, state));
		if (node.x === undefined || node.y === undefined || node.width === undefined || node.height === undefined) {
			throw new Error("The selected element has no scroll coordinates");
		}
		const direction = requiredString(args, "direction");
		if (!(["up", "down", "left", "right"] as const).includes(direction as "up" | "down" | "left" | "right")) {
			throw new Error("direction must be up, down, left, or right");
		}
		const pages = args.pages === undefined ? 1 : requiredNumber(args, "pages");
		const x = ((node.x + node.width / 2 - state.window.x) / state.window.width) * state.capture.width;
		const y = ((node.y + node.height / 2 - state.window.y) / state.window.height) * state.capture.height;
		const amount = 600 * pages;
		const dx = direction === "left" ? -amount : direction === "right" ? amount : 0;
		const dy = direction === "up" ? -amount : direction === "down" ? amount : 0;
		await this.session.scroll(state.window.id, x, y, dx, dy);
		return await this.refreshed(state);
	}

	private async drag(args: Record<string, unknown>): Promise<ComputerUseResult> {
		const state = await this.activeSnapshot(requiredString(args, "app"));
		await this.session.drag(state.window.id, [
			{ x: requiredNumber(args, "from_x"), y: requiredNumber(args, "from_y") },
			{ x: requiredNumber(args, "to_x"), y: requiredNumber(args, "to_y") },
		]);
		return await this.refreshed(state);
	}

	private async typeText(args: Record<string, unknown>): Promise<ComputerUseResult> {
		const state = await this.activeSnapshot(requiredString(args, "app"));
		await this.session.typeText(state.window.id, requiredString(args, "text"));
		return await this.refreshed(state);
	}

	private async pressKey(args: Record<string, unknown>): Promise<ComputerUseResult> {
		const state = await this.activeSnapshot(requiredString(args, "app"));
		await this.session.keyChord(state.window.id, chordKeys(requiredString(args, "key")));
		return await this.refreshed(state);
	}

	private async setValue(args: Record<string, unknown>): Promise<ComputerUseResult> {
		const state = await this.activeSnapshot(requiredString(args, "app"));
		await this.session.axSetValue(this.reference(args, state), requiredString(args, "value"));
		return await this.refreshed(state);
	}
}
