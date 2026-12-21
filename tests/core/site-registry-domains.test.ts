import { expect, test } from "bun:test";
import { communitySite } from "../../src/site-registry/catalog.ts";

test("community registry keeps the exact public app hostname", () => {
  for (const host of ["tasks.google.com", "work.items.service.co.uk", "12345.projects.example.net", "example.org"]) {
    expect(communitySite.parse(host)).toBe(host);
  }
});

test("community registry rejects local hosts and input containing credentials or page data", () => {
  for (const value of [
    "localhost", "tasks.localhost", "tasks.local", "account.lan", "calendar.internal", "portal.home.arpa",
    "services.corp", "hidden.onion", "projects.test", "127.0.0.1", "192.168.1.1", "[::1]",
    "https://tasks.google.com", "owner:password@tasks.google.com", "tasks.google.com:8443",
    "tasks.google.com/u/0", "tasks.google.com?token=fixture", "tasks.google.com#tasks", "tasks.google.com\n", "xn--abc.example.com",
  ]) {
    expect(communitySite.safeParse(value).success).toBe(false);
  }
});
