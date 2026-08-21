export interface InternalUrlRoute {
	url: string;
	ref: string;
	path?: string;
	query: Readonly<Record<string, string | readonly string[]>>;
	fragment?: string;
}

/** Maps `pi://kind/name[/path]` onto the longest matching reflected resource. */
export class InternalUrlRouter {
	resolve(input: string, refs: Iterable<string>): InternalUrlRoute | undefined {
		const uri = PiUri.parse(input);
		if (!uri) return undefined;
		const { kind, locator } = uri;
		const available = [...refs];
		const candidates = available.filter((ref) => ref.startsWith(`${kind}:`));
		const docsRef = kind === "docs" && candidates.includes("docs:root") ? "docs:root" : undefined;
		const currentRef = candidates.includes(`${kind}:current`) ? `${kind}:current` : undefined;
		const defaultRef = candidates.includes(`${kind}:registry`)
			? `${kind}:registry`
			: currentRef !== undefined
				? currentRef
				: candidates.includes(`${kind}:root`)
					? `${kind}:root`
					: undefined;
		let routedPath: string | undefined;
		let ref = uri.encodedLocator ? `${kind}:${uri.encodedLocator}` : defaultRef;
		if (!ref || !candidates.includes(ref)) {
			const decodedRef = locator ? `${kind}:${locator}` : defaultRef;
			ref = decodedRef && candidates.includes(decodedRef) ? decodedRef : undefined;
		}
		if (!ref && locator) {
			ref = candidates
				.filter((candidate) => locator.startsWith(`${candidate.slice(kind.length + 1)}/`))
				.sort((left, right) => right.length - left.length)[0];
		}
		if (!ref && currentRef && locator) {
			ref = currentRef;
			routedPath = locator;
		}
		if (!ref && docsRef) {
			ref = docsRef;
			routedPath = locator;
		}
		if (!ref) {
			const supported = [...new Set(available.map((candidate) => candidate.slice(0, candidate.indexOf(":"))))]
				.sort()
				.map((candidate) => PiUri.fromParts(candidate).toString())
				.join(", ");
			throw new Error(`Pi URL not found: ${input}\nSupported: ${supported || "none"}`);
		}
		const name = ref.slice(kind.length + 1);
		const path = routedPath ?? (locator.length > name.length ? locator.slice(name.length + 1) : undefined);
		return {
			url: input,
			ref,
			path,
			query: uri.query,
			fragment: uri.fragment,
		};
	}
}
import { PiUri } from "./pi-uri.ts";
