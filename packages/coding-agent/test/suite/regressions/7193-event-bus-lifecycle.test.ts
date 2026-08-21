import { afterEach, describe, expect, it } from "vite-plus/test";
import { createEventBus } from "../../../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../../src/core/extensions/loader.ts";
import type { ExtensionFactory, ResourceLoader } from "../../../src/index.ts";
import { createHarness, type Harness } from "../harness.ts";

describe("issue #7193 extension event-bus lifecycle", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("removes extension-owned event-bus listeners on reload and dispose", async () => {
		const eventBus = createEventBus();
		let extensionCalls = 0;
		let hostCalls = 0;
		const factory: ExtensionFactory = () => {};
		eventBus.on("reload:test", () => hostCalls++);

		const loadExtensions = async () => {
			const runtime = createExtensionRuntime();
			const extension = await loadExtensionFromFactory(factory, process.cwd(), eventBus, runtime);
			runtime.trackEventBusSubscription(eventBus.on("reload:test", () => extensionCalls++));
			return { extensions: [extension], errors: [], runtime };
		};
		let extensionsResult = await loadExtensions();
		const firstRuntime = extensionsResult.runtime;
		const prepareReload = async () => {
			const previous = extensionsResult;
			const next = await loadExtensions();
			return {
				commit: async () => {
					extensionsResult = next;
				},
				finalize: async () => {
					await Promise.all(previous.extensions.map((extension) => extension.dispose?.()));
				},
				rollback: async () => {
					extensionsResult = previous;
					await Promise.all(next.extensions.map((extension) => extension.dispose?.()));
				},
			};
		};
		const prepareNoop = async () => ({
			commit: async () => {},
			finalize: async () => {},
			rollback: async () => {},
		});
		const resourceLoader: ResourceLoader = {
			getExtensions: () => extensionsResult,
			getSkills: () => ({ skills: [], diagnostics: [] }),
			getSystemPrompt: () => undefined,
			getSystemPromptSource: () => undefined,
			getAppendSystemPrompt: () => [],
			getAppendSystemPromptSources: () => [],
			extendResources: () => {},
			prepareExtensionsReload: prepareReload,
			prepareProjectTrustReload: prepareNoop,
			prepareResourceReload: prepareReload,
			prepareSkillReplace: prepareNoop,
			prepareReload,
			reload: async () => {
				const transaction = await prepareReload();
				await transaction.commit();
				await transaction.finalize();
			},
		};
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);
		await harness.session.bindExtensions({ shutdownHandler: () => {} });

		const emit = async () => {
			const extensionBefore = extensionCalls;
			const hostBefore = hostCalls;
			eventBus.emit("reload:test", undefined);
			await new Promise((resolve) => setImmediate(resolve));
			return { extension: extensionCalls - extensionBefore, host: hostCalls - hostBefore };
		};

		expect(await emit()).toEqual({ extension: 1, host: 1 });
		await harness.session.reload();
		expect(() => firstRuntime.assertActive()).toThrow("stale after session replacement or reload");
		expect(await emit()).toEqual({ extension: 1, host: 1 });
		await harness.session.reload();
		expect(await emit()).toEqual({ extension: 1, host: 1 });

		harness.session.dispose();
		expect(await emit()).toEqual({ extension: 0, host: 1 });
	});
});
