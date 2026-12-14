# Privacy Policy

**Effective date:** November 30, 2026

Extension updates can open the public release-notes page on GitHub Pages. This can be disabled in the setup guide. Published managed runtimes can download matching releases and dependencies from npm in the background and activate after all browser sessions finish; automatic updates can be disabled under Settings → Updates. These requests disclose normal connection information to the hosting service, but do not include browser content, profile identifiers or decision credentials. Coordination records stay local and contain process identities, opaque session/profile identifiers, activity counts and release versions; they contain no browser content or tool arguments.

This privacy policy applies to the **OpenCode Browser Plugin** extensions for
Chromium-based browsers (Chrome, Edge, Brave, Chromium) and Firefox-based browsers
(Firefox, LibreWolf), published by Quindart as part of `opencode-chromium`.

## In short

opencode-chromium is a local browser-automation bridge. It lets an AI coding
assistant (OpenCode, Codex, MCP clients) drive the browser on **your own machine**.
Cloud decision assistance is off by default. The extension communicates with a
local native host. If you explicitly enable a decision provider,
the native host sends bounded search/replay intent and candidate descriptions to
the service you selected. Page text may contain personal information.
If you separately enable screenshot sharing for Jev or OpenAI Luna, an ambiguous visual
decision may also send one bounded, compressed screenshot of the controlled tab
to your selected service (OpenRouter or TypeSafe). Screenshots may contain personal information. Screenshot sharing
is off by default; Jev uses images only after an unsure text decision, and ordinary exact matches do not trigger
decision screenshots. You can turn off cloud assistance or screenshot sharing
in Settings.

## Shared site reads and task patterns

**Site APIs** is off by default. Turning on Action Memory by itself leaves it
off. Turn on Site APIs in Settings to show Generate APIs and enable public reads
and contributions for the current browser profile and registry.

- **Local operations.** Copying a prompt stays local. It includes the exact extension profile ID,
  selected hostname and matching active tab ID. Local discovery and calls with
  `localOnly:true` and local saves do not contact the catalog. Turning off Site APIs
  removes saved drafts. Page reads may return signed-in content to the agent.

- **Community recipes.** Shared discovery and calls send the hostname to Convex.
  Enabling Site APIs authorizes the agent to submit verified definitions automatically.
  Publication includes the hostname, names built from a fixed word list, and
  selectors made of the site's own tags, classes, roles and test IDs, or a legacy
  field mapping. Selectors with numeric or random-looking IDs or account-style
  classes are refused. The host also compares unfamiliar selector words with links
  and text on the page and refuses a match. That comparison stays on your device.
  Use local-only generation for a private hostname. The current mapping is public
  until replaced or revoked. Opting out stops future
  sharing. It does not retract a published mapping. The registry keeps a hash of the
  publishing profile's pseudonymous identity with each mapping so that profile can
  update it. The hash differs for every site. A pending replacement records
  a pseudonymous signing identity and can be confirmed for 24 hours. A page read
  can return visible signed-in content to the connected agent. Page values, full
  URLs, cookies and executable code are excluded from the recipe.

- **Contributions.** While Action Memory is recording, the host shares the site
  and either the read category or a coarse usage count for successful agent reads
  on supported public routes. This helps prioritize and improve shared site reads.
  Contributions exclude full URLs, resource IDs, package names, page text and
  credentials. Contribution records expire within about two weeks. Turning Site APIs off
  stops sharing and shared reads immediately. If offline, the native host keeps
  a signed withdrawal pending and retries at the original registry while the
  contribution is within its retention window. Changing the registry origin
  retires its grants when the host detects the change. Updates preserve
  opt-outs. Grants from older pilot builds require a fresh choice in Settings.
- **Shared reads.** The local runtime asks the Convex registry for verified
  recipes by hostname and caches them for up to one minute. The runtime
  uses the controlled tab to select the resource and requests public JSON
  directly from the provider without cookies or referrer. The provider sees
  the resource identifier and connection information such as your IP address.
  The registry receives no resource identifier or result from this read.
  Agents can also request a ranked generation job and send a proposal using the operation IDs,
  fields and aliases offered by the registry. The registry validates the proposal
  against independent public resources. For supported npm packages, the host
  checks the field and reader revision with the registry, then requests the
  package directly from npm.

For proposals, the registry keeps a private receipt for up to two weeks with
the submitting browser profile's pseudonymous signing identity, submission time,
and verification result. Shared catalogs omit this information. The local
runtime saves a pending proposal so it can resume after a disconnect. Disabling
sharing clears the local queue and stops new submissions. A proposal the
registry already received can finish verification under the existing receipt.

Each contribution carries the reporting week. The host uses a different
pseudonymous signing key for each site, grant and week. Shared reads use a
profile key. Both carry a timestamp, nonce and signature. The registry uses
these fields to verify and deduplicate requests. Each service you contact
receives connection information such as your IP address.

## What the extension does

- The extension receives tool calls from a locally running native messaging host
  (`com.opencode.browser.plugin`) and executes them in your copy of the browser.
- It can create and control tabs, read pages, download files, run searches
  against your browsing history, and deliver click, type, scroll, drag, and
  screenshot automation on your behalf.
- It keeps a small, user-visible "profile label" (for example `work` or `staging`)
  in `chrome.storage.local` so you can choose which open browser profile a tool
  call should use. You can clear it at any time from the extension popup.

## Content boundaries

Snapshot and pixel-diff baselines are temporary local artifacts. Saved screenshots
and page extracts in the runtime's artifact store are encrypted at rest. When requested,
their page text or images are delivered to your connected agent, whose model
provider may receive that content. The setup guide is bundled locally; it has
no analytics. Help and release-note links open GitHub only when you select them.

- **Local extension communication.** The extension
  talks to a native messaging host installed on your computer over the
  browser's native messaging channel. The native host calls TypeSafe or
  OpenRouter only after you enable a provider with the disclosed context sharing.
  Requests never silently switch providers. Browser content is not sent to Quindart.
- **Local models, local data.** Optional semantic page search downloads a model
  bundle (a standard Hugging Face transformer) to a local cache directory you
  can inspect and delete from the extension popup. Local semantic inference
  happens in the native host. Model downloads contact the model distributor.
- **Anonymous diagnostics.** Diagnostics are on by default. The native host sends bounded, aggregated
  tool outcomes, allowlisted error codes, coarse timing, retry/recovery and memory reuse
  categories, release, browser family/version and OS family through Cloudflare to
  Google Analytics 4. Counters also cover host starts, possible unclean exits,
  extension installs and updates, tool and observation-mode usage, local embedding
  enablement and allowlisted model families, inference batch-size and latency ranges,
  and coarse failure codes. They include decision model family and route, text or
  image mode, outcome and latency, and ranges for batch totals of provider-reported
  input tokens and cost when present. They include Action Memory enablement and
  replay-size ranges, site-registry consent state, catalog hits, misses and reads, and
  counts of saved page operation use and agent tab reuse.
  Disable this in **Settings → Anonymous diagnostics** at any time. This applies to
  existing installations as well as new ones. Firefox also respects its optional
  technical-data permission. No browsing content, URLs/domains, profile identifiers,
  credentials, raw error text, stacks or persistent analytics identifiers are sent.
  Counters stay in memory until sent or discarded; disabling clears pending counters.
  A local running marker can report a possible crash, forced termination, or shutdown
  as an unclean exit on the next start. Each batch uses a fresh random analytics client
  ID. The Cloudflare zone controls forwarding and consent. Network services receive normal
  connection metadata. We exclude IP addresses from the diagnostics payload and do not
  store them in diagnostics. Cloudflare can derive country and first-level region from
  the connection for analytics. The direct collector forwards those codes and excludes
  the source IP, city, coordinates and raw browser user-agent string. Diagnostics are used
  to measure use and improve the product and its reliability.
  See [diagnostics](telemetry.md) for the fields, exclusions, environment opt-out and
  delivery limits.
- **No extension account.** Provider accounts and their data-handling
  policies apply separately when you enable cloud assistance. Keys can be supplied
  in Settings or the native host environment. Saved keys stay in private native-host
  state (DPAPI encrypted on Windows; owner-only files on macOS/Linux), never extension
  storage or agent responses. Local usage records retain timings and reported
  tokens/cost, without browsing context. Connection tests send synthetic data only.
- **No device identification.** The plugin, extension, and native host never
  read machine IDs, hostnames, usernames, MAC addresses, hardware serials, or
  install IDs, and never compute device fingerprints. The only persistent
  identifiers are a random per-profile UUID generated locally for routing
  requests to the browser profile you selected and, when the shared site
  features above are in use, their random registry keys. Profile IDs and labels can
  appear in agent tool responses or copied profile selectors; your connected
  agent or harness handles those responses under its own data policy. The
  routing ID is not used as a device fingerprint or silently sent to a decision
  provider as a device identifier.
  The extension popup shows this identifier **masked** by default (first and
  last four characters only); the full value is revealed or copied only through
  an explicit "Developer details" action. Cache locations are shown as "Local
  model cache"; the raw path is only ever copied on explicit request, never
  rendered. Behavioral privacy tests verify these
  guarantees, and store-listing images are generated from deterministic demo
  fixtures rather than live popups.
- **Controlled download observations.** Bounded in-memory download events are
  captured only when the browser attributes a download to a session's controlled
  tab. Unrelated downloads are ignored, and sessions can read or clear only
  their own events. Observed URLs omit credentials, query strings, and fragments;
  filenames contain only the basename, without local directory paths. Download
  observations are returned through agent tool calls and are not broadcast to
  other connected clients. The extension does not request the browser's global
  `downloads` permission.

## Action Memory

The opt-in **Action Memory** feature (off by default) stores a structured,
vector-searchable record of agent browser actions in a local SQLite database.
By design it contains **no page content**: no URLs, window titles, typed
text, form values, keystrokes, clipboard contents, screenshots, file paths, or
accessibility trees — only action names, hostnames, bounded element labels
(≤ 64 characters, passed through a privacy normalizer that strips email
addresses, UUIDs, long account-like numbers, URL query strings, tokens, and
filesystem paths), outcomes, and timestamps. Steps that need a value or URL at
replay time are stored as flags only; the value always comes from the live
agent request and is never persisted. Search queries are embedded for the
lookup and never stored; searchable chain text is generated purely from the
privacy-safe structured fields. The database is not encrypted; the record is
a what/where/result log, not a transcript. Delete (`memory delete --yes`) permanently removes the
database. Confirmed actions are never auto-purged; stale failed lessons are
cleaned up automatically per the quota and purge settings shown in the Action
Memory dashboard (extension popup → Action Memory).

## GitHub star button

When you select **Star on GitHub**, the local native host uses your signed-in
GitHub CLI to check whether the account has starred this public repository and
adds a star if needed. GitHub controls the visibility of your stars. Your
GitHub credentials stay with the CLI. The extension saves a confirmation flag
in local extension storage so it can hide the button on later visits.
This feature sends no browsing history and its results are excluded from
plugin diagnostics.

## Permissions and why they exist

The extension requests the permissions it needs to operate as a general-purpose
automation bridge:

- `tabs`, `tabGroups`, `history`, `storage`: read and manage the
  parts of the browser you explicitly ask an agent to work with.
- `scripting`, `<all_urls>`, `debugger`: inspect page structure, run input
  automation, and capture what the agent needs to see. Pages are only touched
  when a tool call from a session you started asks for it.
- `nativeMessaging`, `alarms`: communicate with the locally installed native
  host and keep the service worker responsive during active sessions.

`debugger` and `tabGroups` are requested only by the Chromium extension. Firefox
and LibreWolf instead use a locally enabled Remote Agent through WebDriver BiDi
for browser-level automation. OpenCode Browser does not save screenshots, page
extracts, or Action Memory records from Firefox private windows. The plugin
accepts only a loopback connection;
other local programs can also access an enabled Remote Agent. Fully exit and
relaunch the browser without the debugging flag to disable that listener. See
[Firefox setup](firefox.md) for launch instructions and connection checks.

You grant or deny these permissions at load time, and you can remove the
extension at any time.

## Children

This extension is not directed to children. Anonymous technical diagnostics are
described above; it does not intentionally collect children's personal information.

## Changes

If this policy changes, the updated version will be published at this URL and
the extension's store listing will note the change before it takes effect.

## Contact

Questions about this policy?

Email: **contact@quindart.com**<br>
Website: [quindart.com](https://quindart.com)<br>
Publisher: Quindart — 2/F, Tower 1, Tern Centre, 237 Queen's Road Central,
Sheung Wan, Hong Kong
