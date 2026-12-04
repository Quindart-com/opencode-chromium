import { expect, test } from "bun:test";
import { createRepositoryStar } from "../../native-host/src/repository-star.ts";

function fixture(starred = false, readOnly = false) {
  const writes: string[][] = [];
  const service = createRepositoryStar(async args => {
    if (args[0] === "graphql") return JSON.stringify(starred);
    writes.push(args);
    if (readOnly) throw new Error("Write permission denied");
    starred = true;
    return "";
  });
  return { service, writes };
}

test("a confirmation adds one star and distinguishes an existing star", async () => {
  const { service, writes } = fixture();
  expect(writes).toBeEmpty();
  expect(await service.confirm()).toEqual({ state: "added" });
  expect(await service.confirm()).toEqual({ state: "already_starred" });
  expect(writes).toEqual([["--method", "PUT", "--silent", "user/starred/Quindart-com/opencode-chromium"]]);
});

test("a signed-out or unreachable CLI has unknown status, and rejected writes never report success", async () => {
  const unavailable = createRepositoryStar(async () => { throw new Error("offline"); });
  expect(await unavailable.confirm()).toEqual({ state: "unavailable" });
  const { service } = fixture(false, true);
  expect(await service.confirm()).toEqual({ state: "unavailable" });
});
