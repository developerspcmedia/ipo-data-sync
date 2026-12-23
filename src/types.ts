export type BoardType = "MAINBOARD" | "SME";

export type SmeExchange = "NSE_SME" | "BSE_SME";

export type SubscriptionScope = "COMBINED_NSE_BSE" | "NSE_ONLY" | "COMPLETE";

export type SubscriptionSource = "investorgain" | "nse";

export type NseSubscriptionSnapshotScope = "NSE_ONLY" | "NSE_BIDS_ONLY";

export interface NseSubscriptionSnapshot {
  totalSubX: number | null;
  qibSubX: number | null;
  bNiiSubX: number | null;
  sNiiSubX: number | null;
  niiSubX: number | null;
  retailSubX: number | null;
  qibBid?: number | null;
  niiBid?: number | null;
  bNiiBid?: number | null;
  sNiiBid?: number | null;
  totalBid?: number | null;
  updatedAtMs: number | null;
  scope: NseSubscriptionSnapshotScope;
}

export interface DailySubscriptionEntry {
  dayLabel: string;
  dateLabel: string;
  timeLabel?: string;
  qibX: number;
  niiX: number;
  bNiiX: number;
  sNiiX: number;
  retailX: number;
  totalX: number;
}

export interface AnchorInvestorEntry {
  name: string;
  sharesAllotted: number | null;
  amountCr: number | null;
  pctAllocated: number | null;
  pctOfIssue: number | null;
}

export type BoardTypeConfidence = "explicit" | "badge" | "min_app" | "weak_hint";

export type IpoStatus = "LIVE" | "PRE_APPLY" | "UPCOMING" | "CLOSED" | "LISTED";

export type RunMode = "all" | "catalog" | "subscription";

export interface ListedLiteIpoItem {
  id: string;
  companyName: string;
  boardType: BoardType;
  status: "LISTED";
  listingDate: string;
  priceHigh: number;
  listingPrice?: number;
  logoUrl?: string;
  sources: string[];
}

export interface IpoBundleItem {
  id: string;
  companyName: string;
  normalizedKey: string;
  boardType: BoardType;
  smeExchange?: SmeExchange;
  status: IpoStatus;
  openDate: string;
  closeDate: string;
  allotmentDate: string;
  listingDate: string;
  priceLow: number;
  priceHigh: number;
  lastRealPriceLow?: number;
  lastRealPriceHigh?: number;
  listingPrice?: number;
  lotSize: number;
  issueSizeCr: number;
  qibSubX: number | null;
  bNiiSubX: number | null;
  sNiiSubX: number | null;
  niiSubX: number | null;
  retailSubX: number | null;
  employeeSubX: number | null;
  empSubX?: number | null;
  empShares?: number | null;
  empLots?: number | null;
  empPctOfTotal?: number | null;
  totalSubX: number | null;
  subUpdatedAtMs: number | null;
  subTotalSource?: string;
  subscriptionSource?: SubscriptionSource | null;
  subscriptionScope?: SubscriptionScope;
  nseSubscription?: NseSubscriptionSnapshot;
  subPostCloseEveningRefreshed?: boolean;
  subNextMorningRefreshed?: boolean;
  subFrozen?: boolean;
  registrarName: string;
  registrarUrl: string;
  sources: string[];
  nseSymbol?: string;
  investorgainId?: string;
  subscriptionPagePath?: string;
  dailySubscriptions?: DailySubscriptionEntry[];
  anchorInvestors?: AnchorInvestorEntry[];
  anchorTotalCr?: number;
  anchorCount?: number;
  lastSeenAtMs?: number;
  priceBandIncomplete?: boolean;
  drhpUrl?: string;
  rhpUrl?: string;
  prospectusUrl?: string;
  documentsSource?: string;
  documentsUpdatedAtMs?: number | null;
  docFormat?: OfferDocumentFormat;
  faceValue?: number;
  freshIssueCr?: number | null;
  ofsCr?: number | null;
  brlms?: string[];
  bidCloseTimeIst?: string;
  upiCutoffTimeIst?: string;
  businessOverview?: ProspectusBusinessOverview;
  objectsOfIssue?: ProspectusObjectOfIssue[];
  logoUrl?: string;
}

export type ProspectusDocumentSource = "RHP" | "Prospectus";

export interface ProspectusBusinessOverview {
  text: string;
  pageRef: number;
  source: ProspectusDocumentSource;
  documentUrl: string;
  summarizedAtMs?: number;
}

export interface ProspectusObjectOfIssue {
  text: string;
  amountCr: number | null;
  pageRef: number;
}

export type OfferDocumentField = "drhpUrl" | "rhpUrl" | "prospectusUrl";

export type OfferDocumentFormat = "pdf" | "zip";

export type SebiListType = "draft" | "rhp" | "final";

export interface BseSmeDocumentRecord {
  documentType: OfferDocumentField;
  docFormat: OfferDocumentFormat;
  title: string;
  companyName: string;
  canonicalKey: string;
  url: string;
}

export interface BseSmeDocumentFetchResult {
  ok: boolean;
  status: number;
  documents: BseSmeDocumentRecord[];
  first200chars?: string;
  reason?: string;
}

export interface SebiOfferDocumentRecord {
  listType: SebiListType;
  documentType: OfferDocumentField;
  title: string;
  companyName: string;
  canonicalKey: string;
  url: string;
}

export interface OfferDocumentsFoundCounts {
  drhp: number;
  rhp: number;
  prospectus: number;
}

export interface SebiOfferDocumentFetchResult {
  documents: SebiOfferDocumentRecord[];
  foundCounts: OfferDocumentsFoundCounts;
  listsOk: SebiListType[];
  listsFailed: Array<{ listType: SebiListType; error: string }>;
}

export interface IpoOverrideRecord {
  id: string;
  canonicalKey?: string;
  targetIpoId?: string;
  normalizedKey?: string;
  companyName?: string;
  published?: boolean;
  registrarName?: string;
  registrarUrl?: string;
  pricing?: {
    priceLow?: number;
    priceHigh?: number;
  };
  priceLow?: number;
  priceHigh?: number;
}

export interface DroppedNonIpoNotice {
  id: string;
  companyName: string;
}

export interface DroppedByReason {
  tooOld: number;
  tooFarFuture: number;
  noDates: number;
  placeholder: number;
  withdrawn: number;
  overCap: number;
  overActiveCap: number;
  overListedCap: number;
  overUndatedCap: number;
  noCatalogMatch: number;
}

export interface ItemSourceCounts {
  newlySelected: number;
  carriedOverUnchanged: number;
  updated: number;
  dropped: number;
}

export interface FieldCoverageCounts {
  openDate: number;
  closeDate: number;
  allotmentDate: number;
  listingDate: number;
  totalSubX: number;
  qibSubX: number;
  bNiiSubX: number;
  sNiiSubX: number;
  niiSubX: number;
  retailSubX: number;
}

export interface SelectionStats {
  maxIpos: number;
  maxIposActive: number;
  maxIposListed: number;
  beforeCap: number;
  afterCap: number;
  activeBeforeCap: number;
  listedBeforeCap: number;
  activeCount: number;
  listedCount: number;
  byStatus: Record<IpoStatus, number>;
  byBoardType: Record<BoardType, number>;
  droppedByReason: DroppedByReason;
  fieldCoverage: FieldCoverageCounts;
  source: ItemSourceCounts;
}

export interface IpoLiveBundleDoc {
  version: 1;
  updatedAt: unknown;
  lastSuccessAt: string;
  sourcesOk: string[];
  sourcesFailed: string[];
  ipos: IpoBundleItem[];
}

export interface DataLossGuardRecord {
  event: "sync_aborted_data_loss_guard";
  existingCount: number;
  newCount: number;
  atMs: number;
}

export type CatalogTriggerReason =
  | "run_mode_catalog"
  | "manual_workflow_dispatch"
  | "last_catalog_missing"
  | "last_catalog_stale"
  | "bundle_below_min_ipos"
  | "skipped_non_catalog_mode"
  | "skipped_recent_catalog";

export interface IpoLiveMetaDoc {
  updatedAt: unknown;
  lastRunMode: RunMode;
  sourcesOk: string[];
  sourcesFailed: string[];
  sourceErrors?: Record<string, string>;
  lastError?: string;
  lastEvent?: string;
  lastDataLossGuard?: DataLossGuardRecord;
  lastCatalogRunAt?: unknown;
  lastCatalogReason?: CatalogTriggerReason;
  lastCatalogSyncAtMs?: number;
  lastBundleHash?: string;
  geminiCallsUsed?: number;
  nseSmeSeries?: string;
  /** Resumable queue position for catalog prospectus summary processing */
  prospectusQueuePosition?: number;
}

export interface RawIpoRecord {
  companyName: string;
  boardType: BoardType;
  /** Exchange badge for SME IPOs ("NSE_SME" or "BSE_SME"). */
  smeExchange?: SmeExchange;
  /** Trust level of the boardType signal: explicit (a) > badge (b) > min_app (c) > weak_hint (d). */
  boardTypeConfidence?: BoardTypeConfidence;
  source: string;
  /** True when the source is an exchange authority (NSE/BSE). */
  isAuthoritative?: boolean;
  /** True when source explicitly marks the IPO as withdrawn/cancelled/postponed. */
  isWithdrawn?: boolean;
  /** Optional provider-reported status hint. */
  statusHint?: IpoStatus;
  /** Exchange symbol (e.g. NSE symbol from ipo-current-issue). */
  nseSymbol?: string;
  /** Numeric InvestorGain report ID extracted from href (e.g. ".../1810/" -> "1810"). */
  investorgainId?: string;
  openDate?: string;
  closeDate?: string;
  allotmentDate?: string;
  listingDate?: string;
  priceLow?: number;
  priceHigh?: number;
  listingPrice?: number;
  lotSize?: number;
  issueSizeCr?: number;
  registrarName?: string;
  registrarUrl?: string;
}

export interface RawSubscriptionRecord {
  companyName: string;
  boardType: BoardType;
  smeExchange?: SmeExchange;
  source: string;
  isAuthoritative?: boolean;
  nseSymbol?: string;
  nseSeries?: string;
  investorgainId?: string;
  subscriptionPagePath?: string;
  dailySubscriptions?: DailySubscriptionEntry[];
  qibSubX?: number;
  bNiiSubX?: number;
  sNiiSubX?: number;
  niiSubX?: number;
  retailSubX?: number;
  employeeSubX?: number;
  empSubX?: number | null;
  empShares?: number | null;
  empLots?: number | null;
  empPctOfTotal?: number | null;
  /** True when InvestorGain detail page was fetched for EMP and no EMP row/card was found. */
  empNotFound?: boolean;
  totalSubX?: number;
  qibBid?: number;
  niiBid?: number;
  bNiiBid?: number;
  sNiiBid?: number;
  totalBid?: number;
  issueSizeCr?: number;
  priceHigh?: number;
  closeDate?: string;
  subUpdatedAtMs: number;
  /** True when subUpdatedAtMs was parsed from the source itself (not defaulted to run time). */
  hasExplicitTimestamp?: boolean;
  anchorInvestors?: AnchorInvestorEntry[];
}

export interface LiveNseSymbolTarget {
  symbol: string;
  companyName: string;
  boardType?: BoardType;
  smeExchange?: SmeExchange;
  priceHigh?: number;
}

export interface InvestorGainDailyTarget {
  investorgainId?: string;
  subscriptionPagePath: string;
  companyName: string;
  boardType: BoardType;
  smeExchange?: SmeExchange;
  needDaily?: boolean;
  needEmp?: boolean;
  needAnchor?: boolean;
}

export interface SubscriptionInconsistencyNotice {
  id: string;
  companyName: string;
  rejectedSource: string;
  rejectedTotalSubX: number;
  minCategory: number;
  maxCategory: number;
  candidates: Array<{ source: string; totalSubX: number }>;
}

export interface NseSetRejectedNotice {
  id: string;
  companyName: string;
  nseSymbol?: string;
  source: string;
  reason: string;
  nseTotalSubX: number | null;
  igTotalSubX: number | null;
}

export interface SubscriptionKeptStoredNotice {
  id: string;
  companyName: string;
  field:
    | "totalSubX"
    | "qibSubX"
    | "sNiiSubX"
    | "bNiiSubX"
    | "niiSubX"
    | "retailSubX"
    | "employeeSubX";
  stored: number;
  incoming: number;
  storedSource?: string;
  incomingSource?: string;
}

export interface SubscriptionNseIgnoredNotice {
  id: string;
  companyName: string;
  source: string;
  values: {
    totalSubX: number | null;
    qibSubX: number | null;
    bNiiSubX: number | null;
    sNiiSubX: number | null;
    niiSubX: number | null;
    retailSubX: number | null;
  };
}

export interface SubscriptionFreezeDeferredNotice {
  id: string;
  companyName: string;
  closeDate: string;
  subUpdatedAtMs: number | null;
  reason: string;
}

export interface ListingPriceNameMismatchNotice {
  id: string;
  companyName: string;
  candidateCompanyName: string;
  candidateListingPrice: number;
  source: string;
}

export interface MergeConflict {
  id: string;
  companyName: string;
  field:
    | "boardType"
    | "openDate"
    | "closeDate"
    | "allotmentDate"
    | "listingDate"
    | "priceBand"
    | "lotSize"
    | "issueSizeCr"
    | "totalSubX"
    | "qibSubX"
    | "sNiiSubX"
    | "bNiiSubX"
    | "niiSubX"
    | "retailSubX"
    | "employeeSubX";
  chosen: string;
  chosenSource: string;
  candidates: Array<{ source: string; value: string }>;
}

export interface BoardTypeConflict {
  id: string;
  companyName: string;
  chosen: BoardType;
  chosenSource: string;
  candidates: Array<{ source: string; boardType: BoardType }>;
}

export interface PriceBandIncompleteNotice {
  id: string;
  companyName: string;
  priceHigh: number;
  sources: string[];
}

export interface BandRestoredNotice {
  id: string;
  companyName: string;
  wrongBand: string;
  restoredBand: string;
}

export interface OverridePriceAppliedNotice {
  id: string;
  companyName: string;
  priceLow: number;
  priceHigh: number;
  overrideId?: string;
}

export type KeptStoredValueField =
  | "lotSize"
  | "issueSizeCr"
  | "openDate"
  | "closeDate"
  | "allotmentDate"
  | "listingDate"
  | "priceLow"
  | "priceHigh"
  | "listingPrice";

export interface KeptStoredValueNotice {
  id: string;
  companyName: string;
  field: KeptStoredValueField;
  stored: number | string;
  incoming: number | string;
  source?: string;
}

export interface IssueSizeChangedNotice {
  id: string;
  companyName: string;
  oldValue: number;
  newValue: number;
  source: string;
}

export interface SubscriptionDebugRow {
  companyName: string;
  normalizedKey: string;
  boardType: BoardType;
  investorgainId?: string;
  subscriptionPagePath?: string;
  rawCells: string[];
  parsed: {
    totalSubX?: number;
    qibSubX?: number;
    sNiiSubX?: number;
    bNiiSubX?: number;
    niiSubX?: number;
    retailSubX?: number;
    issueSizeCr?: number;
    priceHigh?: number;
    closeDate?: string;
  };
}

export interface SubscriptionColumnsDebugInfo {
  source: string;
  mappingMode?: "data-label" | "header-text";
  normalizedHeaders: string[];
  missingHeaders: string[];
  rows: SubscriptionDebugRow[];
}

export interface NseIpoDetailRecord {
  symbol: string;
  series: string;
  companyName: string;
  boardType?: BoardType;
  smeExchange?: SmeExchange;
  faceValue?: number;
  issueSizeRaw?: string;
  issueSizeParsed: boolean;
  freshIssueCr: number | null;
  ofsCr: number | null;
  brlms?: string[];
  registrarRaw?: string;
  detectedRegistrarName?: string;
  bidCloseTimeIst?: string;
  upiCutoffTimeIst?: string;
  rhpArchiveFound: boolean;
  rhpArchiveHost?: string;
}

export interface SourceFetchResult {
  sourceName: string;
  kind: "catalog" | "subscription";
  ok: boolean;
  /** True when NSE was marked blocked (403/429) for this run and this source was skipped cleanly. */
  skippedBlocked?: boolean;
  httpStatus?: number;
  ipoRecords: RawIpoRecord[];
  subscriptionRecords: RawSubscriptionRecord[];
  nseIpoDetails?: NseIpoDetailRecord[];
  error?: string;
  usedGeminiFallback?: boolean;
  subscriptionDebug?: SubscriptionColumnsDebugInfo;
}
