// Die Nutzungsgrenzen der Server-KI auf einem gehosteten Server (T-584). Nur Anteile und
// Zeitpunkte, nie Beträge. Eine Ablehnung setzt sich aus ihrem Grund, dem Zeitpunkt und dem
// Hinweis auf die KI im Browser zusammen.
export const assistantUsage = {
  assistantUsageLine: "Heute {day}\u00a0% · diesen Monat {month}\u00a0% genutzt",
  assistantUsageLineHint: "Dein Kontingent für die Server-KI",
  assistantUsageNoticeDay:
    "Du hast heute schon {percent}\u00a0% deines Kontingents für die Server-KI genutzt. Es beginnt am {time} neu.",
  assistantUsageNoticeMonth:
    "Du hast diesen Monat schon {percent}\u00a0% deines Kontingents für die Server-KI genutzt. Es beginnt am {time} neu.",
  assistantUsageQuota: "Dein Kontingent für die Server-KI ist aufgebraucht.",
  assistantUsageBudget:
    "Die Server-KI hat auf diesem Server ihr Budget für diesen Monat aufgebraucht.",
  assistantUsageBlocked:
    "Dein Konto ist für die Server-KI gesperrt. Wende dich an den Betreiber dieses Servers.",
  assistantUsageUnavailable:
    "Die Server-KI steht gerade nicht zur Verfügung, weil ihre Nutzungsgrenzen nicht gelesen werden können. Versuche es später noch einmal.",
  assistantUsageResetAt: "Am {time} steht sie dir wieder zur Verfügung.",
  assistantUsageBrowserUnaffected: "Die KI im Browser ist davon nicht betroffen.",
};
