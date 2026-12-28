import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CliError, cmd, loginRecovery } from "./errors";
import { rememberSecret } from "./output";

export const DEFAULT_BASE_URL = "https://whatsync.app";
// Fixed so one registered client keeps working; the first free one is used.
const CALLBACK_PORTS = [53682, 53683, 53684, 53685];
const SCOPES = [
    "whatsapp.messages:read", "whatsapp.messages:send", "whatsapp.messages:manage",
    "whatsapp.settings:manage", "whatsapp.groups:manage", "whatsapp.templates:manage",
    "whatsapp.campaigns:manage", "offline_access",
];

type Session = { accessToken: string; refreshToken: string; expiresAt: number; scope: string };
type Profile = { clientId?: string; session?: Session };
type Store = { profiles: Record<string, Profile> };

const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];

export function baseUrl() {
    const value = (process.env.WHATSYNC_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
    let url: URL;
    try { url = new URL(value); } catch { throw new CliError("WHATSYNC_URL is not a valid address.", "invalid_config"); }
    // Sign-ins and messages must never travel unencrypted, except to a server on this computer.
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.includes(url.hostname))) {
        throw new CliError("WHATSYNC_URL must start with https://", "invalid_config");
    }
    // Paths are appended to this address, so a user name, password, ?query or #part would end up
    // somewhere unexpected in every request.
    if (url.username || url.password || url.search || url.hash) {
        throw new CliError("WHATSYNC_URL must be a plain server address, without a user name, password, ? or #.", "invalid_config");
    }
    return value;
}

/** The address is whatsync.app itself, or a local mock with a non-live test key. */
function trustedForApiKey(key: string) {
    const url = new URL(baseUrl());
    return url.origin === DEFAULT_BASE_URL || (!key.trim().startsWith("wsk_live_") && url.protocol === "http:" && LOOPBACK.includes(url.hostname));
}

/**
 * WHATSYNC_API_KEY, but only when it goes to whatsync.app (or a local mock with a non-live test key).
 * A key is not tied to a server the way a saved sign-in is, so a changed WHATSYNC_URL would
 * otherwise hand the key to whoever runs that server.
 */
export function apiKey(): string | undefined {
    const key = process.env.WHATSYNC_API_KEY;
    if (!key) return undefined;
    rememberSecret(key);
    if (!trustedForApiKey(key)) {
        throw new CliError(`WHATSYNC_API_KEY is only sent to ${new URL(DEFAULT_BASE_URL).host}, but WHATSYNC_URL points at ${new URL(baseUrl()).host}.`, {
            code: "invalid_config",
            recovery: { action: "fix_config", note: `Unset WHATSYNC_URL to use ${new URL(DEFAULT_BASE_URL).host}, or unset WHATSYNC_API_KEY and run ${cmd("login")} to sign in to that server.` },
        });
    }
    return key;
}

export function configDir() {
    if (process.env.WHATSYNC_CONFIG_DIR) return process.env.WHATSYNC_CONFIG_DIR;
    if (process.platform === "win32" && process.env.APPDATA) return join(process.env.APPDATA, "whatsync");
    return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "whatsync");
}

const storePath = () => join(configDir(), "credentials.json");

function readStore(): Store {
    try {
        const store = JSON.parse(readFileSync(storePath(), "utf8")) as Store;
        if (store?.profiles && typeof store.profiles === "object" && !Array.isArray(store.profiles)) return store;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { profiles: {} };
    }
    // An unreadable file can still contain sign-ins for this or other servers.
    throw new CliError("Could not read the saved sign-ins. Check credentials.json and its permissions.", "file_error");
}

function writeStore(store: Store) {
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    writeFileSync(storePath(), JSON.stringify(store, null, 2), { mode: 0o600 });
    // writeFileSync keeps the mode of an existing file, so tighten it explicitly.
    if (process.platform !== "win32") chmodSync(storePath(), 0o600);
}

function readProfile(): Profile {
    return readStore().profiles[baseUrl()] ?? {};
}

function saveProfile(change: (profile: Profile) => Profile) {
    const store = readStore();
    store.profiles[baseUrl()] = change(store.profiles[baseUrl()] ?? {});
    writeStore(store);
}

export function hasSession() {
    return Boolean(apiKey() || readProfile().session);
}

/** Turns a failed connection into a plain, retryable error instead of a crash. */
export function networkError(error: unknown, maybeSent = false) {
    return new CliError(`Could not reach ${new URL(baseUrl()).host}: ${error instanceof Error ? error.message : String(error)}`, {
        code: "network_error",
        retryable: true,
        maybeSent,
        recovery: { action: "retry", note: "Check the internet connection and try again." },
    });
}

/**
 * Every request to WhatSync goes through here. Redirects are never followed: a followed
 * redirect would resend the sign-in, refresh token or API key to whatever address it names.
 */
export async function send(path: string, init: RequestInit, maybeSent = false): Promise<Response> {
    let response: Response;
    try {
        response = await fetch(`${baseUrl()}${path}`, { ...init, redirect: "manual" });
    } catch (error) {
        throw networkError(error, maybeSent);
    }
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        let target = "another address";
        try { target = new URL(response.headers.get("location") || "", `${baseUrl()}${path}`).host || target; } catch { /* Unreadable address. */ }
        throw new CliError(`${new URL(baseUrl()).host} redirected the request to ${target}. The CLI does not follow redirects, so your sign-in is never sent anywhere else.`, {
            code: "bad_response",
            httpStatus: response.status || undefined,
            reason: "redirect",
            maybeSent,
            recovery: { action: "fix_config", note: "Check WHATSYNC_URL. Unset it to use whatsync.app." },
        });
    }
    return response;
}

async function postForm(path: string, body: Record<string, string>, signal?: AbortSignal) {
    for (const name of ["token", "refresh_token", "code", "code_verifier", "device_code"]) rememberSecret(body[name]);
    const response = await send(path, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": userAgent() },
        body: new URLSearchParams(body),
        signal,
    });
    const data = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { ok: response.ok, status: response.status, data };
}

export function userAgent() {
    return `whatsync-cli/${process.env.WHATSYNC_CLI_VERSION || "dev"} node/${process.versions.node}`;
}

function toSession(data: Record<string, unknown>): Session {
    if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string") throw new CliError("Sign-in failed: the server returned no token.", { code: "login_failed", recovery: loginRecovery() });
    rememberSecret(data.access_token);
    rememberSecret(data.refresh_token);
    return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
        scope: String(data.scope || ""),
    };
}

/** Returns a usable bearer credential, refreshing the saved login when it is about to expire. */
export async function credential(forceRefresh = false): Promise<string> {
    const key = apiKey();
    if (key) return key;
    const profile = readProfile();
    rememberSecret(profile.session?.accessToken);
    rememberSecret(profile.session?.refreshToken);
    if (!profile.session || !profile.clientId) throw new CliError(`You are not signed in to ${new URL(baseUrl()).host}.`, { code: "not_signed_in", recovery: loginRecovery() });
    if (!forceRefresh && profile.session.expiresAt - Date.now() > 60_000) return profile.session.accessToken;
    const refreshed = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: profile.session.refreshToken, client_id: profile.clientId });
    if (!refreshed.ok) {
        // Refresh tokens are single use. Another whatsync process may have just rotated it.
        const latest = readProfile().session;
        if (latest && latest.refreshToken !== profile.session.refreshToken && latest.expiresAt - Date.now() > 60_000) return latest.accessToken;
        // 400 invalid_grant: the refresh token is used up or revoked. 401: the client is gone.
        if (refreshed.status === 400 || refreshed.status === 401) {
            throw new CliError("Your sign-in has expired.", { code: "session_expired", httpStatus: refreshed.status, reason: typeof refreshed.data.error === "string" ? refreshed.data.error : undefined, recovery: loginRecovery() });
        }
        throw new CliError(`Could not refresh your sign-in (HTTP ${refreshed.status}). Try again in a moment.`, {
            code: "refresh_failed",
            retryable: true,
            httpStatus: refreshed.status,
            recovery: { action: "retry", note: `If it keeps failing, sign in again: ${loginRecovery().command}` },
        });
    }
    const session = toSession(refreshed.data);
    saveProfile(p => {
        // A logout or a new sign-in while refresh was in flight takes precedence.
        if (p.session?.refreshToken !== profile.session?.refreshToken) {
            throw new CliError("The saved sign-in changed. Run the command again.", "session_expired");
        }
        return { ...p, session };
    });
    return session.accessToken;
}

async function ensureClient(): Promise<string> {
    const existing = readProfile().clientId;
    if (existing) return existing;
    const response = await send("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": userAgent() },
        body: JSON.stringify({
            client_name: "WhatSync CLI",
            redirect_uris: CALLBACK_PORTS.map(port => `http://127.0.0.1:${port}/callback`),
            token_endpoint_auth_method: "none",
        }),
    });
    const data = await response.json().catch(() => ({})) as { client_id?: string; error_description?: string };
    if (!response.ok || !data.client_id) throw new CliError(`Could not start sign-in: ${data.error_description || `HTTP ${response.status}`}`, { code: "login_failed", httpStatus: response.status, retryable: response.status >= 500 });
    saveProfile(p => ({ ...p, clientId: data.client_id }));
    return data.client_id;
}

function listen(port: number): Promise<Server | null> {
    return new Promise(resolve => {
        const server = createServer();
        server.once("error", () => resolve(null));
        server.listen(port, "127.0.0.1", () => resolve(server));
    });
}

export function openBrowser(url: string) {
    // BROWSER=none is the usual way to say "print the link, don't open anything".
    if (process.env.BROWSER === "none") return;
    const [command, args] = process.platform === "darwin" ? ["open", [url]]
        : process.platform === "win32" ? ["cmd", ["/c", "start", "", url.replace(/&/g, "^&")]]
        : ["xdg-open", [url]];
    try {
        const child = spawn(command, args as string[], { stdio: "ignore", detached: true });
        child.on("error", () => undefined);
        child.unref();
    } catch { /* The URL is printed as well. */ }
}

const page = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font-family:system-ui,sans-serif;background:#f6f4ee;color:#16241d;display:grid;place-items:center;min-height:90vh;margin:0"><div style="max-width:420px;padding:24px;border:1px solid #d9d5c7;background:#fff"><h1 style="font-size:20px;margin:0 0 8px">${title}</h1><p style="margin:0;line-height:1.5">${body}</p></div>`;

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Sign-in with a short code, for servers, containers and SSH sessions where a browser
 * cannot call back to this machine. The person approves the code on whatsync.app from
 * any phone or computer while this process waits.
 */
async function loginWithCode(clientId: string, log: (line: string) => void): Promise<Session> {
    const started = await postForm("/oauth/device_authorization", { client_id: clientId, scope: SCOPES.join(" "), resource: `${baseUrl()}/api/mcp` });
    if (!started.ok) {
        if (started.data.error === "invalid_client") saveProfile(p => ({ ...p, clientId: undefined }));
        if (started.status === 404) throw new CliError(`${new URL(baseUrl()).host} does not support sign-in with a code yet. Sign in on a computer with a browser.`, { code: "login_failed", httpStatus: 404, recovery: { action: "login", command: cmd("login --browser"), requires_person: true } });
        throw new CliError(`Could not start sign-in: ${started.data.error_description || started.data.error || `HTTP ${started.status}`}`, { code: "login_failed", httpStatus: started.status, retryable: started.status >= 500 });
    }
    const device = started.data as { device_code: string; user_code: string; verification_uri: string; verification_uri_complete?: string; expires_in?: number; interval?: number };
    rememberSecret(device.device_code);
    log(`On your phone or any computer, open:\n\n  ${device.verification_uri}\n\nand enter this code:\n\n  ${device.user_code}\n`);
    if (device.verification_uri_complete) log(`Or open ${device.verification_uri_complete} to fill it in for you.\n`);
    log(`Waiting for you to allow access. The code expires in ${Math.round((device.expires_in || 600) / 60)} minutes.`);
    let wait = Math.max(1, device.interval || 5) * 1000;
    const deadline = Date.now() + (device.expires_in || 600) * 1000;
    while (Date.now() < deadline) {
        await sleep(wait);
        let answer: Awaited<ReturnType<typeof postForm>>;
        try {
            answer = await postForm("/oauth/token", { grant_type: DEVICE_GRANT, device_code: device.device_code, client_id: clientId });
        } catch {
            continue; // A dropped connection while waiting is harmless; ask again.
        }
        if (answer.ok) return toSession(answer.data);
        const error = String(answer.data.error || "");
        if (error === "authorization_pending") continue;
        if (error === "slow_down" || answer.status === 429) { wait += 5000; continue; }
        if (error === "access_denied") throw new CliError("Sign-in was cancelled on whatsync.app.", { code: "login_cancelled", recovery: loginRecovery() });
        if (error === "expired_token") break;
        throw new CliError(`Sign-in failed: ${answer.data.error_description || error || `HTTP ${answer.status}`}`, { code: "login_failed", httpStatus: answer.status, recovery: loginRecovery() });
    }
    throw new CliError("The code expired before it was approved.", { code: "login_timeout", recovery: { action: "login", command: cmd("login --no-browser"), requires_person: true } });
}

/** Browser sign-in using the same OAuth flow as the Claude and ChatGPT connectors. */
export async function login(options: { noBrowser?: boolean; log: (line: string) => void }) {
    const clientId = await ensureClient();
    let server: Server | null = null;
    let port = 0;
    if (!options.noBrowser) {
        for (const candidate of CALLBACK_PORTS) {
            server = await listen(candidate);
            if (server) { port = candidate; break; }
        }
    }
    if (!server) {
        if (!options.noBrowser) options.log(`Ports ${CALLBACK_PORTS.join(", ")} are busy, so signing in with a code instead.\n`);
        const session = await loginWithCode(clientId, options.log);
        saveProfile(p => ({ ...p, session }));
        return session;
    }
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const verifier = randomBytes(48).toString("base64url");
    rememberSecret(verifier);
    const state = randomBytes(16).toString("base64url");
    const authorizeUrl = new URL(`${baseUrl()}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        scope: SCOPES.join(" "),
        resource: `${baseUrl()}/api/mcp`,
    }).toString();

    const readCode = (address: string) => {
        const url = new URL(address, redirectUri);
        const error = url.searchParams.get("error");
        if (error) throw new CliError(error === "access_denied" ? "Sign-in was cancelled." : `Sign-in failed: ${url.searchParams.get("error_description") || error}`, { code: error === "access_denied" ? "login_cancelled" : "login_failed", recovery: loginRecovery() });
        const code = url.searchParams.get("code");
        rememberSecret(code);
        if (!code) throw new CliError("Sign-in failed: no authorization code was returned.", { code: "login_failed", recovery: loginRecovery() });
        return code;
    };

    const fromBrowser = new Promise<string>((resolve, reject) => {
        server.on("request", (request, response) => {
            if (!request.url?.startsWith("/callback")) { response.writeHead(404).end(); return; }
            // Ignore anything that is not the answer to this sign-in, such as a web page poking
            // at the port, instead of letting it cancel the sign-in.
            if (new URL(request.url, redirectUri).searchParams.get("state") !== state) {
                response.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(page("Sign-in did not finish", "This link does not belong to the sign-in that is waiting in your terminal."));
                return;
            }
            try {
                const code = readCode(request.url);
                response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page("You are signed in", "WhatSync is connected to your terminal. You can close this tab."));
                resolve(code);
            } catch (error) {
                response.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(page("Sign-in did not finish", "Go back to your terminal for details."));
                reject(error);
            }
        });
    });

    options.log(`Opening ${new URL(baseUrl()).host} to sign in. If it does not open, visit:\n\n  ${authorizeUrl}\n`);
    openBrowser(authorizeUrl.toString());
    options.log(`Waiting for you to allow access in the browser... (on a server or over SSH, use ${cmd("login --no-browser")})`);
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new CliError("Sign-in timed out after 10 minutes.", { code: "login_timeout", recovery: loginRecovery() })), 10 * 60_000).unref());
    try {
        const code = await Promise.race([fromBrowser, timeout]);
        const exchanged = await postForm("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier });
        if (!exchanged.ok) {
            if (exchanged.data.error === "invalid_client" || /client/i.test(String(exchanged.data.error_description))) saveProfile(p => ({ ...p, clientId: undefined }));
            throw new CliError(`Sign-in failed: ${exchanged.data.error_description || exchanged.data.error || `HTTP ${exchanged.status}`}`, { code: "login_failed", httpStatus: exchanged.status, recovery: loginRecovery() });
        }
        const session = toSession(exchanged.data);
        saveProfile(p => ({ ...p, session }));
        return session;
    } finally {
        server.close();
        server.closeAllConnections?.();
    }
}

export type LogoutResult = {
    /** A saved sign-in for this server was found and deleted from this computer. */
    signedOut: boolean;
    /** true: WhatSync acknowledged revocation. false: not confirmed. null: nothing to end. */
    serverRevoked: boolean | null;
    /** Why the server did not confirm, when it did not. */
    revokeError?: { httpStatus?: number; reason?: string; message: string };
    /** WHATSYNC_API_KEY is set, so this computer can still use WhatSync after logout. */
    apiKeyStillSet: boolean;
    /** Clearing the tool list is independent of removing or revoking the sign-in. */
    cacheWarning?: string;
};

const REVOKE_TIMEOUT_MS = 3000;

/** Forget this session before waiting for WhatSync, then report the two results separately. */
export async function logout(): Promise<LogoutResult> {
    const store = readStore();
    const url = baseUrl();
    const profile = store.profiles[url];
    const session = profile?.session;
    if (session) {
        rememberSecret(session.accessToken);
        rememberSecret(session.refreshToken);
        store.profiles[url] = { clientId: profile.clientId };
        try {
            writeStore(store);
        } catch {
            throw new CliError("Could not save the change to credentials.json. No sign-out request was sent to WhatSync. Check the file permissions and try again.", "file_error");
        }
    }

    let cacheWarning: string | undefined;
    try {
        rmSync(join(configDir(), "tools-cache.json"), { force: true });
    } catch {
        cacheWarning = "Could not clear tools-cache.json. Check the folder permissions. Older caches may contain part of an API key.";
    }
    const local = { signedOut: Boolean(session), apiKeyStillSet: Boolean(process.env.WHATSYNC_API_KEY), cacheWarning };
    if (!session) return { ...local, serverRevoked: null };

    const deadline = AbortSignal.timeout(REVOKE_TIMEOUT_MS);
    try {
        const answer = await postForm("/oauth/revoke", { token: session.refreshToken, token_type_hint: "refresh_token", client_id: profile.clientId || "" }, deadline);
        // RFC 7009 section 2.2 specifies HTTP 200. A 202 only means the request was accepted.
        if (answer.status === 200) return { ...local, serverRevoked: true };
        const reason = typeof answer.data?.error === "string" ? answer.data.error : undefined;
        return { ...local, serverRevoked: false, revokeError: { httpStatus: answer.status, reason, message: `HTTP ${answer.status}` } };
    } catch (error) {
        const revokeError = deadline.aborted ? { reason: "timeout", message: "request timed out" }
            : error instanceof CliError ? { httpStatus: error.info.httpStatus, reason: error.info.reason ?? error.code, message: error.message }
            : { message: error instanceof Error ? error.message : String(error) };
        return { ...local, serverRevoked: false, revokeError };
    }
}
