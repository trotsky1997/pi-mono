import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

async function createCloudflareRuntime(): Promise<{
	modelRuntime: ModelRuntime;
	modelRegistry: ModelRegistry;
}> {
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify("cloudflare-ai-gateway", async () => ({
		type: "api_key",
		key: "test-token",
		env: {
			CLOUDFLARE_ACCOUNT_ID: "test-account",
			CLOUDFLARE_GATEWAY_ID: "test-gateway",
		},
	}));
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: null });
	return { modelRuntime, modelRegistry: new ModelRegistry(modelRuntime) };
}

describe("ModelRegistry Cloudflare compat", () => {
	it("resolves the Cloudflare endpoint through ModelRuntime", async () => {
		const { modelRuntime } = await createCloudflareRuntime();
		const model = modelRuntime.getModel("cloudflare-ai-gateway", "workers-ai/@cf/moonshotai/kimi-k2.6");
		expect(model).toBeDefined();
		if (!model) throw new Error("Cloudflare test model is missing");

		const runtime = modelRuntime as unknown as {
			prepareRequest(
				model: Model<Api>,
				options: undefined,
			): Promise<{
				model: typeof model;
				options: { headers?: Record<string, string | null> };
			}>;
		};
		const prepared = await runtime.prepareRequest(model, undefined);
		expect(prepared.model.baseUrl).toBe("https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/compat");
		expect(prepared.options.headers?.["cf-aig-authorization"]).toBe("Bearer test-token");
	});

	it("resolves the Cloudflare endpoint after extension-style auth resolution", async () => {
		const { modelRegistry } = await createCloudflareRuntime();
		const model = modelRegistry.find("cloudflare-ai-gateway", "workers-ai/@cf/moonshotai/kimi-k2.6");
		expect(model).toBeDefined();

		const auth = await modelRegistry.getApiKeyAndHeaders(model!);
		expect(auth.ok).toBe(true);
		if (!auth.ok) throw new Error(auth.error);
		expect(auth.headers).toMatchObject({
			"cf-aig-authorization": "Bearer test-token",
			Authorization: null,
			"x-api-key": null,
		});
	});
});
