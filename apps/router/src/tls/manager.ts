import type tls from "node:tls";
import { admittedHostname, hostnameSchema, type RouterStore } from "@launchpad-kit/alias-router";
import type { CertificateStore } from "./cert-store";
import type { CertificateBundle, CertificateProvider } from "./types";

const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;
const DEFAULT_BACKOFF_BASE_MS = 30_000;
const DEFAULT_BACKOFF_MAX_MS = 60 * 60 * 1000;

export interface TlsManagerOptions {
    store: RouterStore;
    appsDomain: string;
    certStore: CertificateStore;
    provider: CertificateProvider;
    defaultContext?: tls.SecureContext | null;
    reconcileIntervalMs?: number;
    backoffBaseMs?: number;
    backoffMaxMs?: number;
    now?: () => number;
    onCertificateStatus?: (
        hostname: string,
        status: "active" | "failed",
        error?: string | null,
    ) => void;
}

export class TlsManager {
    #store: RouterStore;
    #appsDomain: string;
    #certStore: CertificateStore;
    #provider: CertificateProvider;
    #defaultContext: tls.SecureContext | null;
    #inFlight = new Map<string, Promise<CertificateBundle>>();
    #backoff = new Map<string, { failures: number; retryAfter: number }>();
    #backoffBaseMs: number;
    #backoffMaxMs: number;
    #now: () => number;
    #timer: ReturnType<typeof setInterval> | null = null;
    #abort = new AbortController();
    #onStatus?: TlsManagerOptions["onCertificateStatus"];

    constructor(options: TlsManagerOptions) {
        this.#store = options.store;
        this.#appsDomain = options.appsDomain;
        this.#certStore = options.certStore;
        this.#provider = options.provider;
        this.#defaultContext = options.defaultContext ?? null;
        this.#backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
        this.#backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
        this.#now = options.now ?? (() => Date.now());
        this.#onStatus = options.onCertificateStatus;
    }

    #isBackedOff(hostname: string): boolean {
        const entry = this.#backoff.get(hostname);
        return entry !== undefined && this.#now() < entry.retryAfter;
    }

    isAllowedHostname(servername: string): boolean {
        const normalized = servername.trim().toLowerCase();
        if (!hostnameSchema.safeParse(normalized).success) return false;
        try {
            return (
                admittedHostname(normalized, this.#appsDomain) ||
                this.#store.isActiveCustomDomain(normalized)
            );
        } catch {
            return false;
        }
    }

    /**
     * `node:https` `SNICallback`: serves cached SecureContext for verified custom domains
     * immediately; falls back to the default context if not yet provisioned, and kicks off
     * background issuance for allowed custom domains when a provider is active.
     */
    sniCallback = (
        servername: string,
        cb: (err: Error | null, ctx?: tls.SecureContext) => void,
    ): void => {
        const normalized = servername.trim().toLowerCase();
        const cached = this.#certStore.getSecureContext(normalized);
        if (cached) {
            cb(null, cached);
            return;
        }
        if (
            this.#provider.name !== "none" &&
            !this.#isBackedOff(normalized) &&
            this.isAllowedHostname(normalized) &&
            !admittedHostname(normalized, this.#appsDomain)
        ) {
            void this.ensureHostname(normalized).catch(() => undefined);
        }
        cb(null, this.#defaultContext ?? undefined);
    };

    ensureHostname(hostname: string, forceRenew = false): Promise<CertificateBundle> {
        const normalized = hostname.trim().toLowerCase();
        const existing = this.#inFlight.get(normalized);
        if (existing) return existing;

        const work = (async () => {
            try {
                const bundle = await this.#provider.ensureCertificate(normalized, {
                    signal: this.#abort.signal,
                    forceRenew,
                });
                this.#certStore.put(normalized, bundle);
                this.#backoff.delete(normalized);
                this.#onStatus?.(normalized, "active", null);
                return bundle;
            } catch (error) {
                const prev = this.#backoff.get(normalized)?.failures ?? 0;
                const failures = prev + 1;
                const delayMs = Math.min(
                    this.#backoffBaseMs * 2 ** (failures - 1),
                    this.#backoffMaxMs,
                );
                this.#backoff.set(normalized, {
                    failures,
                    retryAfter: this.#now() + delayMs,
                });
                const message = error instanceof Error ? error.message : String(error);
                this.#onStatus?.(normalized, "failed", message);
                throw error;
            } finally {
                this.#inFlight.delete(normalized);
            }
        })();
        this.#inFlight.set(normalized, work);
        return work;
    }

    async reconcile(): Promise<void> {
        if (this.#provider.name === "none" || this.#abort.signal.aborted) return;
        let active: string[];
        try {
            active = this.#store.listActiveCustomDomains();
        } catch {
            return;
        }
        for (const hostname of active) {
            if (this.#abort.signal.aborted) break;
            if (this.#isBackedOff(hostname)) continue;
            if (this.#certStore.needsRenewal(hostname, this.#now())) {
                await this.ensureHostname(hostname).catch(() => undefined);
            }
        }
    }

    start(intervalMs = DEFAULT_RECONCILE_INTERVAL_MS): void {
        if (this.#timer || this.#provider.name === "none") return;
        void this.reconcile();
        this.#timer = setInterval(() => {
            void this.reconcile();
        }, intervalMs);
    }

    stop(): void {
        this.#abort.abort();
        if (this.#timer) {
            clearInterval(this.#timer);
            this.#timer = null;
        }
    }
}
