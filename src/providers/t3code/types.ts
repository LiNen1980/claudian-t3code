export type T3RuntimeMode =
  | 'approval-required'
  | 'auto-accept-edits'
  | 'auto'
  | 'full-access';

export type T3InteractionMode = 'default' | 'plan';

export interface T3ModelSelectionOption {
  id: string;
  value: unknown;
}

export interface T3ModelSelection {
  instanceId: string;
  model: string;
  options?: T3ModelSelectionOption[];
}

export interface T3OptionChoice {
  id: string;
  label: string;
  isDefault?: boolean;
}

export interface T3OptionDescriptor {
  id: string;
  label: string;
  type: 'select' | 'boolean';
  role?: string;
  currentValue?: string | boolean;
  options?: T3OptionChoice[];
}

export interface T3ServerModelEntry {
  slug: string;
  name?: string;
  shortName?: string;
  isDefault?: boolean;
  isCustom?: boolean;
  isLegacy?: boolean;
  isUnavailable?: boolean;
  capabilities?: {
    optionDescriptors?: T3OptionDescriptor[];
  };
}

export interface T3ServerProviderEntry {
  instanceId: string;
  driver?: string;
  displayName?: string;
  enabled: boolean;
  installed?: boolean;
  availability?: string;
  status: string;
  supportedRuntimeModes?: T3RuntimeMode[];
  showInteractionModeToggle?: boolean;
  optionDescriptors?: T3OptionDescriptor[];
  workspaceSnapshots?: Array<{
    cwd?: string;
    optionDescriptors?: T3OptionDescriptor[];
  }>;
  models: T3ServerModelEntry[];
}

export interface T3ServerConfigResponse {
  environment?: {
    environmentId?: string;
    capabilities?: {
      modelCatalogRefresh?: boolean;
    };
  };
  providers?: T3ServerProviderEntry[];
}

export interface T3EnvironmentDescriptor {
  environmentId: string;
  label: string;
  orchestrationProtocolVersion: number;
  accessTokenRenewal?: boolean;
}

export interface T3WireProject {
  id: string;
  title: string;
  workspaceRoot: string;
  deletedAt?: string | null;
}

export interface T3WireRun {
  id: string;
  status: string;
  ordinal: number;
  userMessageId?: string;
  requestedAt?: string;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface T3WireRuntimeRequest {
  id: string;
  kind: string;
  status: string;
  responseCapability?: {
    type: string;
  };
  decision?: unknown;
  answers?: unknown;
  resolvedAt?: string;
}

export interface T3WireApprovalOption {
  decision: string;
  label: string;
  warning?: string;
}

export interface T3WireQuestionOption {
  label: string;
  description?: string;
  value?: string;
}

export interface T3WireQuestion {
  id: string;
  header?: string;
  question: string;
  options?: T3WireQuestionOption[];
  multiSelect?: boolean;
  allowCustomAnswer?: boolean;
}

export interface T3WireTurnItem {
  id: string;
  type: string;
  status: string;
  ordinal: number;
  updatedAt?: string;
  runId?: string | null;
  startedAt?: string;
  completedAt?: string;
  title?: string;
  summary?: string;
  text?: string;
  streaming?: boolean;
  messageId?: string;
  requestId?: string;
  toolName?: string;
  outputOmitted?: boolean;
  input?: unknown;
  output?: unknown;
  failure?: {
    message?: string;
  };
  markdown?: string;
  planId?: string;
  steps?: unknown;
  responseMode?: string;
  questions?: T3WireQuestion[];
  requestKind?: string;
  prompt?: string;
  options?: T3WireApprovalOption[];
  appName?: string;
  questionAnswer?: {
    answers?: unknown;
  };
  fileName?: string;
  viewedImagePath?: string;
  exitCode?: number;
  attachments?: unknown[];
  createdBy?: string;
  creationSource?: string;
}

export interface T3WireMessage {
  id: string;
  role: string;
  text: string;
  runId: string | null;
  createdAt?: string;
  updatedAt?: string;
  streaming?: boolean;
  attachments?: unknown[];
}

export interface T3WireThread {
  id: string;
  projectId: string;
  title?: string;
  status?: string;
  deletedAt?: string | null;
  archivedAt?: string | null;
  runtimeMode?: string;
  lastError?: string;
  activeRunId?: string | null;
  latestRunId?: string | null;
  latestRunRequestedAt?: string;
  latestRunCompletedAt?: string;
  updatedAt?: string;
}

export interface T3WireVisibleItem {
  sourceThreadId: string;
  visibility?: string;
  item: T3WireTurnItem;
}

export interface T3WireProjection {
  thread: T3WireThread;
  messages: T3WireMessage[];
  runs: T3WireRun[];
  turnItems?: T3WireTurnItem[];
  visibleTurnItems?: T3WireVisibleItem[];
  runtimeRequests?: T3WireRuntimeRequest[];
}

export interface T3WireSnapshot {
  projection: T3WireProjection;
  snapshotSequence: number;
  hasMoreHistory?: boolean;
  historyCursor?: string | null;
  turnItemsOmitLocalVisible?: boolean;
}

export interface T3WireShell {
  projects: T3WireProject[];
  threads: T3WireThread[];
  archivedThreads?: T3WireThread[];
}

export interface T3WireHistory {
  items: T3WireVisibleItem[];
  hasMoreHistory: boolean;
  nextCursor?: string | null;
}

export interface T3OutgoingAttachment {
  id: string;
  dataUrl?: string;
  type?: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface T3CodeProviderState {
  threadId?: string;
  projectId?: string;
  serverUrl?: string;
  systemInstructionsHash?: string;
  nativeConversationContextEstablished?: boolean;
}

export interface T3CodeConnectionConfig {
  serverUrl: string;
  accessToken: string;
  tokenExpiresAt: number;
  environmentId: string;
  deviceBound?: boolean;
}
