/** Status lines shown under a reply while it is being written. */
export const STATUS = {
  checkingHistory: "Checking past chats",
  compacting: "Summarizing earlier messages",
  searchingWeb: "Searching the web",
  searchFailed: "A search failed, continuing with what is available",
  usingTool: (toolName: string) => `Using ${toolName.split("__")[0]}`,
} as const;
