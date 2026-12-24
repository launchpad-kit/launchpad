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
    set(token: string, keyAuthorization: string): void;
    delete(token: string): void;
    get(token: string): string | null;
}

export function createChallengeRegistry(): ChallengeRegistry {
    const tokens = new Map<string, string>();
    return {
        set(token, keyAuthorization) {
            tokens.set(token, keyAuthorization);
        },
        delete(token) {
            tokens.delete(token);
        },
        get(token) {
            return tokens.get(token) ?? null;
        },
    };
}
