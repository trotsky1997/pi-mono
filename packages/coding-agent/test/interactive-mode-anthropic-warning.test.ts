import { describe, expect, test, vi } from "vite-plus/test";
import { RuntimeHost } from "../src/core/runtime-host.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

function createRuntimeHost(type: "oauth" | undefined, apiKey?: string) {
	return {
		getModelProviderAuth: vi.fn().mockResolvedValue({ type, apiKey }),
	};
}

test("runtime auth view does not resolve an OAuth token for warning checks", async () => {
	const getAuth = vi.fn();
	const getModelProviderAuth = Reflect.get(RuntimeHost.prototype, "getModelProviderAuth") as (
		this: { services: { modelRuntime: { checkAuth(): Promise<{ type: "oauth" }>; getAuth: typeof getAuth } } },
		providerId: string,
	) => Promise<{ type: "oauth"; apiKey: undefined }>;

	await expect(
		getModelProviderAuth.call(
			{ services: { modelRuntime: { checkAuth: async () => ({ type: "oauth" }), getAuth } } },
			"anthropic",
		),
	).resolves.toEqual({ type: "oauth", apiKey: undefined });
	expect(getAuth).not.toHaveBeenCalled();
});

describe("InteractiveMode.maybeWarnAboutAnthropicSubscriptionAuth", () => {
	test("warns once when Anthropic subscription auth is detected", async () => {
		const runtimeHost = createRuntimeHost(undefined, "sk-ant-oat01-test");
		const fakeThis: any = {
			anthropicSubscriptionWarningShown: false,
			settingsView: { warnings: {} },
			runtimeHost,
			showWarning: vi.fn(),
		};

		await (InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionAuth.call(fakeThis, {
			provider: "anthropic",
		});
		await (InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionAuth.call(fakeThis, {
			provider: "anthropic",
		});

		expect(fakeThis.showWarning).toHaveBeenCalledTimes(1);
		expect(runtimeHost.getModelProviderAuth).toHaveBeenCalledTimes(1);
	});

	test("warns when the runtime reports Anthropic OAuth", async () => {
		const runtimeHost = createRuntimeHost("oauth");
		const fakeThis: any = {
			anthropicSubscriptionWarningShown: false,
			settingsView: { warnings: {} },
			runtimeHost,
			showWarning: vi.fn(),
		};

		await (InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionAuth.call(fakeThis, {
			provider: "anthropic",
		});

		expect(fakeThis.showWarning).toHaveBeenCalledTimes(1);
		expect(runtimeHost.getModelProviderAuth).toHaveBeenCalledTimes(1);
	});

	test("does not warn for non-Anthropic models", async () => {
		const runtimeHost = createRuntimeHost(undefined);
		const fakeThis: any = {
			anthropicSubscriptionWarningShown: false,
			settingsView: { warnings: {} },
			runtimeHost,
			showWarning: vi.fn(),
		};

		await (InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionAuth.call(fakeThis, {
			provider: "openai",
		});

		expect(fakeThis.showWarning).not.toHaveBeenCalled();
		expect(runtimeHost.getModelProviderAuth).not.toHaveBeenCalled();
	});

	test("does not warn when Anthropic extra usage warning is disabled", async () => {
		const runtimeHost = createRuntimeHost(undefined);
		const fakeThis: any = {
			anthropicSubscriptionWarningShown: false,
			settingsView: { warnings: { anthropicExtraUsage: false } },
			runtimeHost,
			showWarning: vi.fn(),
		};

		await (InteractiveMode as any).prototype.maybeWarnAboutAnthropicSubscriptionAuth.call(fakeThis, {
			provider: "anthropic",
		});

		expect(fakeThis.showWarning).not.toHaveBeenCalled();
		expect(runtimeHost.getModelProviderAuth).not.toHaveBeenCalled();
	});
});
