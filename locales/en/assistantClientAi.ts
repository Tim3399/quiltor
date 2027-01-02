// Choosing the assistant's AI engine (T-61). Part 7 holds the in-browser AI's texts, T-264 adds the own key's.
export const assistantClientAi = {
  assistantEngineLabel: "AI engine",
  assistantEngineServer: "Server AI",
  // Without an identity the server model computes on the author's own computer (T-275).
  assistantEngineLocal: "On this computer",
  assistantEngineServerLocked: "The server AI is only available with premium access.",
  assistantEngineBrowser: "In the browser",
  assistantEngineNone: "No AI available",
  assistantEngineChecking: "Still checking whether this browser can run the AI.",
  assistantPreparing: "Preparing the model",
  assistantNextStep: "Next step",
  assistantEngineBrowserUnsupported:
    "The AI in the browser needs WebGPU, which this browser does not offer. A current browser with WebGPU on a device with a graphics chip can run it.",
  assistantEngineNeedsHttps:
    "The AI in the browser needs a connection over https. Open Quiltor over https, and a browser with WebGPU can run it.",
  assistantEngineBrowserTooLittleMemory:
    "The AI in the browser does not have enough memory on this device. It can run on a computer with more memory.",
  assistantEngineBrowserGpuTooLimited:
    "The AI in the browser needs more graphics capabilities than this browser provides. It can run in another current browser on this device.",
  assistantEngineOwnKey: "Own key",
  errorAssistantClientJobRunning:
    "A job on your own AI is already running, perhaps in another tab or browser. If that is closed, the job ends by itself after a few minutes.",
  assistantJobOtherSession:
    "This job was started in another session and cannot go on here. Cancel it and start it again.",
  assistantJobRestartedTooOften:
    "This request was restarted too often. Quiltor no longer works on it here. Cancel it and ask again.",
  errorAssistantClientAiDisabled: "On this server the assistant can only use the server AI.",
  assistantEngineErrorModelNotLoaded:
    "The model for the AI in the browser is not on this device yet. Download it first under “AI in the browser” above.",
  assistantEngineErrorUnavailable:
    "The AI in the browser could not answer. Try again or reload the page.",
  assistantEngineErrorGpuNotBack:
    "The graphics card did not come back in time, so your request was not answered. Wait a moment and send it again. If that does not help, reload the page.",
  assistantEngineErrorInterrupted:
    "The page ended unexpectedly while the AI in the browser was working on this request. Quiltor did not restart it by itself. You can try again. If the page ends again, this device probably does not have enough memory.",
  assistantEngineErrorLoadNotDone:
    "The model was not loaded in time, so your request was not answered. Send it again once the model is shown as loaded above.",
  assistantEngineErrorAnswerNotDone:
    "The answer took too long, so your request was not answered. The model stays loaded. Send it again, or ask for less at once.",
  assistantEngineErrorLoadSilent:
    "The browser stopped responding while loading the model, so your request was not answered. Send it again and Quiltor loads the model anew. If that does not help, restart the browser.",
  assistantEngineErrorDownloadSilent:
    "The model download is not making progress, so your request was not answered. Check the internet connection and download the model again above. Finished pieces are kept.",
  assistantEngineErrorGpuNoAnswer:
    "The browser did not answer whether the graphics card is ready, so your request was not answered. Reload the page and send it again. If that does not help, restart the browser.",
  assistantEngineErrorGpuSilent:
    "The graphics card stopped responding while answering, so your request was cancelled. Reload the page and send it again. If that does not help, restart the browser.",
  assistantEngineErrorClientUnavailable:
    "This browser did not take the request. Keep the assistant's tab open and try again.",
  assistantEngineErrorProvider: "The provider refused the request. Check your key and try again.",
  assistantEngineErrorContextTooLarge:
    "The request is too large for the model in the browser. Choose another engine under “AI engine” above.",
  assistantErrorChapterTooLong:
    "This chapter is too long to analyse. Split it into several chapters, for example at scene breaks, and then update the world chapter by chapter.",
  assistantErrorExtractionIncomplete:
    "The chapter could not be analysed in full, for example because a part or the whole request ran out of time. Nothing was kept.",
  assistantErrorExtractionPartFailed:
    "No part of your selection could be read. Nothing was kept. Please try again.",
  assistantEngineErrorUnknown: "Your own engine could not run the request.",
  webllmTitle: "AI in the browser",
  webllmChecking: "Checking whether the model is already on this device …",
  webllmAbsent:
    "The model is not on this device yet. It is about 2.5 GB and stays stored in the browser afterwards.",
  webllmDownload: "Download model",
  webllmLoad: "Load model",
  webllmDownloading: "Loading the model …",
  webllmCached: "The model is on this device and loads with the first request.",
  webllmReady: "The model is loaded and runs on this device.",
  webllmReadyStatus: "In the browser · loaded",
  webllmModelActions: "Model actions",
  webllmRemoveModel: "Remove model",
  webllmRemoving: "Removing the model …",
  webllmWaiting:
    "The graphics card is not available right now. Quiltor is waiting and goes on by itself; this can take a little over two minutes. You can cancel the request.",
  webllmWaitingShort: "Waiting for the graphics card …",
  webllmInterrupted:
    "The page ended unexpectedly while the model was loading or answering. That is why Quiltor does not load it again by itself.",
  webllmLoadSilent:
    "The browser stopped responding while loading the model. Load it again. If that does not help, restart the browser.",
  webllmDownloadSilent:
    "The model download is not making progress. Check the internet connection and download it again. Finished pieces are kept, and the download goes on from there.",
  webllmRemoveSilent:
    "The model could not be removed because the browser did not finish. Check the internet connection and try again. If that does not help, restart the browser.",
  webllmRemoveError: "The model could not be removed: {error}",
  webllmCheckError: "Could not check whether the model is on this device: {error}",
  webllmError: "The model could not be loaded: {error}",
  // An own key (T-264): why the provider did not answer.
  assistantProviderErrorNotAnswering:
    "Your AI provider did not answer just now. Check your connection and try again later.",
  assistantProviderErrorBusy:
    "Your AI provider is not taking any more requests right now. Wait a little and try again. If it stays that way, check your balance with the provider.",
  assistantProviderErrorBadRequest:
    "Your AI provider could not make sense of this request. If you entered a model of your own above, try it without that entry.",
  assistantProviderErrorUnknownModel:
    "Your AI provider does not know the model you entered, or your account may not use it. Check the model's name above.",
  assistantProviderErrorEmptyAnswer:
    "Your AI provider returned no text for this request. Word it differently or try again.",
  assistantProviderErrorKeyMissing:
    "There is no key for this provider any more. Enter it above and try again.",
  cloudSetUp: "Set up your own key",
  cloudStored: "{company} · key ends in {end}",
  cloudProvider: "AI provider",
  // Stands before the field, without a dialog.
  cloudNotice:
    "The assistant then answers through {company} in the USA. Your browser sends your questions, the chat so far and matching passages from manuscript and world straight there, and the chosen chapters when you update the world. {company} bills you for every request. It sends your key only to {company}, not to Quiltor.",
  cloudNoticeForwards:
    "OpenRouter passes the texts on to whoever runs the model, possibly in another country.",
  cloudKey: "API key",
  cloudKeyHint:
    "You create it in your account at {company}. A subscription to the provider's chat does not cover it.",
  cloudRemember: "Remember on this device",
  cloudRememberHint:
    "Without the tick it lasts until you close this tab or sign out. Tick it only on a device that you alone use.",
  cloudUseKey: "Use key",
  cloudKeptHere: "The key stays stored on this device.",
  cloudKeptForTab: "The key lasts until you close this tab or sign out.",
  cloudForgetKey: "Forget key",
  cloudKeySubscription:
    "This is the sign-in of a subscription. Quiltor needs an API key, which you create at the provider.",
  cloudKeyOther: "This is a key from {company}. Choose {company} as the AI provider above.",
  cloudKeyInvalid: "This is not a complete API key. Copy it again at the provider.",
  cloudModel: "Model",
  cloudModelHint: "If the field stays empty, {model} answers.",
  cloudModelInvalid:
    "No model has a name like this. Enter it the way the provider writes it, for example {model}.",
};
