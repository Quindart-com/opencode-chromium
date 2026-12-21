// Keep full URLs, credentials and arbitrary user text out of Site API requests and prompts.
export function siteApiHostname(input: string) {
  try {
    const url = new URL(input.includes("://") ? input : "https://" + input);
    const host = url.hostname;
    if (url.protocol !== "https:" || url.username || url.password || url.port || host.length > 120 ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(host) ||
        host.split(".").some(label => label.startsWith("xn--")) ||
        /\.(?:localhost|local|internal|lan|invalid|home|corp|private|intranet|onion|arpa|alt|localdomain|test)$/.test(host)) return "";
    return host;
  } catch { return ""; }
}
