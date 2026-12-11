import { describe, expect, it } from "bun:test";
import { nextCronFire, parseCron } from "../../src/durable/routines";

const utc = (s: string) => Date.parse(`${s}Z`);

describe("cron", () => {
	it("rejects malformed expressions", () => {
		expect(() => parseCron("* * * *")).toThrow();
		expect(() => parseCron("60 * * * *")).toThrow();
		expect(() => parseCron("*/0 * * * *")).toThrow();
		expect(() => parseCron("5-1 * * * *")).toThrow();
	});

	it("handles steps, ranges, lists", () => {
		expect(nextCronFire("*/15 * * * *", utc("2026-01-01T10:07:30"), "UTC")).toBe(utc("2026-01-01T10:15:00"));
		expect(nextCronFire("0 9-17/4 * * *", utc("2026-01-01T13:00:00"), "UTC")).toBe(utc("2026-01-01T17:00:00"));
		expect(nextCronFire("30 8 1,15 * *", utc("2026-01-02T00:00:00"), "UTC")).toBe(utc("2026-01-15T08:30:00"));
		// strictly after
		expect(nextCronFire("0 0 * * *", utc("2026-01-01T00:00:00"), "UTC")).toBe(utc("2026-01-02T00:00:00"));
	});

	it("dom and dow combine with OR when both are restricted; 7 is Sunday", () => {
		// 2026-01-01 is a Thursday; next Monday is Jan 5, next 10th is Jan 10
		expect(nextCronFire("0 0 10 * 1", utc("2026-01-01T00:00:00"), "UTC")).toBe(utc("2026-01-05T00:00:00"));
		expect(nextCronFire("0 0 * * 7", utc("2026-01-01T00:00:00"), "UTC")).toBe(utc("2026-01-04T00:00:00"));
	});

	it("rare dates and impossible ones", () => {
		expect(nextCronFire("0 0 29 2 *", utc("2026-03-01T00:00:00"), "UTC")).toBe(utc("2028-02-29T00:00:00"));
		expect(nextCronFire("0 0 31 2 *", utc("2026-03-01T00:00:00"), "UTC")).toBeUndefined();
	});

	it("is DST-safe across spring-forward and fall-back", () => {
		const tz = "America/New_York";
		// 2026-03-08 02:00 EST jumps to 03:00 EDT. 02:30 does not exist; next real 02:30 is the 9th.
		expect(nextCronFire("30 2 * * *", utc("2026-03-08T05:00:00"), tz)).toBe(utc("2026-03-09T06:30:00"));
		// daily 09:00 local stays 09:00 local after the switch (13:00Z instead of 14:00Z)
		expect(nextCronFire("0 9 * * *", utc("2026-03-07T15:00:00"), tz)).toBe(utc("2026-03-08T13:00:00"));
		// every-minute math across the gap: 01:59 EST -> 03:00 EDT, one minute later in absolute time
		expect(nextCronFire("* * * * *", utc("2026-03-08T06:59:00"), tz)).toBe(utc("2026-03-08T07:00:00"));
		// 2026-11-01 fall-back: 01:30 local happens twice; fires on the first and is not stuck
		const first = nextCronFire("30 1 * * *", utc("2026-11-01T04:00:00"), tz)!;
		expect(first).toBe(utc("2026-11-01T05:30:00"));
		// ...and not again for the repeated 01:30 EST an hour later
		expect(nextCronFire("30 1 * * *", first, tz)).toBe(utc("2026-11-02T06:30:00"));
		// minute-level schedules keep counting real minutes through the repeat
		expect(nextCronFire("*/30 * * * *", utc("2026-11-01T05:59:00"), tz)).toBe(utc("2026-11-01T06:00:00"));
	});
});
