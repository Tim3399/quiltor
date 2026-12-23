// The server AI's usage limits on a hosted server (T-584). Shares and times only, never amounts.
// A refusal is put together from its reason, the reset time and the note on the AI in the browser.
export const assistantUsage = {
  assistantUsageLine: "{day}% today · {month}% this month used",
  assistantUsageLineHint: "Your allowance for the server AI",
  assistantUsageNoticeDay:
    "You have used {percent}% of your server AI allowance today. It starts again on {time}.",
  assistantUsageNoticeMonth:
    "You have used {percent}% of your server AI allowance this month. It starts again on {time}.",
  assistantUsageQuota: "Your allowance for the server AI is used up.",
  assistantUsageBudget: "The server AI has used up its budget on this server for this month.",
  assistantUsageBlocked:
    "Your account is blocked from the server AI. Contact the operator of this server.",
  assistantUsageUnavailable:
    "The server AI is not available right now because its usage limits cannot be read. Try again later.",
  assistantUsageResetAt: "It is available to you again on {time}.",
  assistantUsageBrowserUnaffected: "The AI in the browser is not affected.",
};
