// Type definitions for Jevcache (checkJs static type checking; zero runtime footprint)

type ApiProvider = 'openrouter' | 'typesafe' | 'custom';
type JevcacheInsertPosition = 'before_last_user' | 'after_last_user' | 'append_last_user';
type PreChatPromotionMode = 'smart' | 'all_prechat' | 'off';

interface RisuStorageDriver {
  getItem(key: string): Promise<any> | any;
  setItem(key: string, value: any): Promise<boolean | void> | boolean | void;
  removeItem?(key: string): Promise<boolean | void> | boolean | void;
}

interface RisuMessage {
  role: string;
  content: any;
  memo?: string;
  name?: string;
  multimodals?: any[];
  attr?: any;
  cachePoint?: boolean;
  thoughts?: any;
  [key: string]: any;
}

interface RisuLorebookEntry {
  key?: string;
  secondkey?: string;
  insertorder?: number;
  comment?: string;
  content?: string;
  mode?: string;
  alwaysActive?: boolean;
  selective?: boolean;
  useRegex?: boolean;
  bookVersion?: number;
  id?: string;
  folder?: string;
  [key: string]: any;
}

interface RisuChatTurn {
  role?: string;
  data?: string;
  chatId?: string;
  time?: number;
  [key: string]: any;
}

interface RisuChat {
  id?: string;
  name?: string;
  localLore?: RisuLorebookEntry[];
  message?: RisuChatTurn[];
  [key: string]: any;
}

interface RisuCharacter {
  chaId?: string;
  name?: string;
  chatPage?: number;
  globalLore?: RisuLorebookEntry[];
  chats?: RisuChat[];
  [key: string]: any;
}

interface RisuModule {
  id?: string;
  name?: string;
  lorebook?: RisuLorebookEntry[];
  [key: string]: any;
}

interface RisuaiApi {
  pluginStorage?: RisuStorageDriver;
  safeLocalStorage?: RisuStorageDriver;
  getLocalPluginStorage?(): Promise<RisuStorageDriver | null>;
  getCharacter?(): Promise<RisuCharacter | null> | RisuCharacter | null;
  getCurrentCharacterIndex?(): Promise<number> | number;
  getCurrentChatIndex?(): Promise<number> | number;
  getChatFromIndex?(charIdx: number, chatIdx?: number): Promise<RisuChat | null> | RisuChat | null;
  getDatabase?(keys?: string[]): Promise<Record<string, any> | null> | Record<string, any> | null;
  getRootDocument?(): Promise<any> | any;
  nativeFetch?(url: string, options?: Record<string, any>): Promise<any>;
  risuFetch?(url: string, options?: Record<string, any>): Promise<any>;
  getCharacterFromIndex?(charIdx: number): Promise<RisuCharacter | null> | RisuCharacter | null;
  getCurrentLorebookEntries?(): Promise<RisuLorebookEntry[] | null> | RisuLorebookEntry[] | null;
  requestPluginPermission?(permission: string): Promise<boolean> | boolean;
  addRisuReplacer?(type: string, fn: (content: any, mode?: string) => any): Promise<any> | any;
  removeRisuReplacer?(type: string, fn: (content: any, mode?: string) => any): Promise<any> | any;
  registerSetting?(name: string, callback: () => any, icon?: string, iconType?: string, id?: string): Promise<any> | any;
  registerButton?(meta: Record<string, any>, callback: () => any): Promise<any> | any;
  unregisterUIPart?(id: any): Promise<any> | any;
  showContainer?(mode?: string): Promise<any> | any;
  hideContainer?(): Promise<any> | any;
  onUnload?(fn: () => any): Promise<any> | any;
  [key: string]: any;
}

interface JevcacheSettings {
  enabled: boolean;
  apiProvider: ApiProvider;
  model: string;
  pinnedModel: string;
  customApiUrl: string;
  customModel: string;
  timeoutMs: number;
  insertPosition: JevcacheInsertPosition;
  preChatSystemPromotion: PreChatPromotionMode;
  hoistSystemPreChat: boolean;
  tailOptimizationEnabled: boolean;
  adaptiveTailRefinement: boolean;
  maxJevCallsPerTurn: number;
  blueprintReuseEnabled: boolean;
  actionConfidenceThreshold: number;
  boundaryConfidenceThreshold: number;
  contradictionWarningThreshold: number;
  contradictionRebaseThreshold: number;
  maxChangeRatio: number;
  maxDeltaTokens: number;
  maxFrozenTurns: number;
  implicitTtlSeconds: number;
  maxStateBytes: number;
  maxHunksPerBatch: number;
  useLorebookHints: boolean;
  dynamicLorebookIsolation: boolean;
  lorebookPoolEnabled: boolean;
  lorebookPoolMinTokens: number;
  maxLorebookPoolTokens: number;
  maxLorebookPoolEntries: number;
  strictScopeGuard?: boolean;
  debugLogging: boolean;
}

interface ScopeGeneration {
  global: number;
  scope: number;
}

interface GenerationSnapshot {
  global: number;
  scopes: Map<string, number>;
}

interface JevcacheStats {
  schemaVersion: number;
  totalRequests: number;
  fastPathSkips: number;
  blueprintReuseHits: number;
  jevCalls: number;
  jevErrors: number;
  jevInputTokens: number;
  jevCostUsd: number;
  jevExactCostUsd: number;
  jevEstimatedCostUsd: number;
  jevTotalLatencyMs: number;
  prefixKeptCount: number;
  autoRebaseCount: number;
  manualRebaseCount: number;
  relocatedBlocksCount: number;
  refDeduplicatedCount: number;
  lastResolvedModel: string;
  lastUpdatedAt: string | null;
}

interface LorebookHint {
  name: string;
  snippet: string;
  alwaysActive: boolean;
}

interface ChatScope {
  scopeKey: string;
  charId: string;
  chatId: string;
  charName: string;
  chatMessageIds: Set<string>;
  liveChatMessageIds?: Set<string> | null;
  storeMessageCount: number;
  lorebookHints: LorebookHint[];
  lorebookEntries: RisuLorebookEntry[];
  lorebookCatalogLoaded: boolean;
  lorebookCatalogFailed?: boolean;
  chatMeta: Record<string, any> | null;
}

interface LorebookCatalogEntry {
  logicalKey: string;
  name: string;
  comment: string;
  key: string;
  alwaysActive: boolean;
  isDynamic: boolean;
  cleanedTemplate: string;
  templateHash: string;
  estimatedTokens: number;
  hasCbs: boolean;
  hasDynamicCbs: boolean;
  poolEligible: boolean;
  anchors: string[];
  literalNonWsChars: number;
  literalRatio: number;
  startsWithLiteral: boolean;
  endsWithLiteral: boolean;
  leadingCbsSingleLine: boolean;
  trailingCbsSingleLine: boolean;
  canMatchSafely: boolean;
  [key: string]: any;
}

interface LorebookPoolSeenEntry {
  logicalKey: string;
  name: string;
  observedCount: number;
  firstHash: string;
  lastHash: string;
  lastLabel: string;
  mutated: boolean;
  hasDynamicCbs: boolean;
  poolLabel: string | null;
  poolHash: string | null;
  poolTokens: number;
  poolInvalidated: boolean;
  invalidatedPoolLabel: string | null;
}

interface LorebookPoolState {
  epochId: string | null;
  nextPoolSeq: number;
  nextDynamicSeq: number;
  totalPoolTokens: number;
  totalPoolEntries: number;
  seenByKey: Record<string, LorebookPoolSeenEntry>;
  poolMessages: Array<{
    poolLabels?: string[];
    message: RisuMessage;
    [key: string]: any;
  }>;
  [key: string]: any;
}

interface LorebookActiveRenderItem {
  logicalKey: string;
  name: string;
  mode: 'full' | 'update' | 'pool_ref';
  contentLabel: string;
  supersedes?: string;
  renderedText?: string;
  renderedHash: string;
  tokens: number;
}

interface LorebookPoolTransitionResult {
  nextPool: LorebookPoolState;
  activeRenderItems: LorebookActiveRenderItem[];
  newlyPooledItems: Array<{
    logicalKey: string;
    name: string;
    contentLabel: string;
    renderedText: string;
    renderedHash: string;
    tokens: number;
  }>;
  newlyPooledMsg: RisuMessage | null;
  activeLorebookMsg: RisuMessage | null;
  poolLimitExceeded: boolean;
  pooledRefCount: number;
  promotedCount: number;
}

interface XmlBlock {
  tag: string;
  attrId: string | null;
  attrDisplay: string | null;
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  parentOpenStart: number;
  localInstanceId?: string;
  localDisplay?: string;
  isDistinctInstance?: boolean;
  instanceId?: string;
  ancestorInstanceIds?: string[];
  _rawAncestors?: XmlBlock[];
  displayPath?: string;
}

interface HunkCandidate {
  level: string;
  start: number;
  end: number;
  text: string;
  tokens?: number;
  [key: string]: any;
}

interface HunkHints {
  enclosingTag?: string | null;
  enclosingHeading?: string | null;
  containerInstanceId?: string | null;
  containerDisplayPath?: string | null;
  ownerDisplayLabel?: string | null;
  subSectionDisplayLabel?: string | null;
  matchedLorebook?: string | null;
  positionLabel: string;
  stableKeySeed: string;
  [key: string]: any;
}

interface RemovedHunkMeta {
  enclosingTag?: string | null;
  enclosingHeading?: string | null;
  containerInstanceId?: string | null;
  containerDisplayPath?: string | null;
  ownerDisplayLabel?: string | null;
  subSectionDisplayLabel?: string | null;
  explicitRootScope?: boolean;
  suppressRemovalNotice?: boolean;
  removedFieldKeys?: string[];
  removedFieldLabels?: string[];
  removedFieldCoverage?: string;
  extraScopes?: RemovedHunkMeta[];
  [key: string]: any;
}

interface DiffHunk {
  id: string;
  changeKind: 'added' | 'removed' | 'modified' | string;
  messageIndex: number;
  prevMessageIndex?: number;
  stableMessageId: string;
  inPreChat: boolean;
  role: string;
  memo?: string | null;
  beforeText: string;
  afterText: string;
  contextBefore: string;
  contextAfter: string;
  candidates: HunkCandidate[];
  hints: HunkHints;
  isWholeMessageAdded?: boolean;
  isWholeMessageRemoved?: boolean;
  isFrozenTailSlot?: boolean;
  isShiftedTailSlot?: boolean;
  ambiguousNarrativeRemoval?: boolean;
  removedMeta?: RemovedHunkMeta | null;
  [key: string]: any;
}

interface DiffSummary {
  hunks: DiffHunk[];
  changedChars: number;
  totalPrevChars: number;
  changeRatio: number;
  multimodalChanged: boolean;
  slidingWindow: boolean;
  shiftedTailInPrefix?: number;
  prevPrefixLength: number;
  currOverlapPrefix: RisuMessage[];
  currChatMessages: RisuMessage[];
  newTailMessages: RisuMessage[];
  postMessages: RisuMessage[];
  nextPrefixMessageIds: string[];
  nextMessageSeq: number;
  baselineRefs?: any[];
  [key: string]: any;
}

interface JevUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  exactCostUsd?: number;
  estimatedCostUsd?: number;
  costEstimated?: boolean;
}

interface JevDecision {
  hunkId: string;
  action: string;
  actionConfidence: number;
  boundaryLevel: string;
  boundaryConfidence?: number;
  sourceCategory: string;
  contradictionProb: number;
  fromBlueprint?: boolean;
  [key: string]: any;
}

interface JevEvalResult {
  ok: boolean;
  decisions?: JevDecision[];
  tailLayoutDecisions?: any[];
  refinementDecisions?: any[];
  usage?: JevUsage;
  latencyMs?: number;
  callCount?: number;
  succeededCallCount?: number;
  failedCallCount?: number;
  stages?: Array<{
    stage: string;
    ok: boolean;
    calls: number;
    succeededCalls: number;
    failedCalls: number;
    latencyMs: number;
    inputTokens: number;
    costUsd: number;
    costEstimated: boolean;
    reason?: string;
  }>;
  resolvedModel?: string | null;
  error?: string | null;
  [key: string]: any;
}

interface LedgerState {
  version: number;
  epochId: string;
  firstChatId: string | null;
  staticHash: string | null;
  prefixMessageIds?: string[];
  nextMessageSeq?: number;
  turns: any[];
  totalDeltaTokens: number;
  frozenTurnCount: number;
  [key: string]: any;
}

interface ScopeState {
  scopeKey: string;
  epochId: string;
  frozenPreChat: RisuMessage[];
  frozenSentPrefix: RisuMessage[];
  preChatPromotionMode: PreChatPromotionMode;
  hoistSystemPreChat: boolean;
  tailOptimizationEnabled: boolean;
  insertPosition: JevcacheInsertPosition;
  tailPlan: Record<string, any> | null;
  frozenTailSlots: any[];
  promotedSystemCount?: number;
  hoistedSystemCount?: number;
  sealedChatSystemCount?: number;
  sealedTailSystemCount?: number;
  topSystemChars?: number;
  detectedPostCount: number;
  lastRawMessages: RisuMessage[];
  lastRawHash: string;
  lastPostMessages: RisuMessage[];
  lastActiveUserId: string | null;
  lastActiveUserHash: string | null;
  lastStoreMessageCount: number;
  lastChatWindowStartIdx: number;
  bakedChatTurns: any[];
  lastRequestAtMs: number;
  beforeLastTurn: Record<string, any> | null;
  turnHistory: any[];
  blueprint: Record<string, any> | null;
  ledger: LedgerState;
  dynamicLorebookIsolation?: boolean;
  lorebookIsolationVersion?: number;
  lorebookIsolatedBaseline?: boolean;
  lorebookPool?: LorebookPoolState;
  lorebookPoolEnabled?: boolean;
  baselineHookOrder?: string | null;
  [key: string]: any;
}

interface RebuildResult {
  outcome: string;
  reason?: string;
  prefixPreserved: boolean;
  messages: RisuMessage[];
  nextScopeState: ScopeState | null;
  jevResult?: JevEvalResult | null;
  summary?: Record<string, any> | null;
  diffSummary?: Record<string, any> | null;
  diag?: Record<string, any> | null;
  error?: string | null;
}

interface JevcacheStorage {
  getScopeGeneration(scopeKey: string): ScopeGeneration;
  captureGenerationSnapshot(): GenerationSnapshot;
  resolveGenerationFromSnapshot(snapshot: GenerationSnapshot | null, scopeKey: string): ScopeGeneration;
  bumpScopeGeneration(scopeKey: string): ScopeGeneration;
  bumpGlobalGeneration(): ScopeGeneration;
  isGenerationStale(scopeKey: string, expectedGen: ScopeGeneration | null): boolean;
  getLocalStorageKind(): Promise<string>;
  getDiagnosticStatus(): {
    pluginWriteFailureCount: number;
    lastPluginWriteFailedKey: string | null;
    lastPluginWriteFailedAt: string | null;
    localWriteFailureCount: number;
    lastLocalWriteFailedKey: string | null;
    lastLocalWriteFailedAt: string | null;
    lastSettingsWriteFailed: boolean;
    lastApiKeyWriteFailed: boolean;
    lastScopeWriteFailed: boolean;
    lastScopeDeleteFailed: boolean;
    lastStatsWriteFailed: boolean;
    lastLogsWriteFailed: boolean;
  };
  getApiKey(provider?: ApiProvider): Promise<string>;
  setApiKey(apiKey: string, provider?: ApiProvider): Promise<string>;
  getSettings(): Promise<JevcacheSettings>;
  saveSettings(next: Partial<JevcacheSettings>): Promise<JevcacheSettings>;
  getScopeState(scopeKey: string): Promise<ScopeState | null>;
  saveScopeState(scopeKey: string, state: ScopeState, expectedGen?: ScopeGeneration | null): Promise<ScopeState | null>;
  deleteScopeState(scopeKey: string): Promise<boolean>;
  clearAllScopes(): Promise<boolean>;
  getStats(): Promise<JevcacheStats>;
  updateStats(mutator: (stats: JevcacheStats) => void): Promise<JevcacheStats>;
  resetStats(): Promise<JevcacheStats>;
  getLogs(): Promise<Array<Record<string, any>>>;
  appendLog(level: string, event: string, data?: Record<string, any> | null): Promise<Record<string, any> | null>;
  clearLogs(): Promise<boolean>;
}

interface Window {
  Risuai?: RisuaiApi;
  risuai?: RisuaiApi;
}

declare var Risuai: RisuaiApi | undefined;
declare var risuai: RisuaiApi | undefined;
