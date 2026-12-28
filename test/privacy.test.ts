import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
