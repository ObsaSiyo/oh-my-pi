/**
 * Build stamp of the omp this process runs: the entry file's size and mtime when the process loaded
 * it. A host reports it in `status`; comparing it with {@link installedBuildStamp} tells a long-lived
 * bot child that predates the installed build.
 */
import * as fs from "node:fs";

function stampOf(entry: string | undefined): string | undefined {
	if (!entry) return undefined;
	try {
		const stat = fs.statSync(entry);
		return `${stat.size}:${Math.floor(stat.mtimeMs)}`;
	} catch {
		return undefined;
	}
}

const entry = process.argv[1] && !process.argv[1].startsWith("/$bunfs/") ? process.argv[1] : process.execPath;

/** The stamp of the build this process loaded. */
export const LOADED_BUILD_STAMP = stampOf(entry);

/** The stamp of the build installed now (the same entry file, read again). */
export function installedBuildStamp(): string | undefined {
	return stampOf(entry);
}
