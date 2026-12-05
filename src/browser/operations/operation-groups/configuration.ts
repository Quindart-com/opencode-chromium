import { z } from "zod";
import { ProfileSelectionError } from "../../../core/profiles.ts";
import { environmentSchema } from "../../../core/registry.ts";
import { record } from "../../../shared/values.ts";
import { browserRequest } from "../../client.ts";
import { defineBrowserOperation,type BrowserOperationDependencies as Dependencies } from "../../operation-definition.ts";

export function createConfigurationOperations(dependencies: Dependencies) {
  const { usedProfilesBySession, sessionKey, sessionParams, targetProfileIdsForSession, extensionRequest, clearSessionCache, stringify, environmentController, applyEnvironment, resetEnvironment } = dependencies;
  return {
      browser_configure: defineBrowserOperation({
        description: "Apply persistent emulation, network, and initialization overrides to a controlled tab.",
        args: {
          tabId: z.number().int().positive(),
          environment: environmentSchema.extend({
            reset: environmentSchema.shape.reset.describe("Clear all applied overrides instead of applying new ones."),
          }),
        },
        async execute(args, context) {
          const environment = args.environment ?? {};
          await extensionRequest(context, "getTab", { tabId: args.tabId });
          if (environment.reset === true) await resetEnvironment(context, args.tabId);
          else await applyEnvironment(context, args.tabId, environment);
          return stringify({ configured: true, tabId: args.tabId, reset: environment.reset === true });
        },
      }),

browser_finalize: defineBrowserOperation({
        description: "Return tabs open for user review. Preserve pre-existing groups and keep ownership only for explicit handoffs.",
        args: {
          keep: z.array(
            z.union([
              z.number().int().positive(),
              z.object({
                tabId: z.number().int().positive(),
                status: z.enum(["handoff", "deliverable"]).default("deliverable"),
                profileId: z.string().optional(),
              }),
            ]),
          ).default([]),
          blockedTabs: z.array(z.object({ tabId: z.number().int().positive(), profileId: z.string().nullable(), reason: z.string() })).default([]),
        },
        async execute(args, context) {
          const profileIds = await targetProfileIdsForSession(context);
          const keep: { tabId: number; status: "handoff" | "deliverable"; profileId?: string }[] = args.keep.map((item) => (typeof item === "number" ? { tabId: item, status: "deliverable" as const } : item));
          const profiles = profileIds.map((profileId: string) => ({ profileId }));
          if (profileIds.length > 1 && keep.some((item) => !item.profileId)) {
            throw new ProfileSelectionError("PROFILE_SELECTION_REQUIRED", "Several profiles were used. Include profileId on each keep item or supply profile for the unqualified keep items.", profiles);
          }
          if (keep.some(item => item.profileId && !profileIds.includes(item.profileId))) {
            throw new ProfileSelectionError("PROFILE_SELECTION_REQUIRED", "A keep item names a profile outside this session. Choose one of the session's profiles.", profiles);
          }

          const results: Record<string, unknown> = {};
          await Promise.all(profileIds.map(async (profileId: string) => {
            const profileKeep = keep
              .filter((item) => !item.profileId || item.profileId === profileId)
              .map(({ tabId, status }) => ({ tabId, status }));
            const blockedTabs = args.blockedTabs.filter(tab => !tab.profileId || tab.profileId === profileId);
            try { results[profileId] = await browserRequest("finalizeTabs", sessionParams(context, { profile_id: profileId, keep: profileKeep, blockedTabs }), { profileId }); }
            catch (error) { results[profileId] = { partial: true, error: error instanceof Error ? error.message : String(error) }; }
            if (!record(results[profileId]).partial) {
              clearSessionCache(context, profileId);
              environmentController.forgetSession(`${sessionKey(context)}:${profileId}:`);
            }
          }));
          const partial = Object.values(results).some(value => record(value).partial === true);
          if (!partial) {
            const handedOff = profileIds.filter((profileId: string) => {
              const tabs = record(results[profileId]).tabs;
              return Array.isArray(tabs) && tabs.some(tab => record(tab).status === "kept");
            });
            if (handedOff.length) usedProfilesBySession.set(sessionKey(context), new Set(handedOff));
            else usedProfilesBySession.delete(sessionKey(context));
          }
          return stringify({ partial, profiles: results });
        },
      }),
  };
}
