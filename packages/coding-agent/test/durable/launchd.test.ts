import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installLaunchAgent, LAUNCHD_LABEL, launchAgentPlist, uninstallLaunchAgent } from "../../src/durable/launchd";

describe("launchd agent", () => {
	it("renders a keep-alive plist that runs `omp automation serve`, escaping XML", () => {
		const xml = launchAgentPlist({
			label: LAUNCHD_LABEL,
			program: ["/opt/omp & co/omp", "automation", "serve"],
			logFile: "/logs/<sup>.log",
			env: { PATH: "/usr/bin:/bin" },
		});
		expect(xml).toStartWith('<?xml version="1.0" encoding="UTF-8"?>');
		expect(xml).toContain(`<key>Label</key>\n\t<string>${LAUNCHD_LABEL}</string>`);
		expect(xml).toContain(
			"<key>ProgramArguments</key>\n\t<array>\n\t\t<string>/opt/omp &amp; co/omp</string>\n\t\t<string>automation</string>\n\t\t<string>serve</string>\n\t</array>",
		);
		expect(xml).toContain("<key>KeepAlive</key>\n\t<true/>");
		expect(xml).toContain("<key>RunAtLoad</key>\n\t<true/>");
		expect(xml).toContain("<string>/logs/&lt;sup&gt;.log</string>");
		expect(xml).toContain("<key>PATH</key>\n\t\t<string>/usr/bin:/bin</string>");
	});

	it("installs and uninstalls through launchctl only via the injected runner", async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-launchd-"));
		const calls: string[][] = [];
		const run = async (args: string[]) => {
			calls.push(args);
			return 0;
		};
		const opts = {
			home,
			uid: 501,
			program: ["/bin/omp", "automation", "serve"],
			logFile: "/l.log",
			env: {},
			launchctl: run,
		};
		const file = await installLaunchAgent(opts);
		expect(file).toBe(path.join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`));
		expect((fs.statSync(file).mode & 0o777).toString(8)).toBe("600");
		expect(calls).toEqual([
			["bootout", `gui/501/${LAUNCHD_LABEL}`],
			["bootstrap", "gui/501", file],
		]);
		calls.length = 0;
		expect(await uninstallLaunchAgent(opts)).toBe(true);
		expect(fs.existsSync(file)).toBe(false);
		expect(calls).toEqual([["bootout", `gui/501/${LAUNCHD_LABEL}`]]);
		expect(await uninstallLaunchAgent(opts)).toBe(false);
		fs.rmSync(home, { recursive: true, force: true });
	});
});
