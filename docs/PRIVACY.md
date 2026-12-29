# Privacy Policy

**Effective date:** December 30, 2026

opencode-chromium is a local browser-automation bridge. It lets an AI coding
assistant (OpenCode, Codex, or another MCP client) control a browser on your own
machine through a locally installed native host. The extension stores its
settings in browser storage and keeps a user-visible profile label so you can
choose which browser profile a tool call should use.

The extension and native host always collect anonymous, aggregated diagnostics
and send them through Cloudflare to Google Analytics. They cover tool outcomes,
error and timing categories, release/browser/OS family, and feature enablement;
no browsing content, URLs, profile identifiers, credentials, or persistent
analytics identifiers are sent. Diagnostics are not configurable in Settings or
the CLI. Other network requests happen only for the features described below,
public model downloads you start, and update checks.

## Optional cloud decision assistance

Cloud decision assistance is off by default. If you enable a provider and supply
your own API key, the native host sends bounded search or replay intent and
candidate descriptions to the provider you selected (selected from TypeSafe,
OpenRouter, or OpenAI). Page text may contain personal information.

Screenshot sharing is a separate opt-in setting. When enabled for Jev or OpenAI
Luna, one compressed screenshot of the controlled tab may be sent to the selected
cloud provider after an unsure text decision. Screenshots may contain personal
information. For local OneJev, an opted-in screenshot is processed locally and
is not sent to a service.

Saved provider keys live in private native-host state. Windows protects them with
the current user's DPAPI identity; macOS and Linux use an owner-only file. Keys
are never stored in extension storage or returned to your agent.

## Optional local OneJev

The local OneJev decision model is optional and off by default. When enabled, it
runs on your CPU using an existing local model installation. Search intent,
candidate descriptions, and any opted-in screenshots are processed locally and
are not sent to a service. The native host does not download the model for this
feature.

## Optional Site APIs

Site APIs is off by default. Turning on Action Memory alone does not enable it.
When you enable Site APIs, the host may send the active public HTTPS hostname to
the site registry to check availability, submit validated API definition names
and selectors for review, and share a site with a read category or coarse usage
count while Action Memory is recording. Full URLs, page values,
cookies, credentials, and typed text are not part of those registry requests.
The registry keeps a short-lived receipt for pending submissions and uses random
per-profile keys for signing.

You can turn Site APIs and Action Memory off in Settings. Disabling Site APIs
stops new submissions and shared reads. Public data reads go directly from the
controlled browser tab to the site without cookies or referrer, so the site sees
the same connection information as a normal visit.

## Local data and model downloads

Search history, screenshots, artifacts, and Action Memory records are stored
locally on your machine and delivered to your connected agent when a tool call
requests them. Your agent or model provider may receive that content under its
own privacy policy.

Semantic search downloads a standard Hugging Face model to a local cache
directory that you can inspect or delete from the extension popup. The model
distributor receives normal connection information during a download.

## Action Memory

Action Memory is opt-in and stores a local SQLite record of structured action
signatures: action names, hostnames, short bounded element labels, outcomes, and
timestamps. It does not store page text, typed values, passwords, clipboard
contents, screenshots, file paths, or full URLs. The database is not encrypted;
remove it at any time from Action Memory settings or with `memory delete --yes`.
See [Action Memory](action-memory.md) for details.

## Updates

Published runtimes can check npm for matching releases and stage updates in the
background. Automatic updates can be disabled under Settings → Updates. Update
checks and downloads disclose normal connection information to the package
registry, but do not include browser content or decision credentials.

## Permissions

- `tabs`, `tabGroups`, `history`, `storage`: read and manage the parts of the
  browser that a tool call explicitly asks to work with.
- `scripting`, `<all_urls>`, `debugger`: inspect page structure, run input
  automation, and capture what the agent needs to see. Pages are only touched
  when a tool call asks for it.
- `nativeMessaging`, `alarms`: communicate with the locally installed native
  host and keep the background worker responsive during active sessions.

`debugger` and `tabGroups` are requested only by the Chromium extension. Firefox
and LibreWolf use a locally enabled Remote Agent through WebDriver BiDi for
browser-level automation. OpenCode Browser does not save screenshots, page
extracts, or Action Memory records from Firefox private windows.

## Children

This extension is not directed to children and does not knowingly collect
children's personal information.

## Changes

If this policy changes, the updated version will be published at this URL.

## Contact

Questions or issues: [open an issue](https://github.com/Quindart-com/opencode-chromium/issues).
