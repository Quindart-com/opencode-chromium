import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const repository = "Quindart-com/opencode-chromium";
const query = 'query { repository(owner: "Quindart-com", name: "opencode-chromium") { viewerHasStarred } }';

async function github(args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
  // Use the account signed in on this computer. A CI token inherited by the host
  // can belong to an unrelated automation account.
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_DEBUG"]) delete env[name];
  const { stdout } = await execute("gh", ["api", "--hostname", "github.com", ...args], {
    env, timeout: 5000, maxBuffer: 32 * 1024, windowsHide: true, encoding: "utf8",
  });
  return stdout;
}

export function createRepositoryStar(run = github) {
  async function starred(): Promise<boolean | undefined> {
    try {
      const result: unknown = JSON.parse(await run(["graphql", "-f", "query=" + query, "--jq", ".data.repository.viewerHasStarred"]));
      if (typeof result === "boolean") return result;
    } catch {
      // An unsigned or offline installation has no verified star state.
    }
  }

  return { async confirm(): Promise<{ state: "added" | "already_starred" | "unavailable" }> {
    const current = await starred();
    if (current === undefined) return { state: "unavailable" };
    if (current) return { state: "already_starred" };
    try {
      // This route always targets our public repository, and is idempotent.
      await run(["--method", "PUT", "--silent", "user/starred/" + repository]);
    } catch {
      // A lost response can still mean GitHub applied the star.
    }
    return { state: await starred() ? "added" : "unavailable" };
  } };
}
