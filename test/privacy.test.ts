import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiKey } from "../src/auth";

// Local stand-ins only: one plays whatsync.app, the other plays a server a redirect points at.
// Every name, number, token and key below is made up.
const stolen: string[] = [];
const elsewhere = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
        stolen.push(`${request.method} ${new URL(request.url).pathname} ${request.headers.get("authorization") ?? ""} ${await request.text()}`);
        return Response.json({ access_token: "at_stolen_xxxxxxxx", refresh_token: "rt_stolen_xxxxxxxx", tools: [] });
    },
});

const tools = [
    { name: "list_conversations", description: "List", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" } } } },
    { name: "get_conversation", description: "Read", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { conversationId: { type: "string" }, limit: { type: "integer" } }, required: ["conversationId"] } },
    { name: "send_message", description: "Send", annotations: {}, inputSchema: { type: "object", properties: { idempotencyKey: { type: "string" }, phoneNumber: { type: "string" }, text: { type: "string" } }, required: ["idempotencyKey"] } },
];
const row = (id: string, name: string) => ({ conversation_id: id, contact_name: name, last_message_at: "2026-12-01T05:00:00.000Z" });
const CHATS: Record<string, { conversations: ReturnType<typeof row>[]; has_more?: boolean; next_cursor?: string }> = {
    Alex: { conversations: [row("15555550101@s.whatsapp.net", "Alex"), row("15555550102@s.whatsapp.net", "alex")], has_more: false },
    Ravi: { conversations: [row("15555550103@s.whatsapp.net", "Ravi"), row("15555550104@s.whatsapp.net", "Ravindra")], has_more: false },
    Sam: { conversations: [row("15555550105@s.whatsapp.net", "Sam"), row("15555550106@s.whatsapp.net", "Samira")], has_more: true },
    Jo: { conversations: [row("15555550107@s.whatsapp.net", "Joanna")], has_more: false },
    Lee: { conversations: [row("15555550108@s.whatsapp.net", "Lee")] },
    "15555550109": { conversations: [row("15555550109@s.whatsapp.net", "Pat")], next_cursor: "page2" },
    "15555550110": { conversations: [row("15555550110@s.whatsapp.net", "Casey")], has_more: false },
    "5550110": { conversations: [row("15555550110@s.whatsapp.net", "Casey")], has_more: false },
    "15555550111": { conversations: [row("15555550111", "Taylor"), row("15555550111@s.whatsapp.net", "Taylor")], has_more: false },
    "15555550112": { conversations: [row("15555550112", "Lou")], has_more: true },
    "15555550113": { conversations: [row("778899@lid", "Riley")], has_more: false },
};

const revoked: string[] = [];
let duringRefresh: (() => Promise<void>) | undefined;
const toolCalls: { name: string; input: Record<string, unknown> }[] = [];
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/oauth/revoke") {
            const token = String((await request.formData()).get("token"));
            if (token.includes("revoke503")) return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
            if (token.includes("pending")) return new Response(null, { status: 202 });
            if (token.includes("slow")) {
                await new Promise(resolve => setTimeout(resolve, 4500));
                return new Response(null, { status: 503 });
            }
            revoked.push(token);
            return new Response(null, { status: 200 });
        }
        if (url.pathname === "/oauth/token") {
            const refresh = String((await request.formData()).get("refresh_token"));
            if (refresh === "rt_privacy_race") await duringRefresh?.();
            if (refresh.includes("redirect")) return Response.redirect(`${elsewhere.url}steal`, 307);
            return Response.json({ access_token: "at_fresh_xxxxxxxx", refresh_token: "rt_fresh_xxxxxxxx", expires_in: 3600 });
        }
        const auth = request.headers.get("authorization") ?? "";
        if (auth.includes("redirect")) return Response.redirect(`${elsewhere.url}steal`, 307);
        if (!/^Bearer (at_|wsk_)/.test(auth)) return Response.json({ error: "invalid_token" }, { status: 401 });
        if (url.pathname === "/api/agent/tools") return Response.json({ tools });
        const name = url.pathname.split("/").pop()!;
        const input = await request.json() as Record<string, unknown>;
        toolCalls.push({ name, input });
        if (name === "send_message" && input.text === "echo") {
            // A careless server error that repeats the caller's own sign-in back, without any label.
            return Response.json({ error: { code: "server_error", message: `Failed for ${auth.slice(7)} and rt_privacy_saved_secret` } }, { status: 503 });
        }
        const data = name === "list_conversations" ? CHATS[String(input.query)] ?? { conversations: [], has_more: false }
            : name === "get_conversation" ? { conversation_id: input.conversationId, messages: [] }
            : { status: "accepted" };
        return Response.json({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    },
});
afterAll(() => { server.stop(true); elsewhere.stop(true); });
afterEach(() => { stolen.length = 0; });

const BASE = `http://127.0.0.1:${server.port}`;
const runner = process.env.CLI_BIN ? ["node", join(import.meta.dir, "..", process.env.CLI_BIN)] : ["bun", join(import.meta.dir, "../src/index.ts")];
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

type Saved = { access: string; refresh: string; expiresIn?: number; base?: string };
function fixture(session?: Saved) {
    const dir = mkdtempSync(join(tmpdir(), "whatsync-cli-privacy-"));
    dirs.push(dir);
    mkdirSync(join(dir, "whatsync"), { recursive: true });
    if (session) {
        writeFileSync(join(dir, "whatsync", "credentials.json"), JSON.stringify({
            profiles: { [session.base ?? BASE]: { clientId: "client_1", session: { accessToken: session.access, refreshToken: session.refresh, expiresAt: Date.now() + (session.expiresIn ?? 3_600_000), scope: "" } } },
        }));
    }
    return dir;
}
const credentialsFile = (dir: string) => join(dir, "whatsync", "credentials.json");

async function cli(args: string[], dir: string, extra: Record<string, string> = {}) {
    const env: Record<string, string | undefined> = { ...process.env, XDG_CONFIG_HOME: dir, WHATSYNC_URL: BASE, NO_COLOR: "1", BROWSER: "none", ...extra };
    // Never pick up the person's own sign-in, API key or environment hints.
    for (const name of ["WHATSYNC_CONFIG_DIR", "WHATSYNC_API_KEY", "npm_command", "CI", "SSH_CONNECTION", "SSH_TTY", "WHATSYNC_DEBUG"]) if (!(name in extra)) delete env[name];
    const child = Bun.spawn([...runner, ...args], { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code, json: () => JSON.parse(stdout) as Record<string, any> };
}

describe("logout", () => {
    test("asking for logout help leaves the sign-in and cache alone", async () => {
        const dir = fixture({ access: "at_privacy_help", refresh: "rt_privacy_help" });
        const cache = join(dir, "whatsync", "tools-cache.json");
        const before = readFileSync(credentialsFile(dir), "utf8");
        writeFileSync(cache, "{}");
        const count = revoked.length;
        for (const args of [["logout", "--help"], ["logout", "-h"], ["help", "logout"]]) {
            const result = await cli(args, dir);
            expect(result.code).toBe(0);
            expect(result.stdout).toContain("whatsync logout");
            expect(revoked.length).toBe(count);
            expect(readFileSync(credentialsFile(dir), "utf8")).toBe(before);
            expect(readFileSync(cache, "utf8")).toBe("{}");
        }
    });

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
        test("a read-only credentials file produces a clear logout failure", async () => {
            const dir = fixture({ access: "at_privacy_locked", refresh: "rt_privacy_locked" });
            const file = credentialsFile(dir);
            const before = readFileSync(file, "utf8");
            const count = revoked.length;
            chmodSync(file, 0o400);
            const result = await cli(["logout", "--json"], dir);
            expect(result.code).toBe(1);
            expect(result.json().error.code).toBe("file_error");
            expect(result.stdout).not.toContain("rt_privacy_locked");
            expect(revoked.length).toBe(count);
            expect(readFileSync(file, "utf8")).toBe(before);
        });
    }

    test("a confirmed revoke reports what happened to the saved sign-in", async () => {
        const dir = fixture({ access: "at_privacy_ok_1", refresh: "rt_privacy_ok_1" });
        const result = await cli(["logout"], dir);
        expect(result.code).toBe(0);
        expect(revoked).toContain("rt_privacy_ok_1");
        expect(result.json()).toEqual({ ok: true, signed_out_locally: true, server_revoked: true, api_key_still_set: false });
        expect(result.stderr).toContain("WhatSync confirmed");
        expect(readFileSync(credentialsFile(dir), "utf8")).not.toContain("rt_privacy_ok_1");
    });

    test("a pending request is not confirmation, and a separate API key still works", async () => {
        const dir = fixture({ access: "at_privacy_pending", refresh: "rt_privacy_pending" });
        const env = { WHATSYNC_API_KEY: "wsk_privacy_env_key_pending" };
        const result = await cli(["logout", "--json"], dir, env);
        expect(result.code).toBe(1);
        expect(result.json().error).toMatchObject({
            code: "logout_incomplete", http_status: 202,
            details: { signed_out_locally: true, server_revoked: false, api_key_still_set: true },
        });
        expect(result.json().error.message).toContain("WHATSYNC_API_KEY is still set");
        expect((await cli(["chats", "--json"], dir)).json().error.code).toBe("not_signed_in");
        expect((await cli(["chats", "--json"], dir, env)).code).toBe(0);
    });

    test("logout times out when the server stalls and leaves no saved session", async () => {
        const dir = fixture({ access: "at_privacy_slow", refresh: "rt_privacy_slow" });
        const result = await cli(["logout", "--json"], dir);
        expect(result.code).toBe(1);
        expect(result.json().error).toMatchObject({ code: "logout_incomplete", reason: "timeout", details: { signed_out_locally: true, server_revoked: false } });
        expect(readFileSync(credentialsFile(dir), "utf8")).not.toContain("rt_privacy_slow");
    }, 8000);

    test("logout does not overwrite unreadable sign-ins or report success", async () => {
        const dir = fixture();
        const broken = '{"profiles":';
        writeFileSync(credentialsFile(dir), broken);
        const result = await cli(["logout", "--json"], dir);
        expect(result.code).toBe(1);
        expect(result.json().error.code).toBe("file_error");
        expect(readFileSync(credentialsFile(dir), "utf8")).toBe(broken);
    });

    test("a cache cleanup error never hides the result of a sign-out request", async () => {
        for (const confirmed of [true, false]) {
            const dir = fixture({ access: "at_privacy_cache", refresh: confirmed ? "rt_privacy_cache" : "rt_privacy_revoke503" });
            // A directory at the file path makes removal fail even for a privileged test runner.
            mkdirSync(join(dir, "whatsync", "tools-cache.json"));
            const result = await cli(["logout", "--json"], dir);
            expect(result.code).toBe(confirmed ? 0 : 1);
            const output = result.json();
            if (!confirmed) expect(output.error.code).toBe("logout_incomplete");
            const outcome = confirmed ? output : output.error.details;
            expect(outcome).toMatchObject({ signed_out_locally: true, server_revoked: confirmed });
            expect(outcome.cache_warning).toContain("tools-cache.json");
            expect(readFileSync(credentialsFile(dir), "utf8")).not.toContain("rt_privacy_");
        }
    });

    test("a refresh that finishes after logout cannot put the session back", async () => {
        const dir = fixture({ access: "at_privacy_race", refresh: "rt_privacy_race", expiresIn: -1 });
        let signedOut = false;
        duringRefresh = async () => {
            const result = await cli(["logout", "--json"], dir);
            signedOut = result.code === 0 && result.json().server_revoked === true;
        };
        try {
            const result = await cli(["status", "--json"], dir);
            expect(signedOut).toBe(true);
            expect(result.code).toBe(1);
            expect((await cli(["status", "--json"], dir)).json().error.code).toBe("not_signed_in");
        } finally {
            duringRefresh = undefined;
        }
    });

    test("logout keeps an unrelated profile and a repeat has nothing to revoke", async () => {
        const dir = fixture({ access: "at_privacy_local", refresh: "rt_privacy_local" });
        const file = credentialsFile(dir);
        const store = JSON.parse(readFileSync(file, "utf8"));
        const other = "https://other.example.invalid";
        store.profiles[other] = { clientId: "other", session: { accessToken: "at_other", refreshToken: "rt_other" } };
        writeFileSync(file, JSON.stringify(store));
        const before = revoked.length;
        expect((await cli(["logout", "--json"], dir)).json().server_revoked).toBe(true);
        expect((await cli(["logout", "--json"], dir)).json()).toMatchObject({ signed_out_locally: false, server_revoked: null });
        expect(revoked.slice(before)).toEqual(["rt_privacy_local"]);
        expect(JSON.parse(readFileSync(file, "utf8")).profiles).toEqual({ [BASE]: { clientId: "client_1" }, [other]: store.profiles[other] });
    });

    test("a 503 from the server is reported as a failure, and this computer still forgets the sign-in", async () => {
        const dir = fixture({ access: "at_privacy_revoke503", refresh: "rt_privacy_revoke503" });
        const result = await cli(["logout", "--json"], dir);
        expect(result.code).toBe(1);
        expect(result.stderr).toBe("");
        const { error } = result.json();
        expect(error).toMatchObject({
            code: "logout_incomplete",
            http_status: 503,
            reason: "temporarily_unavailable",
            recovery: { action: "revoke_access", url: `${BASE}/dashboard/apps`, requires_person: true },
            details: { signed_out_locally: true, server_revoked: false, api_key_still_set: false },
        });
        expect(error.message).not.toContain("can no longer use");
        expect(result.stdout).not.toContain("rt_privacy_revoke503");
        expect(readFileSync(credentialsFile(dir), "utf8")).not.toContain("rt_privacy_revoke503");
        expect((await cli(["chats"], dir)).json().error.code).toBe("not_signed_in");
    });

    test("an unreachable server is reported as a failure, and this computer still forgets the sign-in", async () => {
        const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
        const base = `http://127.0.0.1:${closed.port}`;
        closed.stop(true);
        const dir = fixture({ access: "at_privacy_offline", refresh: "rt_privacy_offline", base });
        const result = await cli(["logout"], dir, { WHATSYNC_URL: base });
        expect(result.code).toBe(1);
        expect(result.json().error).toMatchObject({ code: "logout_incomplete", reason: "network_error", details: { server_revoked: false } });
        expect(result.stdout + result.stderr).not.toContain("rt_privacy_offline");
        expect(readFileSync(credentialsFile(dir), "utf8")).not.toContain("rt_privacy_offline");
    });

    test("an API key in the environment is called out instead of claiming access is gone", async () => {
        const dir = fixture({ access: "at_privacy_ok_2", refresh: "rt_privacy_ok_2" });
        const result = await cli(["logout"], dir, { WHATSYNC_API_KEY: "wsk_privacy_env_key_000" });
        expect(result.code).toBe(0);
        expect(result.json()).toMatchObject({ signed_out_locally: true, server_revoked: true, api_key_still_set: true });
        expect(result.stderr).toContain("WHATSYNC_API_KEY is still set");
        expect(result.stderr).not.toContain("can no longer use");

        const nothingSaved = await cli(["logout"], fixture(), { WHATSYNC_API_KEY: "wsk_privacy_env_key_000" });
        expect(nothingSaved.code).toBe(0);
        expect(nothingSaved.json()).toMatchObject({ signed_out_locally: false, server_revoked: null, api_key_still_set: true });
        expect(nothingSaved.stderr).toContain("No saved sign-in");
        expect(nothingSaved.stderr).toContain("WHATSYNC_API_KEY is still set");
    });
});

describe("read picks a chat only when exactly one fits", () => {
    const signedIn = () => fixture({ access: "at_privacy_chats", refresh: "rt_privacy_chats" });

    test("two chats with the same name are refused, and neither is read", async () => {
        const before = toolCalls.length;
        const result = await cli(["read", "Alex", "--json"], signedIn());
        expect(result.code).toBe(1);
        const { error } = result.json();
        expect(error.code).toBe("ambiguous_chat");
        expect(error.details.matches.map((m: { conversation_id: string }) => m.conversation_id)).toEqual(["15555550101@s.whatsapp.net", "15555550102@s.whatsapp.net"]);
        expect(toolCalls.slice(before).map(c => c.name)).toEqual(["list_conversations"]);
    });

    test("one exact name among looser matches is read", async () => {
        const result = await cli(["read", "Ravi", "--json"], signedIn());
        expect(result.code).toBe(0);
        expect(toolCalls.at(-1)).toEqual({ name: "get_conversation", input: { conversationId: "15555550103@s.whatsapp.net" } });
    });

    test("an exact name is not trusted when more matches exist than came back", async () => {
        const before = toolCalls.length;
        const result = await cli(["read", "Sam", "--json"], signedIn());
        expect(result.json().error.code).toBe("ambiguous_chat");
        expect(toolCalls.slice(before).map(c => c.name)).toEqual(["list_conversations"]);
    });

    for (const query of ["Jo", "5550110", "Lee", "15555550109"]) {
        test(`no messages are requested for an inexact or incomplete match (${query})`, async () => {
            const before = toolCalls.length;
            const result = await cli(["read", query, "--json"], signedIn());
            expect(result.code).toBe(1);
            expect(result.json().error).toMatchObject({ code: "ambiguous_chat", recovery: { action: "pick_chat" } });
            expect(result.json().error.details.matches).toHaveLength(1);
            expect(toolCalls.slice(before).map(c => c.name)).toEqual(["list_conversations"]);
        });
    }

    test("a formatted phone number still opens its exact match", async () => {
        const result = await cli(["read", "+1 (555) 555-0110", "--json"], signedIn());
        expect(result.code).toBe(0);
        expect(toolCalls.at(-1)).toEqual({ name: "get_conversation", input: { conversationId: "15555550110@s.whatsapp.net" } });
    });

    test("a shared phone number asks, then either exact chat ID opens only the chosen chat", async () => {
        const dir = signedIn();
        const before = toolCalls.length;
        for (const query of ["15555550111", "+1 (555) 555-0111"]) {
            const result = await cli(["read", query, "--json"], dir);
            expect(result.code).toBe(1);
            expect(result.json().error.code).toBe("ambiguous_chat");
            expect(result.json().error.message).toContain("read --conversation-id");
            expect(result.json().error.recovery.note).toContain("read --conversation-id");
        }
        expect(toolCalls.slice(before).map(c => c.name)).toEqual(["list_conversations", "list_conversations"]);
        for (const id of ["15555550111", "15555550111@s.whatsapp.net"]) {
            const start = toolCalls.length;
            const result = await cli(["read", "--conversation-id", id, "--limit", "3", "--json"], dir);
            expect(result.code).toBe(0);
            expect(toolCalls.slice(start)).toEqual([{ name: "get_conversation", input: { conversationId: id, limit: 3 } }]);
        }
    });

    test("an explicit ID works even when a number lookup is incomplete or hides the number", async () => {
        const dir = signedIn();
        for (const [phone, id] of [["15555550112", "15555550112"], ["15555550113", "778899@lid"]]) {
            const before = toolCalls.length;
            const first = await cli(["read", phone, "--json"], dir);
            expect(first.json().error.code).toBe("ambiguous_chat");
            expect(first.json().error.details.matches[0].conversation_id).toBe(id);
            const chosen = await cli(["read", "--conversation-id", id, "--json"], dir);
            expect(chosen.code).toBe(0);
            expect(toolCalls.slice(before).map(c => c.name)).toEqual(["list_conversations", "get_conversation"]);
            expect(toolCalls.at(-1)?.input).toEqual({ conversationId: id });
        }
    });

    test("an explicit selection needs exactly one chat ID", async () => {
        const before = toolCalls.length;
        for (const options of [[], ["--conversation-id"], ["--conversation-id", "Ravi"], ["--conversation-id", "15555550111", "--conversation-id", "15555550112"]]) {
            const result = await cli(["read", "--json", ...options], signedIn());
            expect(result.code).toBe(1);
            expect(result.json().error.code).toBe("usage_error");
        }
        expect(toolCalls.length).toBe(before);
    });

    test("an extra option cannot silently replace the chosen chat", async () => {
        for (const options of [["--conversation-id", "15555550102@s.whatsapp.net"], ["--input", '{"conversationId":"15555550102@s.whatsapp.net"}']]) {
            const before = toolCalls.length;
            const result = await cli(["read", "Ravi", ...options, "--json"], signedIn());
            expect(result.code).toBe(1);
            expect(result.json().error.code).toBe("usage_error");
            expect(toolCalls.slice(before).some(c => c.name === "get_conversation")).toBe(false);
        }
    });

    test("a chat id is used as given", async () => {
        const result = await cli(["read", "15555550102@s.whatsapp.net", "--json"], signedIn());
        expect(result.code).toBe(0);
        expect(toolCalls.at(-1)).toEqual({ name: "get_conversation", input: { conversationId: "15555550102@s.whatsapp.net" } });
    });
});

describe("where credentials may go", () => {
    test("an API key is never sent to a server other than whatsync.app", async () => {
        const result = await cli(["chats", "--json"], fixture(), { WHATSYNC_URL: "https://whatsync.example.invalid", WHATSYNC_API_KEY: "wsk_privacy_env_key_111" });
        expect(result.code).toBe(1);
        expect(result.json().error).toMatchObject({ code: "invalid_config", recovery: { action: "fix_config" } });
        expect(result.json().error.message).toContain("whatsync.example.invalid");
        expect(result.stdout).not.toContain("wsk_privacy_env_key_111");
    });

    test("live keys are refused even by a local override", async () => {
        const result = await cli(["chats", "--json"], fixture(), { WHATSYNC_API_KEY: "wsk_live_" + "x".repeat(43) });
        expect(result.json().error.code).toBe("invalid_config");
    });

    test("an API key still works with whatsync.app and a test server on this computer", () => {
        const saved = { url: process.env.WHATSYNC_URL, key: process.env.WHATSYNC_API_KEY };
        try {
            process.env.WHATSYNC_API_KEY = "wsk_privacy_env_key_222";
            delete process.env.WHATSYNC_URL;
            expect(apiKey()).toBe("wsk_privacy_env_key_222");
            for (const url of ["https://whatsync.app/", "http://127.0.0.1:9", "http://localhost:9"]) {
                process.env.WHATSYNC_URL = url;
                expect(apiKey()).toBe("wsk_privacy_env_key_222");
            }
            for (const url of ["https://whatsync.app.example.invalid", "https://www.whatsync.app", "https://whatsync.app:8443"]) {
                process.env.WHATSYNC_URL = url;
                expect(() => apiKey()).toThrow("only sent to whatsync.app");
            }
        } finally {
            if (saved.url === undefined) delete process.env.WHATSYNC_URL; else process.env.WHATSYNC_URL = saved.url;
            if (saved.key === undefined) delete process.env.WHATSYNC_API_KEY; else process.env.WHATSYNC_API_KEY = saved.key;
        }
    });

    test("a server address with a user name, password, query or fragment is refused", async () => {
        for (const url of ["https://user:pw-secret@whatsync.app", "https://whatsync.app/?next=x", "https://whatsync.app/#x"]) {
            const result = await cli(["chats", "--json"], fixture(), { WHATSYNC_URL: url });
            expect(result.json().error.code).toBe("invalid_config");
            expect(result.stdout).not.toContain("pw-secret");
        }
    });

    test("a redirect never carries the access token elsewhere", async () => {
        const result = await cli(["chats", "--json"], fixture({ access: "at_privacy_redirect", refresh: "rt_privacy_redirect_ok" }));
        expect(result.code).toBe(1);
        expect(result.json().error).toMatchObject({ code: "bad_response", reason: "redirect", http_status: 307 });
        expect(stolen).toEqual([]);
    });

    test("a redirect never carries the refresh token elsewhere", async () => {
        const result = await cli(["chats", "--json"], fixture({ access: "at_privacy_old", refresh: "rt_privacy_redirect", expiresIn: -1000 }));
        expect(result.code).toBe(1);
        expect(result.json().error).toMatchObject({ code: "bad_response", reason: "redirect" });
        expect(stolen).toEqual([]);
    });

    test("a redirect never carries the API key elsewhere", async () => {
        const result = await cli(["chats", "--json"], fixture(), { WHATSYNC_API_KEY: "wsk_privacy_redirect_key" });
        expect(result.json().error).toMatchObject({ code: "bad_response", reason: "redirect" });
        expect(stolen).toEqual([]);
        expect(result.stdout).not.toContain("wsk_privacy_redirect_key");
    });
});

describe("what stays on disk and on screen", () => {
    test("an old cache loses the key fragment even if a tool lookup fails", async () => {
        for (const command of ["chats", "tools"]) {
            const dir = fixture();
            const file = join(dir, "whatsync", "tools-cache.json");
            writeFileSync(file, JSON.stringify({ key: `${BASE}|key:oldEnd`, at: Date.now(), tools }));
            const result = await cli([command, "--json"], dir, { WHATSYNC_API_KEY: "rejected_oldEnd" });
            expect(result.json().error.code).toBe("api_key_rejected");
            expect(existsSync(file)).toBe(false);
        }
    });

    test("two different keys with the same ending get separate tool lookups", async () => {
        const dir = fixture();
        const file = join(dir, "whatsync", "tools-cache.json");
        const lookup = (key: string) => cli(["chats", "--json"], dir, { WHATSYNC_API_KEY: key });
        expect((await lookup("wsk_first_shared")).code).toBe(0);
        const first = readFileSync(file, "utf8");
        expect((await lookup("wsk_first_shared")).code).toBe(0);
        expect(readFileSync(file, "utf8")).toBe(first);
        expect((await lookup("wsk_second_shared")).code).toBe(0);
        expect(JSON.parse(readFileSync(file, "utf8")).key).not.toBe(JSON.parse(first).key);
    });

    test("the tool cache keeps a digest of the API key, not its last characters", async () => {
        const key = "wsk_privacy_cache_ABCDEF123456";
        const dir = fixture();
        expect((await cli(["chats", "--json"], dir, { WHATSYNC_API_KEY: key })).code).toBe(0);
        const cache = readFileSync(join(dir, "whatsync", "tools-cache.json"), "utf8");
        for (let n = 4; n <= key.length; n++) expect(cache).not.toContain(key.slice(-n));
        expect(JSON.parse(cache).key).toBe(`${BASE}|key:sha256:${createHash("sha256").update(key).digest("hex").slice(0, 32)}`);
    });

    test("a server error that echoes saved tokens bare never shows them", async () => {
        const dir = fixture({ access: "at_privacy_saved_secret", refresh: "rt_privacy_saved_secret" });
        const result = await cli(["send", "15555550101", "echo", "--json"], dir);
        expect(result.code).toBe(1);
        const { error } = result.json();
        expect(error.code).toBe("server_error");
        expect(error.message).toContain("[redacted]");
        expect(result.stdout + result.stderr).not.toContain("privacy_saved_secret");
    });

    test("logout leaves no tool cache behind", async () => {
        const dir = fixture({ access: "at_privacy_cache_2", refresh: "rt_privacy_cache_2" });
        await cli(["chats", "--json"], dir);
        expect(existsSync(join(dir, "whatsync", "tools-cache.json"))).toBe(true);
        await cli(["logout"], dir);
        expect(existsSync(join(dir, "whatsync", "tools-cache.json"))).toBe(false);
    });
});
