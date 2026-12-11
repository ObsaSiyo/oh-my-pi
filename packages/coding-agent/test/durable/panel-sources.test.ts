import { describe, expect, it } from "bun:test";
import {
	cached,
	clearSourceCache,
	countProjectCards,
	readCostLog,
	SOURCE_CACHE_MS,
} from "../../src/durable/panel-sources";
import { specStatus } from "../../src/durable/panel";

describe("panel sources", () => {
	it("reads a cost log's reserved, settled and unknown operations", () => {
		const log = [{ reserved: 0.5 }, { cost: 1.25 }, { settled: 0.75 }, { unknown: true }, "junk"]
			.map(e => JSON.stringify(e))
			.join("\n");
		expect(readCostLog(`${log}\nnot json`)).toEqual({ reserved: 0.5, settled: 2, unknown: 1 });
		expect(readCostLog("")).toBeUndefined();
	});

	it("counts project ledger cards, ignoring other checkboxes", () => {
		const text =
			"# Cards\n- [x] **C1 Done**\n- [ ] **C2 Open**\n  - [ ] sub checkbox\n- [X] **C3-b Also done**\n- [ ] plain item\n";
		expect(countProjectCards([text, "- [ ] **D1 Other file**"])).toEqual({ open: 2, closed: 2 });
	});

	it("reads a spec's status line", () => {
		expect(specStatus("# Spec\n\n**Status:** in review — cards drafted\n")).toBe("in review — cards drafted");
		expect(specStatus("# Spec")).toBeUndefined();
	});

	it("caches a read for five seconds", async () => {
		clearSourceCache();
		let t = 0;
		let loads = 0;
		const load = async () => ++loads;
		expect(await cached("k", load, () => t)).toBe(1);
		t = SOURCE_CACHE_MS - 1;
		expect(await cached("k", load, () => t)).toBe(1);
		t = SOURCE_CACHE_MS;
		expect(await cached("k", load, () => t)).toBe(2);
	});
});
