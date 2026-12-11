/**
 * The one "dock expanded" state the subagents HUD and the durable bots HUD share. `app.tools.expand`
 * (Ctrl+O) and either panel's click expander flip it. Unset, each panel follows its default
 * (`display.pinnedAgents`; a few rows with an expander, the bots folding when all are quiet);
 * expanded, both list every row and sub-line; folded, both show only their header line.
 */
import { batch } from "@oh-my-pi/pi-tui";
import type { DurableBotsHudModel } from "./durable-bots";
import type { SubagentHudModel } from "./subagents";

export class DockExpansion {
	readonly #subagents: SubagentHudModel;
	readonly #bots: DurableBotsHudModel;
	readonly #defaultFull: () => boolean;
	/** Undefined until a key press or click sets it; a `display.pinnedAgents` change resets it. */
	#state: boolean | undefined;

	/** Wires both panels' click expanders to {@link toggle}. */
	constructor(subagents: SubagentHudModel, bots: DurableBotsHudModel, defaultFull: () => boolean) {
		this.#subagents = subagents;
		this.#bots = bots;
		this.#defaultFull = defaultFull;
		subagents.onToggle = () => this.toggle();
		bots.onToggle = () => this.toggle();
		this.apply();
	}

	/** Whether the dock shows everything now. */
	get expanded(): boolean {
		return this.#state ?? this.#defaultFull();
	}

	set(expanded: boolean): void {
		this.#state = expanded;
		this.apply();
	}

	/** Flip the shared state; returns the new one. */
	toggle(): boolean {
		this.set(!this.expanded);
		return this.expanded;
	}

	/** Back to each panel's default (an explicit `display.pinnedAgents` change wins over the key and clicks). */
	reset(): void {
		this.#state = undefined;
		this.apply();
	}

	/** Push the state into both models (also after the subagent list or the setting changed). */
	apply(): void {
		batch(() => {
			this.#subagents.expanded.set(this.expanded);
			this.#subagents.folded.set(this.#state === false);
			this.#bots.expanded.set(this.#state === true);
			this.#bots.folded.set(this.#state === false);
		});
	}
}
