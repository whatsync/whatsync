import { existsSync } from "node:fs";

/**
 * Stable, machine-readable error codes. Agents branch on these, so never rename one;
 * add a new code instead. Every code is listed in the README.
 */
export type ErrorCode =
    | "not_signed_in" // No saved sign-in and no WHATSYNC_API_KEY.
    | "session_expired" // The saved sign-in can no longer be renewed or was rejected.
    | "refresh_failed" // Renewing the sign-in failed for a temporary reason.
    | "api_key_rejected" // WHATSYNC_API_KEY is wrong or revoked.
    | "permission_denied" // Signed in, but not allowed to do this.
    | "payment_required" // The plan is paused or needs payment.
    | "rate_limited"
    | "invalid_input" // The server refused the options.
    | "usage_error" // Wrong options or words on the command line.
    | "unknown_command"
    | "not_found"
    | "chat_not_found"
    | "ambiguous_chat"
    | "tool_error" // The tool ran and reported a problem.
    | "network_error"
    | "server_error"
    | "bad_response"
    | "request_failed"
    | "invalid_config"
    | "login_failed"
    | "login_cancelled"
    | "login_timeout"
    | "file_error"
    | "logout_incomplete" // Signed out on this computer, but WhatSync did not confirm it ended the sign-in.
    | "internal_error";

export type Recovery = {
    /** What to do, in a word an agent can switch on: login, retry, update_billing... */
    action: string;
    /** A command that works as is, also for people who never installed the CLI. */
    command?: string;
    /** A page the person should open. */
    url?: string;
    /** True when a person must take part (open a browser, approve a code). */
    requires_person?: boolean;
    note?: string;
};

export type ErrorInfo = {
    code: ErrorCode;
    recovery?: Recovery;
    retryable?: boolean;
    httpStatus?: number;
    /** The server's own error code, when it sent one. */
    reason?: string;
    requestId?: string;
    retryAfterSeconds?: number;
    /** True when the request may have reached WhatSync, so a send could have gone out. */
    maybeSent?: boolean;
    details?: Record<string, unknown>;
    exitCode?: number;
};

/** An error whose message is safe and useful to show the person as is. */
export class CliError extends Error {
    readonly code: ErrorCode;
    readonly exitCode: number;
    readonly info: ErrorInfo;

    constructor(message: string, info: ErrorInfo | ErrorCode = "request_failed") {
        super(message);
        this.name = "CliError";
        this.info = typeof info === "string" ? { code: info } : info;
        this.code = this.info.code;
        this.exitCode = this.info.exitCode ?? 1;
    }
}

/**
 * How this copy of the CLI was started, so recovery commands work as printed:
 * someone who ran `npx -y whatsync` may not have a `whatsync` command at all.
 */
export function invocation(): string {
    const script = (process.argv[1] || "").replace(/\\/g, "/");
    if (/\/bunx-|\/\.bun\/install\/cache\//.test(script)) return "bunx whatsync";
    if (/\/(\.pnpm-store|pnpm\/dlx|dlx-)\//.test(script)) return "pnpm dlx whatsync";
    if (process.env.npm_command === "exec" || /\/_npx\//.test(script)) return "npx -y whatsync";
    return "whatsync";
}

/** A full command line, e.g. cmd("login") is "npx -y whatsync login" under npx. */
export const cmd = (args: string) => `${invocation()} ${args}`;

/** No browser can open here: an SSH session, a container, or Linux with no screen. */
export function likelyHeadless() {
    if (process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.CI) return true;
    if (existsSync("/.dockerenv") || existsSync("/run/.containerenv")) return true;
    return process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

/** The way back in after a missing, expired or rejected sign-in. */
export function loginRecovery(): Recovery {
    if (likelyHeadless()) {
        return {
            action: "login",
            command: cmd("login --no-browser"),
            requires_person: true,
            note: "Prints a short code and waits up to 10 minutes. The person opens the link it shows on any phone or computer and enters the code. Or set WHATSYNC_API_KEY.",
        };
    }
    return {
        action: "login",
        command: cmd("login"),
        requires_person: true,
        note: "Opens the browser and waits up to 10 minutes for the person to allow access. On a server or over SSH add --no-browser. Or set WHATSYNC_API_KEY.",
    };
}
