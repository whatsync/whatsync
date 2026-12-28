import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError } from "../src/errors";
import { errorJson, redact, unexpected, wantsJson } from "../src/output";

// A local stand-in for whatsync.app. Nothing here reaches the internet or the real sign-in.
const SECRET = "SECRETzz9";
const tools = [
    { name: "get_account_context", description: "Account", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } },
    { name: "list_conversations", description: "List", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { query: { type: "string" } } } },
    { name: "send_message", description: "Send", annotations: {}, inputSchema: { type: "object", properties: { idempotencyKey: { type: "string" }, phoneNumber: { type: "string" }, text: { type: "string" } }, required: ["idempotencyKey"] } },
];
const requests: string[] = [];
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
        const url = new URL(request.url);
        requests.push(url.pathname);
        if (url.pathname === "/oauth/token") {
            const refresh = String((await request.formData()).get("refresh_token"));
            if (refresh.includes("dead")) return Response.json({ error: "invalid_grant", error_description: "Refresh token is invalid." }, { status: 400 });
            if (refresh.includes("flaky")) return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
            return Response.json({ access_token: `at_${SECRET}_new`, refresh_token: `rt_${SECRET}_new`, expires_in: 3600 });
        }
        const auth = request.headers.get("authorization") ?? "";
        if (!auth.startsWith(`Bearer at_${SECRET}`)) return Response.json({ error: { code: "invalid_token", message: "Bad token." } }, { status: 401, headers: { "X-Request-Id": "req_401" } });
        if (url.pathname === "/api/agent/tools") return Response.json({ tools });
        const body = await request.json() as Record<string, unknown>;
        const text = String(body.text ?? "");
        if (text === "boom") return Response.json({ error: { code: "tool_error", message: "Request failed. Quote X-Request-Id to support." } }, { status: 503, headers: { "X-Request-Id": "req_503" } });
        if (text === "pay") return Response.json({ error: { code: "payment_failed", message: "Your plan is paused until the payment goes through.", billing_url: "https://whatsync.example/billing" } }, { status: 402 });
        if (text === "slow") return Response.json({ error: { code: "rate_limited", message: "Slow down.", retry_after: 30 } }, { status: 429, headers: { "Retry-After": "30" } });
        if (text === "bad") return Response.json({ error: "invalid_input", details: [{ path: ["phoneNumber"], message: "Needs a country code." }] }, { status: 400 });
        if (text === "refused") {
            const data = { error: { code: "recipient_excluded", message: "This number is excluded from sending." } };
            return Response.json({ isError: true, content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data }, { status: 422 });
        }
        const data = { account_email: "test@example.com", connection: { status: "connected", type: "qr" } };
        return Response.json({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    },
});
afterAll(() => server.stop(true));

const BASE = `http://127.0.0.1:${server.port}`;
const runner = process.env.CLI_BIN ? ["node", join(import.meta.dir, "..", process.env.CLI_BIN)] : ["bun", join(import.meta.dir, "../src/index.ts")];
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** A private XDG config folder, optionally with a saved sign-in; HOME is never replaced. */
function configFixture(session?: { access: string; refresh: string; expiresIn: number }) {
    const dir = mkdtempSync(join(tmpdir(), "whatsync-cli-errors-"));
    dirs.push(dir);
    if (session) {
        mkdirSync(join(dir, "config", "whatsync"), { recursive: true });
        writeFileSync(join(dir, "config", "whatsync", "credentials.json"), JSON.stringify({
            profiles: { [BASE]: { clientId: "client_1", session: { accessToken: session.access, refreshToken: session.refresh, expiresAt: Date.now() + session.expiresIn, scope: "" } } },
        }));
    }
    return dir;
}

function environment(dir: string, extra: Record<string, string> = {}) {
    const env: Record<string, string | undefined> = { ...process.env, XDG_CONFIG_HOME: join(dir, "config"), WHATSYNC_URL: BASE, NO_COLOR: "1", BROWSER: "none", ...extra };
    // Never pick up the person's own sign-in, API key or environment hints.
    for (const name of ["WHATSYNC_CONFIG_DIR", "WHATSYNC_API_KEY", "npm_command", "CI", "SSH_CONNECTION", "SSH_TTY", "WHATSYNC_DEBUG"]) if (!(name in extra)) delete env[name];
    // Pretend to be a desktop, so the default recovery is the browser sign-in.
    if (process.platform === "linux" && !("DISPLAY" in extra)) env.DISPLAY = ":0";
    return env;
}

async function cli(args: string[], dir: string, extra: Record<string, string> = {}) {
    const child = Bun.spawn([...runner, ...args], { env: environment(dir, extra), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code, json: () => JSON.parse(stdout) as { ok: false; error: Record<string, any> } };
}

/** Runs the CLI in a pseudo-terminal, the way a person sees it. */
async function inTerminal(command: string[], dir: string) {
    let screen = "";
    const child = Bun.spawn(command, {
        env: environment(dir),
        terminal: { cols: 200, rows: 40, data(_terminal: unknown, chunk: Uint8Array) { screen += new TextDecoder().decode(chunk); } },
    } as Parameters<typeof Bun.spawn>[1]);
    const code = await child.exited;
    await Bun.sleep(50);
    return { screen, code };
}

const signedOut = () => configFixture();
const expired = () => configFixture({ access: `at_${SECRET}_old`, refresh: `rt_${SECRET}_dead`, expiresIn: -1000 });

describe("signed out", () => {
    test("--json prints one stable error on stdout and nothing on stderr", async () => {
        const result = await cli(["status", "--json"], signedOut());
        expect(result.code).toBe(1);
        expect(result.stderr).toBe("");
        expect(result.json()).toEqual({
            ok: false,
            error: {
                code: "not_signed_in",
                message: `Not signed in to 127.0.0.1:${server.port}.`,
                retryable: false,
                recovery: { action: "login", command: "whatsync login", requires_person: true, note: expect.stringContaining("--no-browser") },
            },
        });
    });

    test("piped output is JSON even without --json, for every command", async () => {
        for (const args of [["status"], ["chats"], ["send", "15550000001", "hi"], ["tools"]]) {
            const result = await cli(args, signedOut());
            expect(result.code).toBe(1);
            expect(result.json().error.code).toBe("not_signed_in");
        }
    });

    test("under npx the recovery command works without an install", async () => {
        const result = await cli(["status", "--json"], signedOut(), { npm_command: "exec" });
        expect(result.json().error.recovery.command).toBe("npx -y whatsync login");
    });

    test("on a server the recovery is the code sign-in", async () => {
        const result = await cli(["status", "-j"], signedOut(), { CI: "1" });
        expect(result.json().error.recovery).toMatchObject({ action: "login", command: "whatsync login --no-browser", requires_person: true });
    });

    test("a person at a terminal gets one readable line", async () => {
        const { screen, code } = await inTerminal([...runner, "status"], signedOut());
        expect(code).toBe(1);
        expect(screen.trim()).toBe(`Not signed in to 127.0.0.1:${server.port}. Run: whatsync login`);
    });

    test("piped stdout with a person watching: JSON in the pipe, the readable line on screen", async () => {
        const dir = signedOut();
        const file = join(dir, "out.json");
        const quoted = [...runner, "status"].map(part => `'${part}'`).join(" ");
        const { screen, code } = await inTerminal(["sh", "-c", `${quoted} > '${file}'`], dir);
        expect(code).toBe(1);
        expect(JSON.parse(readFileSync(file, "utf8")).error.code).toBe("not_signed_in");
        expect(screen.trim()).toBe(`Not signed in to 127.0.0.1:${server.port}. Run: whatsync login`);
    });
});

describe("expired sign-in", () => {
    test("a refused refresh says session_expired with the login command, never a token", async () => {
        const result = await cli(["status", "--json"], expired(), { npm_command: "exec" });
        expect(result.code).toBe(1);
        expect(result.stderr).toBe("");
        expect(result.json().error).toMatchObject({
            code: "session_expired",
            message: "Your sign-in has expired.",
            retryable: false,
            http_status: 400,
            reason: "invalid_grant",
            recovery: { action: "login", command: "npx -y whatsync login" },
        });
        expect(result.stdout + result.stderr).not.toContain(SECRET);
    });

    test("in a terminal it reads like before, with the command that works", async () => {
        const { screen } = await inTerminal([...runner, "status"], expired());
        expect(screen.trim()).toBe("Your sign-in has expired. Run: whatsync login");
        expect(screen).not.toContain(SECRET);
    });

    test("a temporary refresh failure is retryable and keeps the sign-in", async () => {
        const result = await cli(["chats"], configFixture({ access: `at_${SECRET}_old`, refresh: `rt_${SECRET}_flaky`, expiresIn: -1000 }));
        expect(result.json().error).toMatchObject({ code: "refresh_failed", retryable: true, http_status: 503, recovery: { action: "retry" } });
    });

    test("a revoked access token that cannot be renewed asks for a new sign-in", async () => {
        const result = await cli(["chats", "--json"], configFixture({ access: "at_revoked", refresh: `rt_${SECRET}_dead`, expiresIn: 3_600_000 }));
        expect(result.json().error).toMatchObject({ code: "session_expired", recovery: { action: "login" } });
        expect(result.stdout).not.toContain(SECRET);
    });
});

describe("failures after signing in", () => {
    const signedIn = () => configFixture({ access: `at_${SECRET}_ok`, refresh: `rt_${SECRET}_ok`, expiresIn: 3_600_000 });
    const send = (text: string, dir = signedIn()) => cli(["send", "15550000001", text, "--json"], dir);

    test("a rejected API key never prints the key", async () => {
        const result = await cli(["status", "--json"], signedOut(), { WHATSYNC_API_KEY: `wsk_${SECRET}_key` });
        expect(result.json().error).toMatchObject({ code: "api_key_rejected", http_status: 401, reason: "invalid_token", request_id: "req_401", recovery: { action: "replace_api_key" } });
        expect(result.stdout + result.stderr).not.toContain(SECRET);
    });

    test("a server error on a send says it may have gone out and how to retry safely", async () => {
        const result = await send("boom");
        const { error } = result.json();
        expect(error).toMatchObject({ code: "server_error", retryable: true, may_have_sent: true, http_status: 503, request_id: "req_503", recovery: { action: "retry_with_idempotency_key" } });
        expect(error.details.idempotency_key).toMatch(/^cli-/);
        expect(error.recovery.note).toContain(error.details.idempotency_key);
    });

    test("a refused send does not claim it may have gone out", async () => {
        const { error } = (await send("bad")).json();
        expect(error).toMatchObject({ code: "invalid_input", http_status: 400, details: { fields: [{ path: "phoneNumber", message: "Needs a country code." }] } });
        expect(error.may_have_sent).toBeUndefined();
    });

    test("a paused plan points at billing", async () => {
        const { error } = (await send("pay")).json();
        expect(error).toMatchObject({ code: "payment_required", reason: "payment_failed", recovery: { action: "update_billing", url: "https://whatsync.example/billing" } });
    });

    test("rate limits say how long to wait", async () => {
        const { error } = (await send("slow")).json();
        expect(error).toMatchObject({ code: "rate_limited", retryable: true, retry_after_seconds: 30 });
    });

    test("a tool that says no keeps its own answer under details", async () => {
        const result = await send("refused");
        expect(result.code).toBe(1);
        expect(result.json().error).toMatchObject({
            code: "tool_error",
            reason: "recipient_excluded",
            message: "This number is excluded from sending.",
            details: { result: { error: { code: "recipient_excluded" } } },
        });
    });

    test("success output is unchanged", async () => {
        const result = await cli(["status", "--json"], signedIn());
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ account_email: "test@example.com", connection: { status: "connected", type: "qr" } });
        const leading = await cli(["--json", "status"], signedIn());
        expect(JSON.parse(leading.stdout)).toEqual(JSON.parse(result.stdout));
    });
});

describe("failures before the options are understood", () => {
    test("a bad server address is JSON under --json", async () => {
        const result = await cli(["status", "--json"], signedOut(), { WHATSYNC_URL: "not a url" });
        expect(result.json().error).toMatchObject({ code: "invalid_config" });
    });

    test("an unknown command is JSON wherever --json sits", async () => {
        const before = requests.length;
        for (const args of [["--json", "Bad!"], ["Bad!", "--JSON"], ["Bad!", "--json=true", "--input", "{not json"]]) {
            const result = await cli(args, signedOut());
            expect(result.json().error).toMatchObject({ code: "unknown_command", recovery: { command: "whatsync help" } });
        }
        expect(requests.length).toBe(before);
    });

    test("malformed options are a usage error", async () => {
        const signedIn = configFixture({ access: `at_${SECRET}_ok`, refresh: `rt_${SECRET}_ok`, expiresIn: 3_600_000 });
        const result = await cli(["send-message", "--input", "{not json", "--json"], signedIn);
        expect(result.json().error).toMatchObject({ code: "usage_error", message: "--input must be valid JSON." });
    });
});

describe("helpers", () => {
    test("--json is read from the raw words", () => {
        expect(wantsJson(["status", "--json"])).toBe(true);
        expect(wantsJson(["-j"])).toBe(true);
        expect(wantsJson(["--json=false"])).toBe(false);
        expect(wantsJson(["send", "--", "--json"])).toBe(false);
        expect(wantsJson(["send", "--text=--json"])).toBe(false);
    });

    test("credentials are scrubbed from any message", () => {
        expect(redact("Authorization: Bearer abc.def-123 failed")).toBe("Authorization: Bearer [redacted] failed");
        expect(redact('{"refresh_token":"rt_1"} access_token=at_2&x=1')).toBe('{"refresh_token":"[redacted]"} access_token=[redacted]&x=1');
    });

    test("server error details and recovery hints do not bypass credential redaction", () => {
        const json = errorJson(new CliError("The tool refused the request.", {
            code: "tool_error",
            recovery: { action: "retry", url: "https://example.invalid/retry?token=synthetic-link-secret" },
            details: { result: {
                refreshToken: "synthetic-refresh-secret",
                content: [{ text: 'access_token="synthetic-access-secret"' }],
                nested: { Authorization: "Bearer synthetic-bearer-secret", api_key: "synthetic-key-secret" },
                idempotency_key: "keep-this-for-safe-retry",
            } },
        }));
        const serialized = JSON.stringify(json);
        for (const secret of ["synthetic-link-secret", "synthetic-refresh-secret", "synthetic-access-secret", "synthetic-bearer-secret", "synthetic-key-secret"]) {
            expect(serialized).not.toContain(secret);
        }
        expect(serialized).toContain("keep-this-for-safe-retry");
        expect(json.error.code).toBe("tool_error");
    });

    test("an unexpected crash becomes internal_error without a stack trace", () => {
        const json = errorJson(unexpected(new TypeError("x is undefined")));
        expect(json.error.code).toBe("internal_error");
        expect(json.error.message).toBe("Unexpected error: x is undefined");
        expect(JSON.stringify(json)).not.toContain("    at ");
    });

    test("a plain CliError still works", () => {
        expect(errorJson(new CliError("Nope.")).error).toEqual({ code: "request_failed", message: "Nope.", retryable: false });
    });
});
