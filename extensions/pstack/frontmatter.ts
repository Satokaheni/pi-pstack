export type FrontmatterValue = string | string[] | boolean;

export interface Frontmatter {
	data: Record<string, FrontmatterValue>;
	body: string;
}

function parseValue(raw: string): FrontmatterValue {
	const value = raw.replace(/\s+#.*$/, "").trim();
	if (value === "true") return true;
	if (value === "false") return false;
	if (value.startsWith("[") && value.endsWith("]")) {
		return value
			.slice(1, -1)
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
	}
	// One pair of matching quotes around the value is dropped.
	const quoted = /^(["'])([\s\S]*)\1$/.exec(value);
	return quoted ? quoted[2] : value;
}

export function parseFrontmatter(text: string): Frontmatter {
	const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
	if (!match) return { data: {}, body: normalized };
	const data: Record<string, FrontmatterValue> = {};
	for (const line of match[1].split("\n")) {
		const entry = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line);
		if (entry) data[entry[1]] = parseValue(entry[2]);
	}
	return { data, body: normalized.slice(match[0].length) };
}
