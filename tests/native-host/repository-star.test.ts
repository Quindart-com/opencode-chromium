import { expect, test } from "bun:test";
import { createRepositoryStar } from "../../native-host/src/repository-star.ts";

function fixture(account = "reader", starred = false, readOnly = false) {
  const writes: string[][] = [];
  const service = createRepositoryStar(async args => {
    if (args[0] === "graphql") return JSON.stringify({ data: { viewer: { login: account }, repository: { viewerHasStarred: starred } } });
    writes.push(args);
    if (readOnly) throw new Error("Write permission denied");
    starred = true;
    return "";
  });
  return { service, writes };
}

test("a popup check is read-only and adding a star requires the displayed account", async () => {
  const { service, writes } = fixture();
  expect(await service.status()).toEqual({ state: "unstarred", account: "reader" });
  expect(await service.add("stale-account")).toEqual({ state: "unstarred", account: "reader" });
  expect(writes).toBeEmpty();
  expect(await service.add("reader")).toEqual({ state: "starred", account: "reader" });
  expect(await service.add("reader")).toEqual({ state: "starred", account: "reader" });
  expect(writes).toEqual([["--method", "PUT", "--silent", "user/starred/Quindart-com/opencode-chromium"]]);
});

test("a signed-out or unreachable CLI has unknown status, and rejected writes never report success", async () => {
  const unavailable = createRepositoryStar(async () => { throw new Error("offline"); });
  expect(await unavailable.status()).toEqual({ state: "unavailable" });
  expect(await unavailable.add("reader")).toEqual({ state: "unavailable" });
  const { service } = fixture("reader", false, true);
  expect(await service.add("reader")).toEqual({ state: "unstarred", account: "reader" });
});
