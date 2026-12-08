import { KeepaliveEngine } from "./keepalive-engine.js";
import type { ICredentialsProvider, IEventEmitter, ILivenessChecker, ISessionStore, IUpstreamFetcher, IOrgUsageReader, Session } from "./proxy-ports.js";
import type { StreamEvent } from "./types.js";
import { type OrgUsageReading } from "./anthropic-birth-placement.js";
import { type OrgIdResolver } from "./org-identity.js";
import { OrgVault } from "./org-vault.js";
import { type RefreshedTokens } from "./auth.js";
import { type StopLine } from "./quota-stop-line.js";
export interface ProxyClientConfig {
    anthropicBaseUrl?: string;
    kaCacheTtlSec?: number;
    kaIntervalSec?: number;
    kaIdleTimeoutSec?: number;
    kaMinTokens?: number;
    kaRewriteWarnIdleSec?: number;
    kaRewriteWarnTokens?: number;
    kaRewriteBlockIdleSec?: number;
    kaRewriteBlockEnabled?: boolean;
    kaEvictionHoldSec?: number;
    kaEvictionMinTrips?: number;
    orgProactiveRefreshSec?: number;
}
export interface ProxyClientOptions {
    config?: ProxyClientConfig;
    credentialsProvider: ICredentialsProvider;
    eventEmitter?: IEventEmitter;
    sessionStore?: ISessionStore<KeepaliveEngine>;
    upstreamFetcher?: IUpstreamFetcher;
    orgUsageReader?: IOrgUsageReader;
    quotaStatusPath?: string;
    livenessChecker?: ILivenessChecker;
    orgIdResolver?: OrgIdResolver;
    prefixHistoryPath?: string;
    rewriteBlockDumpDir?: string;
    proxyStartedAt?: number;
    kaSnapshotPath?: string;
    orgVault?: OrgVault;
    claudeConfigDir?: string;
    accountConfigPath?: string;
    placementConfigPath?: string;
    orgModelRules?: () => Record<string, string[]>;
    credentialsPath?: string;
    oauthRefresher?: (refreshToken: string) => Promise<RefreshedTokens>;
    acquireConfigLock?: (configDir: string) => Promise<(() => Promise<void>) | null>;
}
export interface HandleRequestContext {
    sessionId: string;
    sourcePid?: number | null;
    cacheOptOut?: boolean;
    signal?: AbortSignal;
    agentId?: string | null;
    clientUserAgent?: string | null;
    interactive?: boolean;
    idSource?: "header" | "body" | "none";
}
export interface RateLimitSnapshot {
    status: string | null;
    resetAt: number | null;
    resetAt7d?: number | null;
    claim: string | null;
    retryAfter: number | null;
    utilization5h: number | null;
    utilization7d: number | null;
}
export declare function live5hUtilization(reading: RateLimitSnapshot | undefined, now: number): number | null;
export declare class ProxyClient {
    private readonly config;
    private readonly metrics;
    private readonly credentials;
    private readonly events;
    private readonly store;
    private readonly upstream;
    private readonly orgUsageReader;
    private readonly quotaStatusPath;
    private readonly liveness;
    private readonly streamTracer;
    private readonly realRetryDelaysMs;
    private readonly retryCeilingMs;
    private readonly retryRandom;
    private readonly reaperTimer;
    private lastRateLimit;
    private readonly prefixHistory;
    private readonly prefixHistoryPath;
    private readonly rewriteBlockDumpDir;
    private readonly proxyStartedAt;
    private lastCcVersionBySession;
    private readonly kaSnapshotPath;
    private kaSnapshotPersistFailing;
    private kaSnapshotDirty;
    private readonly kaReviveDropped;
    private readonly lineagePrefix;
    private readonly sessionPins;
    private readonly humanModes;
    private readonly orgVault;
    private readonly orgRotateConsent;
    private readonly lastServedOrg;
    private readonly lastQuotaRefusalAt;
    private readonly rateLimitByOrg;
    private readonly orgUsage;
    private orgUsageTimer;
    private readonly orgUsageBackoffUntil;
    private readonly orgUsageEndpointAt;
    private readonly sessionClassById;
    private readonly lastRealTurnAt;
    private readonly placementController;
    private placementConfigPath;
    private orgModelRules;
    private lastBirthAt;
    private orgUsageStartedAt;
    private readonly kaSpend;
    private readonly orgRefreshInflight;
    private readonly orgLastRefreshAt;
    private readonly orgRefreshCooldown;
    private orgProactiveTimer;
    private readonly claudeConfigDir;
    private readonly accountConfigPath;
    private readonly credentialsPath;
    private readonly oauthRefresher;
    private readonly acquireConfigLock;
    private readonly orgIdResolver;
    private readonly evictionBreaker;
    constructor(opts: ProxyClientOptions);
    get rateLimitSnapshot(): Readonly<RateLimitSnapshot>;
    listSessions(): Session<KeepaliveEngine>[];
    sessionCount(): number;
    markManagedSession(sessionId: string, workerId: string, ttlMs?: number): boolean;
    workerHeartbeat(workerId: string, activeSessionIds: string[]): number;
    unmarkManagedSession(sessionId: string): boolean;
    get configSnapshot(): Readonly<Omit<Required<ProxyClientConfig>, "kaIntervalSec"> & {
        kaIntervalSec: number | undefined;
    }>;
    get cacheMetricsSnapshot(): import("./cache-metrics.js").MetricsSummary;
    reapSessions(): string[];
    stop(): void;
    setHumanMode(sessionId: string, mode: "auto" | "away-until" | "off", until?: number | null): {
        ok: true;
        mode: string;
        until: number | null;
    } | {
        ok: false;
        error: string;
    };
    humanModeSurface(): Array<{
        sessionId: string;
        mode: string;
        until: number | null;
    }>;
    private humanAllowsSpend;
    disarmSessions(reason: string, sessionId?: string): string[];
    reloadSessions(reason: string, sessionId?: string): string[];
    notifyCredentialsChanged(reason: string): void;
    private reconcileFrozenSessionsForChangedOrg;
    _reconcileFrozenSessionsForChangedOrg(): void;
    _sessionFrozenLineages(sessionId: string): number;
    _sessionPrimedLineages(sessionId: string): number;
    snapshotCurrentAccount(reason: string): Promise<void>;
    private isActiveOrg;
    private orgTokenMeta;
    private isRefreshDueByExpiry;
    private inFailureCooldown;
    private minRefreshIntervalElapsed;
    private recordRefreshSuccess;
    private recordRefreshFailure;
    private withFreshOrgToken;
    private refreshActiveOrg;
    private refreshVaultOrg;
    private handleOrg401;
    private resolveServedOrg;
    quotaHoldFor(sessionId: string, now?: number): {
        holding: boolean;
        orgId: string | null;
        util5h: number | null;
        util7d: number | null;
        threshold: number;
        thresholdBasis: StopLine["basis"];
        kaNeedToReset: number | null;
        resetAt: number | null;
        resetInSec: number | null;
        resetAt7d: number | null;
        enabled: boolean;
        lastRefusedAt: number | null;
    };
    private quotaStopLineFor;
    private getTokenForSession;
    private proactiveOrgSweep;
    _runOrgProactiveSweep(): Promise<void>;
    private seedOrgUsageFromQuotaStatus;
    private refreshOrgUsage;
    remeasureOrgUsage(orgQuery: string): Promise<{
        ok: true;
        orgId: string;
        windows: Array<{
            window: string;
            util: number | null;
            resetAt: string | null;
        }>;
        modelWeekly: Array<{
            model: string;
            util: number;
            resetAt: string | null;
        }>;
    } | {
        ok: false;
        orgId?: string;
        error: string;
        retryAfterSec?: number;
    }>;
    _refreshOrgUsage(): Promise<void>;
    _ageOrgUsageStart(ms: number): void;
    _setOrgUsage(r: OrgUsageReading): void;
    _getOrgUsage(orgId: string): OrgUsageReading | undefined;
    private onKaPartialRewrite;
    private workingAgentsNow;
    _seedSessionForTest(sessionId: string, orgId: string, lastTurnAt: number | null): void;
    _workingAgentsNow(now?: number): Map<string, number>;
    _onKaPartialRewriteForTest(sessionId: string, info: Parameters<ProxyClient["onKaPartialRewrite"]>[1]): void;
    private modelRules;
    private sessionRanOnOrg;
    private chooseOrgForNewSession;
    private gcSessionPins;
    _gcSessionPins(now?: number): void;
    _orgCooldown(orgId: string): {
        until: number;
        attempts: number;
        needsRelogin: boolean;
    } | undefined;
    _withFreshOrgToken(orgId: string, opts?: {
        force?: boolean;
        reason?: string;
    }): Promise<string | null>;
    _forceOrg401(orgId: string, failedToken: string): Promise<void>;
    switchSessionOrg(sessionId: string, orgQuery: string): Promise<{
        ok: true;
        orgId: string;
        orgName?: string;
        refreshed: boolean;
    } | {
        ok: false;
        error: string;
    }>;
    placementSurface(): {
        config: Record<string, unknown>;
        controller: Array<Record<string, unknown>>;
        evaluatedNow: Array<Record<string, unknown>>;
    };
    private evaluatePlacementNow;
    orgSurface(): {
        orgs: Array<{
            orgId: string;
            orgName?: string;
            accountEmail?: string;
            expiresAt: number | null;
            hasRefreshToken: boolean;
            capturedAt: number;
            lastVerifiedAt?: number;
            usage?: {
                measuredAt: number;
                exhausted: boolean;
                windows: Array<{
                    name: string;
                    util: number | null;
                    resetAt: number | null;
                }>;
            };
        }>;
        sessions: Array<{
            sessionId: string;
            pinnedOrg: string | null;
            servedOrg: string | null;
        }>;
    };
    orgTokenHealth(): {
        orgs: number;
        minOrgExpiresInSec: number | null;
        orgsExpired: number;
        orgsNeedRelogin: number;
    };
    private selectSessionToken;
    handleRequest(rawBody: ArrayBuffer | Uint8Array | string, headers: Record<string, string>, ctx: HandleRequestContext): Promise<Response>;
    private createEngine;
    private collectKaSnapshots;
    private persistKaSnapshots;
    private reviveKaSnapshots;
    private restorePinForRevivedSession;
    private static readonly AVOIDABLE_DROP_REASONS;
    private recordReviveDrop;
    private engineDoFetch;
    private parseSSEAndNotify;
    private kaHoldsWarmLineage;
    private assessCacheMiss;
    private commitPrefixHistory;
    private handleNetworkError;
}
export declare function quotaReturnsAtSec(rl: Pick<RateLimitSnapshot, "resetAt" | "resetAt7d" | "utilization5h" | "utilization7d" | "retryAfter">, nowSec: number): number | null;
export declare function quotaReturnsSource(rl: Pick<RateLimitSnapshot, "resetAt" | "resetAt7d" | "utilization5h" | "utilization7d" | "retryAfter">, nowSec: number): "retry_after" | "window_5h" | "window_7d" | "fallback_5h_reset" | "none";
export declare function parseRateLimitHeaders(headers: Headers): RateLimitSnapshot;
export declare function extractSessionIdFromBody(rawBody: ArrayBuffer | Uint8Array | string): string | null;
export declare function humanModeAllowsSpend(m: {
    mode: "auto" | "away-until" | "off";
    until: number | null;
} | undefined, now: number): boolean;
export declare function inspectLastUserMessage(body: unknown, marker: string): {
    isContinuation: boolean;
    hasMarker: boolean;
};
export { parseSSEToEvents as _parseKaResponseForTests };
declare function parseSSEToEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<StreamEvent>;
