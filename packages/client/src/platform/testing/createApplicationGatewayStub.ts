import { randomId } from "../../shared/id";
import type {
  ApplicationGateway,
  AssistantGateway,
  BackupGateway,
  CapabilitiesGateway,
  DocumentsGateway,
  HistoryGateway,
  IdentityGateway,
  ManuscriptGateway,
  ManuscriptImportGateway,
  MetadataGateway,
  PlaceMapsGateway,
  ProjectTransferGateway,
  StoryboardsGateway,
  StoryWorldGateway,
  SynchronizationGateway,
  WorldsGateway,
  WritingAssistanceGateway,
} from "../application";

export type ApplicationGatewayOverrides = {
  metadata?: Partial<MetadataGateway>;
  worlds?: Partial<WorldsGateway>;
  identity?: Partial<IdentityGateway>;
  capabilities?: Partial<CapabilitiesGateway>;
  storyWorld?: Partial<StoryWorldGateway>;
  storyboards?: Partial<StoryboardsGateway>;
  manuscript?: Partial<ManuscriptGateway>;
  manuscriptImport?: Partial<ManuscriptImportGateway>;
  backup?: Partial<BackupGateway>;
  history?: Partial<HistoryGateway>;
  assistant?: Partial<AssistantGateway>;
  writingAssistance?: Partial<WritingAssistanceGateway>;
  documents?: Partial<DocumentsGateway>;
  placeMaps?: Partial<PlaceMapsGateway>;
  projectTransfer?: Partial<ProjectTransferGateway>;
  synchronization?: Partial<SynchronizationGateway>;
};

function notStubbed(method: string): Promise<never> {
  return Promise.reject(new Error(`Application gateway method not stubbed: ${method}`));
}

// A key is made on this side and asks nothing of a server, so the stub makes real ones: a test that
// stubs only the call itself can still run the code that creates a key (T-431).
function stubRequestKey(): string {
  return randomId();
}

/** Complete test composition: overrides stay local while new ports fail loudly by default. */
export function createApplicationGatewayStub(
  overrides: ApplicationGatewayOverrides = {},
): ApplicationGateway {
  return {
    metadata: {
      version: () => notStubbed("metadata.version"),
      ...overrides.metadata,
    },
    worlds: {
      select: () => {},
      list: () => notStubbed("worlds.list"),
      listTrash: () => notStubbed("worlds.listTrash"),
      open: () => notStubbed("worlds.open"),
      create: () => notStubbed("worlds.create"),
      createRequestKey: stubRequestKey,
      delete: () => notStubbed("worlds.delete"),
      restore: () => notStubbed("worlds.restore"),
      purge: () => notStubbed("worlds.purge"),
      openExample: () => notStubbed("worlds.openExample"),
      discardPreview: () => {},
      damagedSources: () => notStubbed("worlds.damagedSources"),
      restoreDamaged: () => notStubbed("worlds.restoreDamaged"),
      purgeDamaged: () => notStubbed("worlds.purgeDamaged"),
      lookUp: () => notStubbed("worlds.lookUp"),
      ...overrides.worlds,
    },
    identity: {
      current: () => notStubbed("identity.current"),
      logout: () => notStubbed("identity.logout"),
      reopen: () => notStubbed("identity.reopen"),
      ...overrides.identity,
    },
    capabilities: {
      current: () => notStubbed("capabilities.current"),
      ...overrides.capabilities,
    },
    storyWorld: {
      load: () => notStubbed("storyWorld.load"),
      peek: () => notStubbed("storyWorld.peek"),
      adoptPersisted: (versioned) => versioned.document,
      save: () => notStubbed("storyWorld.save"),
      saveExpected: () => notStubbed("storyWorld.saveExpected"),
      revision: () => undefined,
      saveMark: () => undefined,
      leaveLine: () => undefined,
      ...overrides.storyWorld,
    },
    storyboards: {
      load: () => notStubbed("storyboards.load"),
      peek: () => notStubbed("storyboards.peek"),
      adoptPersisted: (versioned) => versioned.document,
      save: () => notStubbed("storyboards.save"),
      saveExpected: () => notStubbed("storyboards.saveExpected"),
      revision: () => undefined,
      saveMark: () => undefined,
      leaveLine: () => undefined,
      ...overrides.storyboards,
    },
    manuscript: {
      load: () => notStubbed("manuscript.load"),
      peek: () => notStubbed("manuscript.peek"),
      adoptPersisted: (versioned) => versioned.document,
      save: () => notStubbed("manuscript.save"),
      saveExpected: () => notStubbed("manuscript.saveExpected"),
      revision: () => undefined,
      saveMark: () => undefined,
      leaveLine: () => undefined,
      ...overrides.manuscript,
    },
    manuscriptImport: {
      createRequestId: () => "00000000-0000-4000-8000-000000000000",
      preview: () => notStubbed("manuscriptImport.preview"),
      importManuscript: () => notStubbed("manuscriptImport.importManuscript"),
      ...overrides.manuscriptImport,
    },
    backup: {
      status: () => notStubbed("backup.status"),
      saveSnapshot: () => notStubbed("backup.saveSnapshot"),
      loginStatus: () => notStubbed("backup.loginStatus"),
      beginLogin: () => notStubbed("backup.beginLogin"),
      signOut: () => notStubbed("backup.signOut"),
      list: () => notStubbed("backup.list"),
      location: () => notStubbed("backup.location"),
      preview: () => notStubbed("backup.preview"),
      restore: () => notStubbed("backup.restore"),
      ...overrides.backup,
    },
    history: {
      log: () => notStubbed("history.log"),
      diff: () => notStubbed("history.diff"),
      textVersion: () => notStubbed("history.textVersion"),
      chapterComparison: () => notStubbed("history.chapterComparison"),
      chapterTimeline: () => notStubbed("history.chapterTimeline"),
      restore: () => notStubbed("history.restore"),
      ...overrides.history,
    },
    assistant: {
      status: () => notStubbed("assistant.status"),
      usage: () => notStubbed("assistant.usage"),
      consent: () => notStubbed("assistant.consent"),
      agreeToServerAi: () => notStubbed("assistant.agreeToServerAi"),
      withdrawServerAiConsent: () => notStubbed("assistant.withdrawServerAiConsent"),
      install: () => notStubbed("assistant.install"),
      installStatus: () => notStubbed("assistant.installStatus"),
      jobStatus: () => notStubbed("assistant.jobStatus"),
      cancelJob: () => notStubbed("assistant.cancelJob"),
      wait: () => notStubbed("assistant.wait"),
      chat: () => notStubbed("assistant.chat"),
      progress: () => notStubbed("assistant.progress"),
      relayNext: () => notStubbed("assistant.relayNext"),
      relayResume: () => notStubbed("assistant.relayResume"),
      relayAnswer: () => notStubbed("assistant.relayAnswer"),
      callProvider: () => notStubbed("assistant.callProvider"),
      ...overrides.assistant,
    },
    writingAssistance: {
      status: () => notStubbed("writingAssistance.status"),
      installData: () => notStubbed("writingAssistance.installData"),
      lookup: () => notStubbed("writingAssistance.lookup"),
      installGrammar: () => notStubbed("writingAssistance.installGrammar"),
      checkGrammar: () => notStubbed("writingAssistance.checkGrammar"),
      checkStyle: () => notStubbed("writingAssistance.checkStyle"),
      ...overrides.writingAssistance,
    },
    documents: {
      storedRevisions: () => notStubbed("documents.storedRevisions"),
      renderBookPdf: () => notStubbed("documents.renderBookPdf"),
      saveBookPdf: () => notStubbed("documents.saveBookPdf"),
      bookPdf: () => notStubbed("documents.bookPdf"),
      previewManuscriptExport: () => notStubbed("documents.previewManuscriptExport"),
      renderManuscriptExport: () => notStubbed("documents.renderManuscriptExport"),
      saveManuscriptExport: () => notStubbed("documents.saveManuscriptExport"),
      previewManuscriptDocx: () => notStubbed("documents.previewManuscriptDocx"),
      renderManuscriptDocx: () => notStubbed("documents.renderManuscriptDocx"),
      saveManuscriptDocx: () => notStubbed("documents.saveManuscriptDocx"),
      ...overrides.documents,
    },
    placeMaps: {
      store: () => notStubbed("placeMaps.store"),
      sourceUrl: (imageId: string) => `/api/place-map?id=${imageId}`,
      ...overrides.placeMaps,
    },
    projectTransfer: {
      exportProject: () => notStubbed("projectTransfer.exportProject"),
      preview: () => notStubbed("projectTransfer.preview"),
      importProject: () => notStubbed("projectTransfer.importProject"),
      createRequestKey: stubRequestKey,
      ...overrides.projectTransfer,
    },
    synchronization: {
      status: () => notStubbed("synchronization.status"),
      preview: () => notStubbed("synchronization.preview"),
      target: () => notStubbed("synchronization.target"),
      setTarget: () => notStubbed("synchronization.setTarget"),
      synchronize: () => notStubbed("synchronization.synchronize"),
      ...overrides.synchronization,
    },
  };
}
