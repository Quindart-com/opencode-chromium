/** Popup routes share the same extension document and its connection. */
export const routeTitles = {
  home: "extensionName", profiles: "connectedProfiles", profile: "browserProfile", activity: "activityMemory",
  advancedDecision: "decisionAdvanced", advancedModels: "advancedSearch", deepModels: "deepSearchModels", developer: "developerDetails",
  profileDetails: "connectionDetails", statistics: "moreStatistics",
  connections: "connectionsTitle", setup: "bridgeSetupTitle", settings: "settings", uploads: "fileUploads",
  capture: "captureScreens", find: "findPages", fill: "fillForms", tools: "availableToAgent",
  assistance: "assistanceMemory", maintenance: "maintenance", decision: "decisionAssistance",
  models: "localSearchModels", storage: "storageCleanup", updates: "updates", connection: "connectionHelp",
} as const;

export type PopupRoute = keyof typeof routeTitles;
export type Navigate = (route: PopupRoute) => void;
