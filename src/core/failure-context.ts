import { authorizationForError } from "../shared/authorization.ts";
import { record } from "../shared/values.ts";
import { classifyError,errorFlags,errorRecoveryFields,hideValidationReason } from "./errors.ts";

// A failure has to say what went wrong and what to try next, and little else:
// the code, a bounded message, and one actionable hint. Provider messages can be
// arbitrarily long, and the model pays for every character of them on every
// retry, so the message is clipped here rather than at each call site.

export const FAILURE_MESSAGE_LIMIT = 240;

const FAILURE_HINTS: Record<string, string> = {
  VIEWPORT_UNAVAILABLE: "Show the tab in its browser window, finish any welcome screen, and read it again. To read an element in the background, use inspect with a selector.",
  DIALOG_OPEN: "Read events and handle the native dialog before continuing.",
  TAB_UNHEALTHY: "Read session health and events; wait for the previous command to finish before retrying.",
  FRAME_NOT_FOUND: "Discover frames again and use a current frameId.",
  FRAME_TARGET_REQUIRED: "Discover frames with frames.list and pass target.frameId.",
  INVALID_REQUEST: "Check the step arguments with the selected profile and tab, then retry once.",
  STALE_TARGET: "Re-read the page and use a fresh nodeId, selector, or coordinates.",
  SITE_PRIVATE_DEFINITION: "Use common names and site selectors. Remove account names, IDs and page values, then run site.test again.",
  SITE_PRIVATE_HOST: "Site APIs require a public HTTPS hostname. Use ordinary browser tools on this page.",
  SITE_PAGE_CHANGED: "Check the current view. Use site.discover and site.test to repair stale selectors, or site.design for legacy fields.",
  SITE_OPERATION_MISSING: "Use site.discover to see operations available on the current page.",
  DEBUGGER_DETACHED: "Check the selected profile and session. The browser disconnected the debugger. Stop if the user cancelled it.",
  SITE_STALE_REVISION: "Use site.discover with inspect:true to refresh the mapping, then validate the operation again.",
  SITE_UPDATE_PENDING: "A draft awaits maintainer review. Existing approved operations remain available.",
  SITE_WRITE_APPROVAL_REQUIRED: "Use browser_run with one site.call for the concrete edit plan and follow the approval prompt.",
  SITE_WRITE_IN_PROGRESS: "Wait for the current edit batch. Verify uncertain results on the page before retrying.",
  SITE_PROVIDER_THROTTLED: "Wait for the provider's retry time before requesting another public read.",
  TIMEOUT: "The browser did not answer in time. Check health and dialogs; the action may have run.",
  BROWSER_OPERATION_FAILED: "Re-read the page before retrying; do not repeat the same step unchanged.",
  APPROVAL_REQUIRED: "Ask Approve / Disapprove with the harness question tool; approval resumes with only approvalToken.",
  UPLOAD_CONFIRMATION_REQUIRED: "Ask the user Approve / Disapprove with the harness question tool, then resume the original upload approval flow.",
  UPLOAD_NOT_AUTHORIZED: "Ask the user whether to approve this upload. Resume its original authorization flow only after approval.",
  UPLOAD_USER_DECLINED: "The user declined the upload. Keep the prepared files and wait for a new user instruction.",
  NO_BROWSER_PROFILE: "Ask the user to enable OpenCode Browser in the intended profile and choose Retry in the popup if the bridge is disconnected.",
  PROFILE_DISCONNECTED: "Ask the user to open the previously selected browser profile and choose Retry in the OpenCode Browser popup.",
  PROFILE_SELECTION_REQUIRED: "Ask which connected profile to use and pass its profileId. Qualify keep items by profileId when several profiles were used.",
  PROFILE_LABEL_AMBIGUOUS: "Use an exact profileId from the returned profiles.",
  TAB_ALREADY_OWNED: "Wait for the owning session to release the tab or for the controller to reconcile it.",
  TAB_OWNERSHIP_BUSY: "Wait for pending work to finish, then list the eligible tabs again.",
  TAB_CLAIM_RESTRICTED: "Choose an eligible tab returned by browser_session with scope user.",
  TAB_CLAIM_CHANGED: "Discover the tab again and request a fresh approval for its current location.",
  TAB_CLAIM_APPROVAL_INVALID: "Request a fresh approval in the profile and session that will claim the tab.",
  UNSUPPORTED_ACTION: "Use one of the actions listed in the tool description.",
  TAB_NOT_FOUND: "List tabs and choose an existing tabId.",
};

// Page and provider errors arrive with stack frames and newlines that the model
// cannot use. Keep the first line of the message and collapse the rest.
function condense(value: unknown) {
  return (String(value ?? "").split(/\n\s*at\s/)[0] ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(value: unknown, limit: number) {
  const text = condense(value);
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

const terminalCodes = new Set(["URL_POLICY_BLOCKED", "TAB_NOT_OWNED", "TAB_ALREADY_OWNED", "TAB_CLAIM_RESTRICTED",
  "BROWSER_HOST_ACCESS_DENIED", "ACCESS_DENIED", "CHALLENGE_REQUIRED", "PAGE_PROTECTION_SUSPECTED",
  "SITE_RESOURCE_MISMATCH", "SITE_HANDLE_MISMATCH", "SITE_PROVIDER_THROTTLED", "THROTTLED", "PROVIDER_THROTTLED"]);

export function stopsBrowserChain(error: unknown) {
  const fields = record(error);
  return [401, 403, 429].includes(Number(fields.status)) || terminalCodes.has(String(fields.code ?? fields.message).toUpperCase()) ||
    Boolean(authorizationForError(String(fields.code ?? "")));
}

export function failureHint(code: string) {
  return FAILURE_HINTS[code] ?? FAILURE_HINTS.BROWSER_OPERATION_FAILED;
}

// Re-reading the page costs a round trip and a slice of the model's context, so
// it is only worth it when the action may have changed something the agent
// cannot see: an uncertain outcome, a mutating action, and a named target. A
// step rejected before it ran gets nothing.
export function shouldReobservePage({ uncertain, readOnly, hasTarget }: { uncertain?: boolean; readOnly?: boolean; hasTarget?: boolean } = {}) {
  return uncertain === true && readOnly !== true && hasTarget === true;
}

export function errorDetails(error: unknown) {
  const fields = record(error);
  const { code, message, interrupted } = classifyError(error, fields,
    /disconnect|closed target|(?:session|connection|socket|host).+(?:closed|ended)|websocket/i);
  const authorization = authorizationForError(code);
  return hideValidationReason({
    code,
    message: clip(message, FAILURE_MESSAGE_LIMIT),
    hint: fields.recovery ? "Read recovery results from the automatic CLI doctor. If unhealthy, run opencode-chromium doctor --repair-runtime --json and repair the reported layer; inspect uncertain actions before retrying." : failureHint(code),
    ...errorFlags(fields, interrupted),
    ...(authorization ? { authorization } : {}),
    ...errorRecoveryFields(fields),
  });
}
