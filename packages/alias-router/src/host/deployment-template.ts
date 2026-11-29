// A pure matcher for the generated deployment (preview) hostname. It mirrors the controller and
// worker template rules so the router can recognise a fixed deployment pointer without importing
// the controller's service layer (and its database dependencies) into the router image.

export const DEFAULT_DEPLOYMENT_HOSTNAME_TEMPLATE = "{slug}-{id}-deploy";
// Existing deployments keep the hostname they were allocated under the previous default. The
// router matches both shapes while LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE is unset; an explicit
// template narrows matching to that one shape.
export const DEFAULT_LEGACY_DEPLOYMENT_HOSTNAME_TEMPLATE = "{slug}-{id}-preview";

const SLUG_PATTERN = "[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?";
const ID_PATTERN = "[a-z0-9]{10}";
const LITERAL = /^[a-z0-9-]*$/;
const TOKEN = /\{(slug|id)\}/g;
const MAX_SLUG_LENGTH = 40;
const MAX_ID_LENGTH = 10;
const MAX_DNS_LABEL_LENGTH = 63;
const MAX_HOSTNAME_LENGTH = 253;
// Hyphens in the third and fourth positions are reserved for internationalised names (xn--).
const RESERVED_LABEL = /^..--/;

export class DeploymentTemplateError extends Error {
    override name = "DeploymentTemplateError";
}

function literal(source: string, name: string): string {
    if (!LITERAL.test(source)) {
        throw new DeploymentTemplateError(
            `${name} literal text may hold only lowercase letters, digits and hyphens.`,
        );
    }
    return source;
}

function escape(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface DeploymentHostnameMatcher {
    readonly source: string;
    readonly pattern: RegExp;
    test(hostname: string): boolean;
}

/**
 * Parses one template label and appends the apps domain. The returned expression is anchored and
 * stateless: it matches exactly the generated deployment hosts, nothing else.
 */
export function parseDeploymentHostnameTemplate(
    source: string,
    appsDomain: string,
): DeploymentHostnameMatcher {
    if (source === "") throw new DeploymentTemplateError("The deployment template is empty.");
    if (/[A-Z]/.test(appsDomain) || appsDomain.length > MAX_HOSTNAME_LENGTH) {
        throw new DeploymentTemplateError("The apps domain is not a valid lowercase domain name.");
    }

    type Part = { kind: "slug" } | { kind: "id" } | { kind: "literal"; text: string };
    const parts: Part[] = [];
    const seen = new Set<string>();
    let last = 0;
    let literalLength = 0;
    for (const match of source.matchAll(TOKEN)) {
        const token = match[1]!;
        if (seen.has(token)) {
            throw new DeploymentTemplateError(`{${token}} must appear exactly once.`);
        }
        seen.add(token);
        const text = source.slice(last, match.index);
        if (text !== "") {
            parts.push({ kind: "literal", text: literal(text, "The deployment template") });
            literalLength += text.length;
        }
        parts.push(token === "slug" ? { kind: "slug" } : { kind: "id" });
        last = match.index + match[0].length;
    }
    const tail = source.slice(last);
    if (tail !== "") {
        parts.push({ kind: "literal", text: literal(tail, "The deployment template") });
        literalLength += tail.length;
    }
    if (!seen.has("slug") || !seen.has("id")) {
        throw new DeploymentTemplateError("The template needs both {slug} and {id}.");
    }

    const first = parts[0]!;
    const final = parts[parts.length - 1]!;
    if (first.kind === "literal" && first.text.startsWith("-")) {
        throw new DeploymentTemplateError("The label cannot start with a hyphen.");
    }
    if (final.kind === "literal" && final.text.endsWith("-")) {
        throw new DeploymentTemplateError("The label cannot end with a hyphen.");
    }
    if (first.kind === "literal" && RESERVED_LABEL.test(first.text)) {
        throw new DeploymentTemplateError(
            "The label cannot have hyphens in its third and fourth positions (reserved, as in xn--).",
        );
    }

    const worstLabel = literalLength + MAX_SLUG_LENGTH + MAX_ID_LENGTH;
    if (worstLabel > MAX_DNS_LABEL_LENGTH) {
        throw new DeploymentTemplateError(
            `The label can reach ${worstLabel} characters; DNS allows ${MAX_DNS_LABEL_LENGTH}.`,
        );
    }
    if (worstLabel + 1 + appsDomain.length > MAX_HOSTNAME_LENGTH) {
        throw new DeploymentTemplateError(
            "The hostname can exceed 253 characters with this domain.",
        );
    }

    const body = parts
        .map((part) =>
            part.kind === "slug"
                ? SLUG_PATTERN
                : part.kind === "id"
                  ? ID_PATTERN
                  : escape(part.text),
        )
        .join("");
    const pattern = new RegExp(`^${body}\\.${escape(appsDomain)}$`);
    return {
        source,
        pattern,
        test: (hostname) => pattern.test(hostname),
    };
}

/**
 * Combines one or more deployment templates into a single matcher. Used for the router's default
 * set (current template plus the legacy `-preview` shape); an explicit operator template is not
 * combined with it.
 */
export function matchDeploymentHostnames(
    matchers: readonly DeploymentHostnameMatcher[],
): DeploymentHostnameMatcher {
    if (matchers.length === 0) {
        throw new DeploymentTemplateError("At least one deployment template is required.");
    }
    if (matchers.length === 1) return matchers[0]!;
    const body = matchers
        .map((matcher) => matcher.pattern.source.replace(/^\^|\$$/g, ""))
        .join("|");
    const pattern = new RegExp(`^(?:${body})$`);
    return {
        source: matchers.map((matcher) => matcher.source).join(","),
        pattern,
        test: (hostname) => matchers.some((matcher) => matcher.test(hostname)),
    };
}
