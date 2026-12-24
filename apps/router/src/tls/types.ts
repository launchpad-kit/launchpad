export interface CertificateBundle {
    certPem: string;
    keyPem: string;
    expiresAt: Date;
    issuer?: string;
}

export interface CertificateProvider {
    readonly name: string;
    ensureCertificate(
        hostname: string,
        options: { signal: AbortSignal; forceRenew?: boolean },
    ): Promise<CertificateBundle>;
    revokeCertificate?(hostname: string, signal: AbortSignal): Promise<void>;
}

export interface ChallengeRegistry {
    set(hostname: string, token: string, keyAuthorization: string): void;
    delete(hostname: string, token: string): void;
    get(hostname: string, token: string): string | null;
}

export function createChallengeRegistry(): ChallengeRegistry {
    const tokens = new Map<string, string>();
    const key = (hostname: string, token: string) => `${hostname.trim().toLowerCase()}\0${token}`;
    return {
        set(hostname, token, keyAuthorization) {
            tokens.set(key(hostname, token), keyAuthorization);
        },
        delete(hostname, token) {
            tokens.delete(key(hostname, token));
        },
        get(hostname, token) {
            return tokens.get(key(hostname, token)) ?? null;
        },
    };
}
