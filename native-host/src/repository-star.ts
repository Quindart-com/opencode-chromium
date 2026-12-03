import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const execute = promisify(execFile);
const repository = "Quindart-com/opencode-chromium";
const query = 'query { viewer { login } repository(owner: "Quindart-com", name: "opencode-chromium") { viewerHasStarred } }';
const response = z.object({ data: z.object({
  viewer: z.object({ login: z.string().min(1).max(100) }),
  repository: z.object({ viewerHasStarred: z.boolean() }),
}) });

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

type StarState = { state: "starred" | "unstarred"; account: string } | { state: "unavailable" };

export function createRepositoryStar(run = github) {
  async function status(): Promise<StarState> {
    try {
      const result = response.parse(JSON.parse(await run(["graphql", "-f", "query=" + query])));
      return { state: result.data.repository.viewerHasStarred ? "starred" : "unstarred", account: result.data.viewer.login };
    } catch {
      // An unsigned or offline installation has no verified star state.
      return { state: "unavailable" };
    }
  }

  async function add(account: unknown) {
    const current = await status();
    if (current.state !== "unstarred" || current.account !== account) return current;
    try {
      // This route always targets our public repository, and is idempotent.
      await run(["--method", "PUT", "--silent", "user/starred/" + repository]);
    } catch {
      // A lost response can still mean GitHub applied the star.
    }
    return status();
  }

  return { status, add };
}
