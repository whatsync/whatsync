import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { baseUrl, configDir, credential, send, userAgent } from "./auth";
import { CliError, cmd, loginRecovery } from "./errors";

export type JsonSchema = {
    type?: string | string[];
    description?: string;
    enum?: unknown[];
    format?: string;
    items?: JsonSchema;
    properties?: Record<string, JsonSchema>;
    required?: string[];
    anyOf?: JsonSchema[];
    minimum?: number;
    maximum?: number;
    default?: unknown;
};
export type Tool = {
    name: string;
    title?: string;
    description: string;
    annotations: { readOnlyHint?: boolean; destructiveHint?: boolean };
    inputSchema: JsonSchema;
};
export type ToolResult = { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cachePath = () => join(configDir(), "tools-cache.json");
// Tells API keys apart without keeping any part of one: a one-way digest, never its characters.
const cacheKey = () => `${baseUrl()}|${process.env.WHATSYNC_API_KEY ? `key:sha256:${createHash("sha256").update(process.env.WHATSYNC_API_KEY).digest("hex").slice(0, 32)}` : "login"}`;

async function request(path: string, init: { method: string; body?: unknown }, retried = false): Promise<Response> {
    const token = await credential(retried);
    // A dropped connection may come after the request left this computer.
    const response = await send(path, {
        method: init.method,
        headers: {
            Authorization: `Bearer ${token}`,
            "User-Agent": userAgent(),
            Accept: "application/json",
            ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }, init.method !== "GET");
    // An access token can be revoked or expire early; a fresh one fixes that once.
    if (response.status === 401 && !retried && !process.env.WHATSYNC_API_KEY) return request(path, init, true);
    return response;
}

type ErrorBody = {
    error?: string | { code?: string; message?: string; billing_url?: string; upgrade_url?: string; retry_after?: number };
    message?: string;
    details?: { path?: (string | number)[]; message?: string }[];
};

/** Turns a refused request into one CliError with a stable code and a way forward. */
async function failure(response: Response): Promise<never> {
    const body = await response.json().catch(() => ({})) as ErrorBody;
    const error = typeof body.error === "object" ? body.error : undefined;
    const reason = error?.code ?? (typeof body.error === "string" ? body.error : undefined);
    const status = response.status;
    const base = { httpStatus: status, reason, requestId: response.headers.get("x-request-id") ?? undefined };
    const apiKey = Boolean(process.env.WHATSYNC_API_KEY);
    if (status === 401) {
        if (apiKey) throw new CliError("WHATSYNC_API_KEY was rejected. Check that the key is correct and not revoked.", {
            ...base, code: "api_key_rejected",
            recovery: { action: "replace_api_key", url: `${baseUrl()}/dashboard`, requires_person: true, note: `Create a new key, or unset WHATSYNC_API_KEY and run ${cmd("login")}.` },
        });
        throw new CliError("Your sign-in is no longer valid.", { ...base, code: "session_expired", recovery: loginRecovery() });
    }
    if (status === 402 || reason === "payment_failed") {
        throw new CliError(error?.message || body.message || "Your WhatSync plan needs a payment.", {
            ...base, code: "payment_required",
            recovery: { action: "update_billing", url: error?.billing_url || `${baseUrl()}/billing`, requires_person: true },
        });
    }
    if (status === 403) {
        if (error?.upgrade_url) throw new CliError(error.message || "Your plan does not include this.", { ...base, code: "permission_denied", recovery: { action: "upgrade_plan", url: error.upgrade_url, requires_person: true } });
        if (apiKey) throw new CliError(error?.message || "WHATSYNC_API_KEY does not allow this.", { ...base, code: "permission_denied", recovery: { action: "replace_api_key", url: `${baseUrl()}/dashboard`, requires_person: true } });
        throw new CliError("Your sign-in does not allow this. Sign in again and allow all permissions.", { ...base, code: "permission_denied", recovery: loginRecovery() });
    }
    if (status === 429) {
        const wait = Number(response.headers.get("retry-after") || error?.retry_after) || 60;
        throw new CliError(`Too many requests. Try again in ${wait} seconds.`, { ...base, code: "rate_limited", retryable: true, retryAfterSeconds: wait, recovery: { action: "retry", note: `Wait ${wait} seconds first.` } });
    }
    if (status === 400 && body.details?.length) {
        throw new CliError(`Invalid input:\n${body.details.map(d => `  ${d.path?.join(".") || "input"}: ${d.message}`).join("\n")}`, {
            ...base, code: "invalid_input", details: { fields: body.details.map(d => ({ path: d.path?.join(".") || "input", message: d.message })) },
        });
    }
    const message = error?.message || body.message || reason || `Request failed with HTTP ${status}.`;
    if (status === 400 || status === 422) throw new CliError(message, { ...base, code: "invalid_input" });
    if (status === 404) throw new CliError(message, { ...base, code: "not_found" });
    // A server error can come after the work was done, so a send may have gone out.
    if (status >= 500) throw new CliError(message, { ...base, code: "server_error", retryable: true, maybeSent: true, recovery: { action: "retry", note: "Try again in a moment." } });
    throw new CliError(message, { ...base, code: "request_failed" });
}

async function readJson<T>(response: Response): Promise<T> {
    try {
        return await response.json() as T;
    } catch {
        throw new CliError(`${new URL(baseUrl()).host} sent a reply the CLI could not read (HTTP ${response.status}).`, { code: "bad_response", httpStatus: response.status, retryable: true, maybeSent: true });
    }
}

function readToolCache() {
    let cached: { key: string; at: number; tools: Tool[] };
    try {
        cached = JSON.parse(readFileSync(cachePath(), "utf8"));
    } catch { return; }
    // Versions through 0.2.0 stored up to six characters of the key. Discard that cache
    // before any network request, including a forced refresh that may never succeed.
    if (typeof cached?.key === "string" && /\|key:[\s\S]{1,6}$/.test(cached.key)) {
        try {
            clearToolCache();
        } catch {
            throw new CliError("Could not clear an old tools-cache.json containing part of an API key. Check its permissions.", "file_error");
        }
        return;
    }
    return cached;
}

export async function listTools(fresh = false): Promise<Tool[]> {
    const cached = readToolCache();
    if (!fresh && cached?.key === cacheKey() && Date.now() - cached.at < CACHE_TTL_MS && Array.isArray(cached.tools)) return cached.tools;
    const response = await request("/api/agent/tools", { method: "GET" });
    if (!response.ok) await failure(response);
    const { tools } = await readJson<{ tools: Tool[] }>(response);
    try {
        mkdirSync(configDir(), { recursive: true, mode: 0o700 });
        writeFileSync(cachePath(), JSON.stringify({ key: cacheKey(), at: Date.now(), tools }), { mode: 0o600 });
        if (process.platform !== "win32") chmodSync(cachePath(), 0o600);
    } catch { /* Caching is only a speed-up. */ }
    return tools;
}

export function clearToolCache() {
    rmSync(cachePath(), { force: true });
}

export async function findTool(name: string): Promise<Tool | undefined> {
    return (await listTools()).find(t => t.name === name) ?? (await listTools(true)).find(t => t.name === name);
}

export async function callTool(name: string, input: Record<string, unknown>): Promise<ToolResult> {
    const response = await request(`/api/agent/tools/${encodeURIComponent(name)}`, { method: "POST", body: input });
    // 422 carries a normal tool result whose isError explains what went wrong.
    if (!response.ok && response.status !== 422) {
        if (response.status === 404) clearToolCache();
        await failure(response);
    }
    return await readJson<ToolResult>(response);
}
