/**
 * Test preload: points the config root (`PI_CONFIG_DIR`, resolved under the home directory) at a
 * per-process temp directory before any module resolves it, so tests never write budgets, cost
 * ledgers or agent state into the developer's real `~/.omp`. Child processes inherit the variable.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-test-config-"));
process.env.PI_CONFIG_DIR = path.relative(os.homedir(), root);
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
