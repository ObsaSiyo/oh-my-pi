/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

// Automation
export const cfgAutomationLocalEndpoint = register({
	id: "automation.localEndpoint",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Automation",
		label: "Local Automation Endpoint",
		description:
			"Publish an owner-only local endpoint (omp automation) that can read and control this session's /loop and /schedule (interactive or RPC); starting a loop or scheduling a prompt asks for confirmation here",
	},
});
