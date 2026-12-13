export interface StorySpec {
	id: string;
	title: string;
	acceptance: string[];
	dependsOn: string[];
}

export class GraphError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GraphError";
	}
}

/** Group stories into waves: wave 1 has no dependencies, each later wave depends only on earlier waves. */
export function computeWaves(stories: StorySpec[]): string[][] {
	const ids = new Set<string>();
	for (const s of stories) {
		if (ids.has(s.id)) throw new GraphError(`Duplicate story id: ${s.id}`);
		ids.add(s.id);
	}
	for (const s of stories) {
		for (const dep of s.dependsOn) {
			if (dep === s.id) throw new GraphError(`Story ${s.id} depends on itself`);
			if (!ids.has(dep)) throw new GraphError(`Story ${s.id} depends on unknown story ${dep}`);
		}
	}

	const remaining = new Map(stories.map((s) => [s.id, new Set(s.dependsOn)]));
	const waves: string[][] = [];
	while (remaining.size > 0) {
		const wave = stories.filter((s) => remaining.get(s.id)?.size === 0).map((s) => s.id);
		if (wave.length === 0) {
			throw new GraphError(`Dependency cycle among stories: ${[...remaining.keys()].join(", ")}`);
		}
		for (const id of wave) remaining.delete(id);
		for (const deps of remaining.values()) for (const id of wave) deps.delete(id);
		waves.push(wave);
	}
	return waves;
}
