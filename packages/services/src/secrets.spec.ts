import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, parseSecretsKeyring, SecretsError } from "./secrets";

const KEY_1 = "a".repeat(64);
const KEY_2 = "b".repeat(64);

describe("secrets keyring & AES-256-GCM envelope", () => {
    it("round-trips secrets and supports zero-downtime key rotation", () => {
        const kr1 = parseSecretsKeyring(`k1:${KEY_1}`);
        const aad = "org-1:proj-1:API_TOKEN";
        const encrypted = encryptSecret(kr1, "super-secret-token", aad);
        expect(encrypted.keyId).toBe("k1");
        expect(encrypted.ciphertext).not.toContain("super-secret-token");
        expect(decryptSecret(kr1, encrypted.keyId, encrypted.ciphertext, aad)).toBe(
            "super-secret-token",
        );

        // Rotate: k2 becomes active, k1 remains readable.
        const kr2 = parseSecretsKeyring(`k2:${KEY_2}\nk1:${KEY_1}`);
        expect(kr2.activeKeyId).toBe("k2");
        expect(decryptSecret(kr2, encrypted.keyId, encrypted.ciphertext, aad)).toBe(
            "super-secret-token",
        );
        const encrypted2 = encryptSecret(kr2, "new-secret", aad);
        expect(encrypted2.keyId).toBe("k2");
        expect(decryptSecret(kr2, encrypted2.keyId, encrypted2.ciphertext, aad)).toBe("new-secret");
    });

    it("rejects wrong AAD, tampered ciphertext, and unknown key IDs", () => {
        const kr = parseSecretsKeyring(`k1:${KEY_1}`);
        const aad = "org-1:proj-1:DB_URL";
        const { keyId, ciphertext } = encryptSecret(kr, "postgres://...", aad);

        expect(() => decryptSecret(kr, keyId, ciphertext, "org-2:proj-1:DB_URL")).toThrow(
            SecretsError,
        );
        expect(() => decryptSecret(kr, "missing", ciphertext, aad)).toThrow(SecretsError);
        const parts = ciphertext.split(":");
        const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:AAAA${parts[3]!.slice(4)}`;
        expect(() => decryptSecret(kr, keyId, tampered, aad)).toThrow(SecretsError);
    });
});
