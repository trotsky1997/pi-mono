import type {
	AxNode,
	AxSnapshotOptions,
	DesktopCapabilities,
	DesktopCapture,
	DesktopPoint,
	DesktopWindow,
	PointerOptions,
} from "@oh-my-pi/pi-natives";
// oxlint-disable-next-line vite-plus/prefer-vite-plus-imports -- direct Vitest invocation is required for focused tests.
import { describe, expect, it } from "vitest";
import { DesktopComputerRuntime, type NativeDesktopSession } from "../src/core/desktop-computer-runtime.ts";

class FakeDesktopSession implements NativeDesktopSession {
	readonly capabilities: DesktopCapabilities = {
		backend: "fake",
		capture: true,
		input: true,
		ax: true,
		backgroundWindowInput: true,
		deliveryModes: ["background"],
		capturePermission: "granted",
		inputPermission: "granted",
		axPermission: "granted",
		displayCount: 1,
	};
	readonly actions: string[] = [];
	window: DesktopWindow = {
		id: "window-1",
		title: "Document",
		app: "Editor",
		x: 100,
		y: 50,
		width: 800,
		height: 600,
		focused: true,
	};
	tree = "[ref=e7] window Editor\n  [ref=e8] button Save";

	async listDisplays(): Promise<unknown[]> {
		return [];
	}

	async listWindows(): Promise<DesktopWindow[]> {
		return [this.window];
	}

	async capture(target: string): Promise<DesktopCapture> {
		return {
			data: new Uint8Array([137, 80, 78, 71]),
			width: 800,
			height: 600,
			sourceWidth: 800,
			sourceHeight: 600,
			target,
			displays: [],
			backend: "fake",
		};
	}

	async click(_target: string, x: number, y: number, _options?: PointerOptions | null): Promise<void> {
		this.actions.push(`click:${x}:${y}`);
	}

	async drag(_target: string, points: DesktopPoint[]): Promise<void> {
		this.actions.push(`drag:${points.length}`);
	}

	async scroll(_target: string, _x: number, _y: number, dx: number, dy: number): Promise<void> {
		this.actions.push(`scroll:${dx}:${dy}`);
	}

	async typeText(_target: string, text: string): Promise<void> {
		this.actions.push(`type:${text}`);
	}

	async keyChord(_target: string, keys: string[]): Promise<void> {
		this.actions.push(`key:${keys.join("+")}`);
	}

	async axSnapshot(_target: string, _options?: AxSnapshotOptions | null) {
		return { text: this.tree, nodeCount: 2, truncated: false };
	}

	async axNode(reference: string): Promise<AxNode> {
		return {
			ref: reference,
			role: "button",
			nativeRole: "button",
			enabled: true,
			focused: false,
			x: 200,
			y: 150,
			width: 100,
			height: 40,
			childCount: 0,
		};
	}

	async axPerform(reference: string, action: string): Promise<void> {
		this.actions.push(`perform:${reference}:${action}`);
	}

	async axSetValue(reference: string, value: string): Promise<void> {
		this.actions.push(`set:${reference}:${value}`);
	}

	async axClick(reference: string): Promise<void> {
		this.actions.push(`axClick:${reference}`);
	}

	async close(): Promise<void> {}
}

describe("DesktopComputerRuntime", () => {
	it("reflects native capabilities, displays, and windows", async () => {
		const runtime = new DesktopComputerRuntime(new FakeDesktopSession());
		await expect(runtime.inspect()).resolves.toMatchObject({
			backend: "omp-native",
			capabilities: { backend: "fake" },
			windows: [{ id: "window-1" }],
		});
	});

	it("atomically maps OMP AX references to OCU element indexes and reuses them for actions", async () => {
		const session = new FakeDesktopSession();
		const runtime = new DesktopComputerRuntime(session);
		const state = await runtime.invoke("get_app_state", { app: "Editor" });

		expect(state.content[0].text).toContain("[element_index=1] button Save");
		expect(state.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
		await runtime.invoke("click", { app: "Editor", element_index: "1" });
		expect(session.actions).toEqual(["axClick:e8"]);
	});

	it("requires a matching fresh snapshot before mutations", async () => {
		const session = new FakeDesktopSession();
		const runtime = new DesktopComputerRuntime(session);

		await expect(runtime.invoke("type_text", { app: "Editor", text: "hello" })).rejects.toThrow(
			"get_app_state must be called before an action",
		);
		await runtime.invoke("get_app_state", { app: "Editor" });
		session.window = { ...session.window, id: "window-2" };
		await expect(runtime.invoke("type_text", { app: "Editor", text: "hello" })).rejects.toThrow(
			"get_app_state must be refreshed",
		);
	});
});
