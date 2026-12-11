/**
 * Opt-in macOS launchd agent for the durable-agent supervisor (D4): a keep-alive user agent that
 * runs `omp automation serve`. Written and loaded only by `omp automation install`; removed by `omp automation uninstall`.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";

export const LAUNCHD_LABEL = "dev.ohmypi.omp.bot-supervisor";

export interface PlistInput {
	label: string;
	/** Executable and arguments. */
	program: string[];
	/** stdout and stderr of the supervisor. */
	logFile: string;
	env: Record<string, string>;
}

const XML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

function xml(text: string): string {
	return text.replace(/[&<>"']/g, ch => XML_ESCAPES[ch]);
}

export function launchAgentPlist(input: PlistInput): string {
	const args = input.program.map(arg => `\t\t<string>${xml(arg)}</string>`).join("\n");
	const env = Object.entries(input.env)
		.map(([key, value]) => `\t\t<key>${xml(key)}</key>\n\t\t<string>${xml(value)}</string>`)
		.join("\n");
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		`\t<key>Label</key>\n\t<string>${xml(input.label)}</string>`,
		`\t<key>ProgramArguments</key>\n\t<array>\n${args}\n\t</array>`,
		"\t<key>RunAtLoad</key>\n\t<true/>",
		"\t<key>KeepAlive</key>\n\t<true/>",
		"\t<key>ProcessType</key>\n\t<string>Background</string>",
		`\t<key>StandardOutPath</key>\n\t<string>${xml(input.logFile)}</string>`,
		`\t<key>StandardErrorPath</key>\n\t<string>${xml(input.logFile)}</string>`,
		`\t<key>EnvironmentVariables</key>\n\t<dict>${env ? `\n${env}\n\t` : ""}</dict>`,
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

export interface LaunchAgentOptions {
	program: string[];
	logFile: string;
	env: Record<string, string>;
	home?: string;
	uid?: number;
	label?: string;
	/** Runs `launchctl <args>`, returning its exit code. */
	launchctl?: (args: string[]) => Promise<number>;
}

async function runLaunchctl(args: string[]): Promise<number> {
	const child = Bun.spawn(["launchctl", ...args], { stdout: "ignore", stderr: "ignore" });
	return child.exited;
}

export function launchAgentPath(home: string = os.homedir(), label: string = LAUNCHD_LABEL): string {
	return path.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

/** Write the plist and (re)load it into the user's GUI domain. Returns the plist path. */
export async function installLaunchAgent(opts: LaunchAgentOptions): Promise<string> {
	const label = opts.label ?? LAUNCHD_LABEL;
	const file = launchAgentPath(opts.home, label);
	const launchctl = opts.launchctl ?? runLaunchctl;
	const domain = `gui/${opts.uid ?? process.getuid?.() ?? 0}`;
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, launchAgentPlist({ label, program: opts.program, logFile: opts.logFile, env: opts.env }), {
		mode: 0o600,
	});
	await fs.chmod(file, 0o600);
	// A previous version may be loaded; bootout fails harmlessly when it is not.
	await launchctl(["bootout", `${domain}/${label}`]);
	const code = await launchctl(["bootstrap", domain, file]);
	if (code !== 0) throw new Error(`launchctl bootstrap ${file} failed with exit code ${code}`);
	return file;
}

/** Unload and delete the agent. False when it was not installed. */
export async function uninstallLaunchAgent(
	opts: Omit<LaunchAgentOptions, "program" | "logFile" | "env">,
): Promise<boolean> {
	const label = opts.label ?? LAUNCHD_LABEL;
	const file = launchAgentPath(opts.home, label);
	try {
		await fs.access(file);
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
	await (opts.launchctl ?? runLaunchctl)(["bootout", `gui/${opts.uid ?? process.getuid?.() ?? 0}/${label}`]);
	await fs.rm(file, { force: true });
	return true;
}
