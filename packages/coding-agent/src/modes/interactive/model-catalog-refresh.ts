import type { ModelsRefreshResult } from "@earendil-works/pi-ai";
import { raceWithAbortSignal } from "../../utils/abort.ts";

interface ModelCatalogRefreshSource {
	refresh(signal: AbortSignal): Promise<ModelsRefreshResult>;
}

interface ActiveModelCatalogRefresh {
	controller: AbortController;
	promise: Promise<ModelsRefreshResult>;
	waiters: number;
}

class ModelCatalogRefreshCoordinator {
	private readonly activeBySource = new WeakMap<ModelCatalogRefreshSource, ActiveModelCatalogRefresh>();

	refresh(source: ModelCatalogRefreshSource, signal: AbortSignal): Promise<ModelsRefreshResult> {
		signal.throwIfAborted();
		let active = this.activeBySource.get(source);
		if (!active) {
			const controller = new AbortController();
			let created!: ActiveModelCatalogRefresh;
			const operation = source.refresh(controller.signal);
			const promise = raceWithAbortSignal(operation, controller.signal).finally(() => {
				if (this.activeBySource.get(source) === created) {
					this.activeBySource.delete(source);
				}
			});
			created = { controller, promise, waiters: 0 };
			active = created;
			this.activeBySource.set(source, active);
		}

		active.waiters++;
		return raceWithAbortSignal(active.promise, signal).finally(() => {
			active.waiters--;
			if (active.waiters === 0 && this.activeBySource.get(source) === active) {
				active.controller.abort();
			}
		});
	}
}

const modelCatalogRefreshCoordinator = new ModelCatalogRefreshCoordinator();

/** Share concurrent interactive all-catalog refreshes while keeping each caller's cancellation independent. */
export function refreshModelCatalogs(
	source: ModelCatalogRefreshSource,
	signal: AbortSignal,
): Promise<ModelsRefreshResult> {
	return modelCatalogRefreshCoordinator.refresh(source, signal);
}
