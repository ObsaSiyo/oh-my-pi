import { describe, expect, it } from "bun:test";
import { ClientRegistry, handleAutomationRequest } from "../src/automation/local-endpoint";

describe("automation clients op", () => {
	it("lists a follow client that identified itself, and forgets it once it stops polling", async () => {
		let now = 1_000;
		const clients = new ClientRegistry(() => now);
		const controller = { observe: { events: { handler: async () => ({ ok: true as const, value: {} }) } } } as never;
		const poll = (client?: unknown) =>
			handleAutomationRequest(controller, { op: "events", client }, undefined, clients);
		await poll({ pid: 63114, argv: ["omp", "automation", "events", "--follow"] });
		await poll("junk");
		now = 5_000;
		await poll({ pid: 63114, argv: ["omp", "automation", "events", "--follow"] });
		const listed = await handleAutomationRequest(controller, { op: "clients" }, undefined, clients);
		expect(listed).toEqual({
			ok: true,
			value: {
				clients: [
					{ pid: 63114, command: "omp automation events --follow", op: "events", since: 1_000, lastSeen: 5_000 },
				],
			},
		});
		now = 5_000 + 36_000;
		expect(await handleAutomationRequest(controller, { op: "clients" }, undefined, clients)).toEqual({
			ok: true,
			value: { clients: [] },
		});
	});
});
