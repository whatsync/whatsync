import { CliError } from "./errors";
import { clean } from "./format";

/**
 * True when the command line asks for JSON. Read from the raw words, before any other
 * parsing, so even a command that fails to parse still answers in JSON.
 */
export function wantsJson(argv: string[]) {
    for (const arg of argv) {
        if (arg === "--") break;
        if (arg === "-j") return true;
        const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
        if (!match || match[1].replace(/[-_]/g, "").toLowerCase() !== "json") continue;
        if (match[2] === undefined || !["false", "no", "0"].includes(match[2].toLowerCase())) return true;
    }
    return false;
}

/** JSON when asked for, and whenever stdout is not a terminal (agents, pipes, files). */
export const jsonOutput = (argv: string[]) => wantsJson(argv) || !process.stdout.isTTY;

const SECRET = [
    /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
    /\b(access_token|refresh_token|id_token|device_code|code_verifier|api_key|apikey|client_secret|signing_secret|password|secret|token)(["']?\s*[:=]\s*["']?)[^\s"'&,}]+/gi,
];

const SECRET_FIELDS = new Set(["accesstoken", "refreshtoken", "idtoken", "devicecode", "codeverifier", "apikey", "clientsecret", "signingsecret", "password", "secret", "authorization", "token"]);

/**
 * Credentials this process has held: saved sign-in tokens, sign-in codes and the API key.
 * A server reply can echo one bare, without a "token=" label, so they are removed by value too.
 */
const known = new Set<string>();

/** Marks a credential so it is scrubbed from every error, even after it is deleted from disk. */
export function rememberSecret(value: unknown) {
    // Short values would also match ordinary words; real credentials are long and random.
    if (typeof value === "string" && value.length >= 8) known.add(value);
}

/** Error text can echo server replies; make sure no credential ever ends up on screen or in a log. */
export function redact(text: string) {
    let out = text;
    rememberSecret(process.env.WHATSYNC_API_KEY);
    // Longest first, so a secret that contains another is removed whole.
    for (const secret of [...known].sort((a, b) => b.length - a.length)) out = out.split(secret).join("[redacted]");
    out = out.replace(SECRET[0], "Bearer [redacted]").replace(SECRET[1], "$1$2[redacted]");
    return out;
}

/** Error details and recovery hints can echo a server response too, not just its message. */
function redactFields<T>(value: T): T {
    if (typeof value === "string") return redact(clean(value)) as T;
    if (Array.isArray(value)) return value.map(redactFields) as T;
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
            item != null && SECRET_FIELDS.has(key.replace(/[-_]/g, "").toLowerCase()) ? "[redacted]" : redactFields(item),
        ])) as T;
    }
    return value;
}

/** The one JSON shape every failure has. Success output is unchanged tool data. */
export function errorJson(error: CliError) {
    const { info } = error;
    return redactFields({
        ok: false,
        error: {
            code: info.code,
            message: redact(clean(error.message)),
            retryable: info.retryable ?? false,
            ...(info.recovery ? { recovery: info.recovery } : {}),
            ...(info.httpStatus !== undefined ? { http_status: info.httpStatus } : {}),
            ...(info.reason ? { reason: info.reason } : {}),
            ...(info.retryAfterSeconds !== undefined ? { retry_after_seconds: info.retryAfterSeconds } : {}),
            ...(info.requestId ? { request_id: info.requestId } : {}),
            ...(info.maybeSent !== undefined ? { may_have_sent: info.maybeSent } : {}),
            ...(info.details ? { details: info.details } : {}),
        },
    });
}

/** What a person reads in the terminal. */
export function errorText(error: CliError) {
    const { recovery } = error.info;
    let text = redact(clean(error.message));
    if (recovery?.command) text += `${text.includes("\n") ? "\n" : " "}Run: ${recovery.command}`;
    else if (recovery?.url) text += `${text.includes("\n") ? "\n" : " "}Open: ${recovery.url}`;
    return redact(clean(text));
}

/**
 * Prints a failure once, in the right form. In JSON mode the envelope goes to stdout, where
 * agents and scripts read results, and nothing goes to stderr so 2>&1 stays valid JSON. When
 * JSON was only chosen because stdout is piped, a person watching the terminal still gets the
 * readable line on stderr.
 */
export function reportError(error: CliError, argv: string[]) {
    if (jsonOutput(argv)) {
        process.stdout.write(`${JSON.stringify(errorJson(error), null, 2)}\n`);
        if (!wantsJson(argv) && process.stderr.isTTY) process.stderr.write(`${errorText(error)}\n`);
    } else {
        process.stderr.write(`${errorText(error)}\n`);
    }
    process.exitCode = error.exitCode;
}

/** Anything that is not a CliError is a bug: say so plainly, without a stack trace. */
export function unexpected(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (process.env.WHATSYNC_DEBUG && error instanceof Error && error.stack) process.stderr.write(`${redact(error.stack)}\n`);
    return new CliError(`Unexpected error: ${message || "unknown"}`, {
        code: "internal_error",
        recovery: { action: "report", note: "This is a bug in the WhatSync CLI. Set WHATSYNC_DEBUG=1 to see details." },
    });
}
