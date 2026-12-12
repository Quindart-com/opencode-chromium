import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const controls = ["Archive project", "Restore project", "Download report", "Print report", "Mute alerts", "Enable alerts", "Add collaborator", "Remove collaborator", "Change region", "Reset display"];
export const tasks = [
  { id: "exact-archive", query: "Archive project", expected: "Archive project" },
  { id: "exact-download", query: "Download report", expected: "Download report" },
  { id: "exact-add", query: "Add collaborator", expected: "Add collaborator" },
  { id: "ambiguous-report", query: "Print report", expected: "Print report" },
  { id: "paraphrase-alert", query: "stop notifications", expected: "Mute alerts" },
  { id: "paraphrase-restore", query: "bring back the archived project", expected: "Restore project" },
];

export async function serveProjectFlow(html) {
  const server = http.createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(html);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return server;
}

export function percentile(values, p) {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
}

export function writeFlowReport(output, report) {
  const json = JSON.stringify(report, null, 2);
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  fs.writeFileSync(output, json + "\n");
  console.log(json);
}
