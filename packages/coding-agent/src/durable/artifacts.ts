/**
 * Versioned bot artifacts with provenance: `<bot dir>/artifacts/<name>/meta.json` plus one
 * immutable `v<N>` content file per version, so a later wake rereads the current version.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { BotId } from "./types";
import { appendBotEvent, botPaths, botsRoot, ensurePrivateDir, readJson, withBotLock, writeJsonAtomic } from "./store";

export interface ArtifactProvenance {
	runId?: string;
	toolCallId?: string;
	sessionFile?: string;
	/** Original file path, when recorded from a file. */
	sourcePath?: string;
}

export interface ArtifactVersion {
	version: number;
	sha256: string;
	size: number;
	createdAt: number;
	provenance: ArtifactProvenance;
}

export interface ArtifactMeta {
	name: string;
	current: number;
	versions: ArtifactVersion[];
}

export interface RecordArtifactInput {
	name: string;
	/** Content to store; or `sourcePath` to copy from a file. */
	content?: string | Uint8Array;
	sourcePath?: string;
	provenance: ArtifactProvenance;
}

const ARTIFACT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function artifactDir(botId: BotId, name: string, root: string): string {
	if (!ARTIFACT_NAME_RE.test(name)) throw new Error(`Invalid artifact name: ${name}`);
	return path.join(botPaths(botId, root).artifacts, name);
}

/** Store a new version of `name`; returns that version. Journals an `artifact` event. */
export async function recordArtifact(
	botId: BotId,
	input: RecordArtifactInput,
	opts: { root?: string; now?: () => number } = {},
): Promise<ArtifactVersion> {
	const root = opts.root ?? botsRoot();
	const dir = artifactDir(botId, input.name, root);
	const bytes =
		input.sourcePath !== undefined
			? new Uint8Array(await fs.readFile(input.sourcePath))
			: typeof input.content === "string"
				? new TextEncoder().encode(input.content)
				: input.content;
	if (!bytes) throw new Error("recordArtifact needs content or sourcePath");
	const provenance =
		input.sourcePath !== undefined ? { ...input.provenance, sourcePath: input.sourcePath } : input.provenance;
	const entry = await withBotLock(
		botId,
		async () => {
			await ensurePrivateDir(dir);
			const meta = (await readJson<ArtifactMeta>(path.join(dir, "meta.json"))) ?? {
				name: input.name,
				current: 0,
				versions: [],
			};
			const version: ArtifactVersion = {
				version: meta.current + 1,
				sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
				size: bytes.byteLength,
				createdAt: (opts.now ?? Date.now)(),
				provenance,
			};
			await fs.writeFile(path.join(dir, `v${version.version}`), bytes, { mode: 0o600 });
			meta.versions.push(version);
			meta.current = version.version;
			await writeJsonAtomic(path.join(dir, "meta.json"), meta);
			return version;
		},
		root,
	);
	await appendBotEvent(
		botId,
		"artifact",
		{ name: input.name, version: entry.version, sha256: entry.sha256, provenance },
		{ root, now: opts.now },
	);
	return entry;
}

export async function listArtifacts(botId: BotId, opts: { root?: string } = {}): Promise<ArtifactMeta[]> {
	const base = botPaths(botId, opts.root ?? botsRoot()).artifacts;
	let names: string[];
	try {
		names = await fs.readdir(base);
	} catch {
		return [];
	}
	const metas = await Promise.all(names.map(n => readJson<ArtifactMeta>(path.join(base, n, "meta.json"))));
	return metas.filter((m): m is ArtifactMeta => !!m).sort((a, b) => a.name.localeCompare(b.name));
}

/** The current (or a given) version's content and metadata. */
export async function readArtifact(
	botId: BotId,
	name: string,
	version?: number,
	opts: { root?: string } = {},
): Promise<{ meta: ArtifactMeta; version: ArtifactVersion; content: Buffer }> {
	const dir = artifactDir(botId, name, opts.root ?? botsRoot());
	const meta = await readJson<ArtifactMeta>(path.join(dir, "meta.json"));
	if (!meta) throw new Error(`No artifact ${name}`);
	const wanted = version ?? meta.current;
	const entry = meta.versions.find(v => v.version === wanted);
	if (!entry) throw new Error(`No artifact ${name} version ${wanted}`);
	return { meta, version: entry, content: await fs.readFile(path.join(dir, `v${wanted}`)) };
}
