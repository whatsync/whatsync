import { readFileSync } from "node:fs";
import { version as VERSION } from "../package.json";
import { baseUrl, hasSession, login, logout } from "./auth";
import { callTool, clearToolCache, findTool, listTools, type Tool, type ToolResult } from "./api";
import { buildToolInput, kebab, newIdempotencyKey, normalize, parseArgs, toolUsage, type ParsedArgs } from "./args";
import { CliError, cmd, likelyHeadless, loginRecovery } from "./errors";
import { bold, dim, printResult, resultData, when } from "./format";
import { reportError, unexpected } from "./output";

process.env.WHATSYNC_CLI_VERSION = VERSION;

const GLOBAL_FLAGS = new Set(["json", "help", "version", "nobrowser", "browser", "yes"]);
const LEADING_FLAGS = new Set(["json", "j", "yes", "y", "nobrowser", "browser"]);
const log = (line = "") => process.stderr.write(`${line}\n`);

const HELP = `WhatSync CLI ${VERSION}
Use your WhatsApp from the terminal, or let Claude Code, Codex or any AI agent use it.

Get started
  whatsync login                     Sign in with your browser
  whatsync status                    Show the connected WhatsApp account
  whatsync logout                    Forget this sign-in and request sign-out on WhatSync

Everyday commands
  whatsync chats [name or number]    List recent chats
  whatsync read <name, number or id> Read a chat by exact name, number or chat id
  whatsync read --conversation-id <id>
                                     Pick one chat when a name or number matches several
  whatsync search <words>            Search all your messages
  whatsync unanswered                Chats waiting for your reply
  whatsync send <number or id> <message>
                                     Send a message (group ids end in @g.us)
  whatsync groups                    List your groups
  whatsync contacts [name or number] Find a contact

Every WhatSync tool is also a command
  whatsync tools                     List all tools (send images, polls, templates, campaigns...)
  whatsync help <tool>               Show a tool's options
  whatsync <tool> --option value     Run it, e.g. whatsync send-image --phone-number 919876543210 --url https://...

Options
  --json          Print raw JSON (this is automatic when output is piped)
  --no-browser    Sign in with a code (automatic on servers, containers and SSH)
  -h, --help      Show help

More: https://www.npmjs.com/package/whatsync
`;

/** Shortcut commands mapped onto tools, so the everyday ones read naturally. */
const SHORTCUTS: Record<string, { tool: string; usage: string; positional?: (args: string[], flags: ParsedArgs["flags"]) => Promise<Record<string, unknown>> | Record<string, unknown> }> = {
    chats: { tool: "list_conversations", usage: "whatsync chats [name or number] [--limit 20]", positional: a => (a.length ? { query: a.join(" ") } : {}) },
    search: {
        tool: "search_messages", usage: "whatsync search <words> [--conversation-id <id>] [--limit 20]",
        positional: a => {
            if (!a.length) throw new CliError(`What should I search for? Example: ${cmd("search invoice")}`, "usage_error");
            return { query: a.join(" ") };
        },
    },
    unanswered: { tool: "list_unanswered_conversations", usage: "whatsync unanswered [--limit 20]" },
    groups: { tool: "list_groups", usage: "whatsync groups" },
    contacts: { tool: "list_contacts", usage: "whatsync contacts [name or number]", positional: a => (a.length ? { query: a.join(" ") } : {}) },
    read: {
        tool: "get_conversation",
        usage: "whatsync read <name, number or chat id> [--limit 20]\nwhatsync read --conversation-id <id> [--limit 20]",
        positional: (a, flags) => resolveConversation(a.join(" "), flags.get("conversationid")),
    },
    send: {
        tool: "send_message", usage: "whatsync send <number or chat id> <message>   (use - as the message to read it from stdin)",
        positional: a => {
            const [to, ...words] = a;
            if (!to) throw new CliError(`Who should I send to? Example: ${cmd("send 919876543210 \"Hi, your order is ready\"")}`, "usage_error");
            const text = words.length === 1 && words[0] === "-" ? undefined : words.join(" ");
            const input: Record<string, unknown> = /@/.test(to) ? { conversationId: to } : { phoneNumber: to.replace(/[\s()+-]/g, "") };
            if (words.length) input.text = text ?? readStdin();
            return input;
        },
    },
};

function readStdin() {
    return readFileSync(0, "utf8").replace(/\n$/, "");
}

/** Lets people say "whatsync read Ravi" instead of copying a conversation id. */
async function resolveConversation(query: string, ids?: string[]): Promise<Record<string, unknown>> {
    query = query.trim();
    // A Business chat ID can be the same digits as a personal chat's phone number.
    // Only the explicit flag distinguishes that choice from a phone lookup.
    if (ids) {
        if (query || ids.length !== 1 || !/^(?:\d+|[^@\s]+@[^@\s]+)$/.test(ids[0])) {
            throw new CliError("Use --conversation-id with a single chat id and no name or phone number.", "usage_error");
        }
        return { conversationId: ids[0] };
    }
    if (!query) throw new CliError(`Which chat? Example: ${cmd("read Ravi")}`, "usage_error");
    if (/@/.test(query)) return { conversationId: query };
    const digits = query.replace(/[\s()+-]/g, "");
    const phone = /^\d{7,}$/.test(digits);
    const result = await callTool("list_conversations", { query: phone ? digits : query, limit: 10 });
    if (result.isError) failTool(result);
    const data = resultData(result) as { conversations?: { conversation_id: string; contact_name?: string | null; last_message_at?: string }[]; has_more?: boolean; next_cursor?: string | null };
    const rows = data.conversations ?? [];
    // Only a complete page can establish that a match is unique.
    const complete = data.has_more === false && !data.next_cursor;
    if (!rows.length) {
        if (phone && complete) return { conversationId: digits };
        throw new CliError(`No chat matches "${query}".`, { code: "chat_not_found", recovery: { action: "list_chats", command: cmd("chats") } });
    }
    const exact = rows.filter(r => phone
        ? r.conversation_id === digits || r.conversation_id === `${digits}@s.whatsapp.net`
        : r.conversation_id === query || r.contact_name?.trim().toLowerCase() === query.toLowerCase());
    if (complete && exact.length === 1) return { conversationId: exact[0].conversation_id };

    const matches = complete && exact.length ? exact : rows;
    const reason = !complete ? `The results for "${query}" may be incomplete.`
        : exact.length ? `More than one chat matches "${query}".` : `No chat matches "${query}" exactly.`;
    const pick = cmd("read --conversation-id <id>");
    throw new CliError(`${reason} Choose a chat with ${pick}.\n${matches.map(r => `  ${r.contact_name || r.conversation_id}  ${when(r.last_message_at)}  ${r.conversation_id}`).join("\n")}`, {
        code: "ambiguous_chat",
        recovery: { action: "pick_chat", note: `Run ${pick} using one of the chat ids in details.matches.` },
        details: { matches: matches.map(r => ({ conversation_id: r.conversation_id, contact_name: r.contact_name ?? null, last_message_at: r.last_message_at ?? null })) },
    });
}

/** A tool that ran but said no. The tool's own answer stays available under details.result. */
function failTool(result: ToolResult): never {
    const data = resultData(result);
    const body = (typeof data === "object" && data ? data : {}) as { error?: { message?: string; code?: string } | string; message?: string; code?: string };
    const error = typeof body.error === "object" ? body.error : undefined;
    const message = typeof data === "string" ? data
        : String(body.message ?? error?.message ?? (typeof body.error === "string" ? body.error : undefined) ?? JSON.stringify(data, null, 2));
    const reason = error?.code ?? (typeof body.code === "string" ? body.code : typeof body.error === "string" ? body.error : undefined);
    throw new CliError(message, { code: "tool_error", reason, details: { result: data } });
}

async function runTool(tool: Tool, args: ParsedArgs, base: Record<string, unknown> = {}) {
    const input = { ...base, ...buildToolInput(tool, args.flags, GLOBAL_FLAGS) };
    if (tool.name === "get_conversation" && base.conversationId && input.conversationId !== base.conversationId) {
        throw new CliError("The chat you chose and the conversation id in the options disagree. Choose one chat.", "usage_error");
    }
    if (tool.inputSchema.properties?.idempotencyKey && !input.idempotencyKey) input.idempotencyKey = newIdempotencyKey();
    if (tool.name === "send_message" && input.conversationId?.toString().endsWith("@g.us")) {
        // Groups have their own send tool on QR accounts.
        const group = await findTool("send_group_message");
        if (group) return runTool(group, { positionals: [], flags: new Map() }, { idempotencyKey: input.idempotencyKey, jid: input.conversationId, text: input.text });
    }
    const json = args.flags.has("json");
    let result: ToolResult;
    try {
        result = await callTool(tool.name, input);
    } catch (error) {
        // A dropped connection or server error can hide a send that went through, so never retry blindly.
        if (error instanceof CliError && error.info.maybeSent && input.idempotencyKey && !tool.annotations.readOnlyHint) {
            throw new CliError(`${error.message}\nIt may still have gone through. To retry without sending twice, run the same command with --idempotency-key ${input.idempotencyKey}`, {
                ...error.info,
                recovery: { action: "retry_with_idempotency_key", note: `Run the same command again with --idempotency-key ${input.idempotencyKey}. WhatSync will not do it twice.` },
                details: { ...error.info.details, idempotency_key: input.idempotencyKey },
            });
        }
        throw error;
    }
    if (result.isError) failTool(result);
    printResult(result, json);
}

async function status(json: boolean) {
    if (!hasSession()) throw new CliError(`Not signed in to ${new URL(baseUrl()).host}.`, { code: "not_signed_in", recovery: loginRecovery() });
    const result = await callTool("get_account_context", {});
    if (result.isError || json || !process.stdout.isTTY) return result.isError ? failTool(result) : printResult(result, true);
    const data = resultData(result) as { account_email?: string; connection?: { type?: string; status?: string; phone_number?: string; display_name?: string }; history?: { message_count?: number; first_message_at?: string } };
    const c = data.connection ?? {};
    console.log(`Signed in as ${bold(data.account_email ?? "unknown")}`);
    console.log(c.status === "connected"
        ? `WhatsApp: ${[c.display_name, c.phone_number].filter(Boolean).join(" ")} (${c.type === "baileys" || c.type === "qr" ? "QR" : c.type === "dual" ? "QR and Business" : "Business"}), connected`
        : `WhatsApp: not connected. Link it at ${baseUrl()}/dashboard`);
    if (data.history?.message_count) console.log(`Messages: ${data.history.message_count.toLocaleString("en-US")} since ${when(data.history.first_message_at)}`);
}

async function signOut(json: boolean) {
    const result = await logout();
    const host = new URL(baseUrl()).host;
    const keyNote = "WHATSYNC_API_KEY is still set, so this computer can still use your WhatsApp with that key. Unset it, and delete the key on the dashboard if it may have been copied.";
    const notes = [result.apiKeyStillSet && keyNote, result.cacheWarning].filter(Boolean).join("\n");
    const details = { signed_out_locally: result.signedOut, server_revoked: result.serverRevoked, api_key_still_set: result.apiKeyStillSet, cache_warning: result.cacheWarning };
    if (result.serverRevoked === false) {
        throw new CliError(`Signed out on this computer, but ${host} did not confirm that it ended the sign-in (${result.revokeError?.message ?? "no answer"}). A copy of it could still work until it expires.${notes ? `\n${notes}` : ""}`, {
            code: "logout_incomplete",
            httpStatus: result.revokeError?.httpStatus,
            reason: result.revokeError?.reason,
            recovery: { action: "revoke_access", url: `${baseUrl()}/dashboard/apps`, requires_person: true, note: "Open AI apps on the WhatSync dashboard and remove the WhatSync CLI to end it for sure." },
            details,
        });
    }
    if (json || !process.stdout.isTTY) {
        process.stdout.write(`${JSON.stringify({ ok: true, ...details }, null, 2)}\n`);
    }
    if (json) return;
    if (result.signedOut) log("Signed out of this saved session. WhatSync confirmed the request.");
    else log(`No saved sign-in for ${host} on this computer.`);
    if (notes) log(notes);
}

async function printTools(filter: string | undefined, json: boolean) {
    const tools = (await listTools(true)).filter(t => !filter || t.name.includes(filter.replace(/-/g, "_")) || t.description.toLowerCase().includes(filter.toLowerCase()));
    if (json || !process.stdout.isTTY) {
        process.stdout.write(`${JSON.stringify(tools.map(t => ({ name: t.name, command: kebab(t.name), changes_something: !t.annotations.readOnlyHint, description: t.description, input_schema: t.inputSchema })), null, 2)}\n`);
        return;
    }
    const width = Math.max(...tools.map(t => kebab(t.name).length));
    for (const t of tools) console.log(`${kebab(t.name).padEnd(width)}  ${dim(t.title || t.description.split(". ")[0])}`);
    console.log(`\n${dim("Run whatsync help <tool> for options.")}`);
}

async function main(argv: string[]) {
    // Yes/no options may come before the command too: "whatsync --json status".
    let at = 0;
    const leading = (arg: string) => /^-[a-z]$/i.test(arg) ? LEADING_FLAGS.has(arg[1].toLowerCase()) : arg.startsWith("--") && LEADING_FLAGS.has(normalize(arg.slice(2))) && arg.length > 3;
    while (at < argv.length && leading(argv[at])) at++;
    const command = argv[at] && !argv[at].startsWith("-") ? argv[at] : undefined;
    const rest = command ? [...argv.slice(0, at), ...argv.slice(at + 1)] : argv;
    const pre = parseArgs(rest, GLOBAL_FLAGS);
    const json = pre.flags.has("json");

    if (pre.flags.has("version") && !command) return console.log(VERSION);
    if (!command || command === "help" && !pre.positionals.length) return process.stdout.write(HELP);
    if ((command === "logout" && pre.flags.has("help")) || (command === "help" && pre.positionals[0] === "logout")) {
        return console.log("whatsync logout [--json]\n\nRemoves this saved sign-in and asks WhatSync to end it. A separate WHATSYNC_API_KEY is unaffected.");
    }

    switch (command) {
        case "login": {
            if (pre.flags.has("help")) return console.log("whatsync login [--no-browser | --browser]\n\nSigns in through your browser. On a server, in a container or over SSH it shows a code\ninstead, which you approve at whatsync.app/device from any phone or computer.\n--no-browser forces the code; --browser forces the browser.");
            const session = await login({ noBrowser: pre.flags.has("nobrowser") || (!pre.flags.has("browser") && likelyHeadless()), log });
            clearToolCache();
            log(`\nSigned in. ${session.scope.includes("send") ? "Sending is allowed." : "Read-only access."}`);
            return status(false).catch(() => undefined);
        }
        case "logout":
            return signOut(json);
        case "status":
        case "whoami":
            return status(json);
        case "tools":
            return printTools(pre.positionals[0], json);
        case "version":
            return console.log(VERSION);
    }

    if (command === "help") {
        const name = pre.positionals[0];
        const shortcut = SHORTCUTS[name];
        const tool = await findTool(shortcut?.tool ?? name.replace(/-/g, "_"));
        if (!tool) throw new CliError(`No command called "${name}".`, { code: "unknown_command", recovery: { action: "list_tools", command: cmd("tools") } });
        if (shortcut) console.log(`${shortcut.usage}\n\nShortcut for "${kebab(tool.name)}". Its options also work here:\n`);
        return console.log(toolUsage(tool));
    }

    const shortcut = SHORTCUTS[command];
    const toolName = shortcut?.tool ?? command.replace(/-/g, "_");
    if (!/^[a-z][a-z0-9_]*$/.test(toolName)) throw new CliError(`Unknown command "${command}".`, { code: "unknown_command", recovery: { action: "show_help", command: cmd("help") } });
    const tool = await findTool(toolName);
    if (!tool) {
        const close = (await listTools()).map(t => t.name).filter(n => n.includes(toolName) || toolName.split("_").some(part => part.length > 3 && n.includes(part))).slice(0, 5);
        throw new CliError(`Unknown command "${command}".${close.length ? ` Did you mean: ${close.map(kebab).join(", ")}?` : ""}`, {
            code: "unknown_command",
            recovery: { action: "list_tools", command: cmd("tools") },
            ...(close.length ? { details: { suggestions: close.map(kebab) } } : {}),
        });
    }
    // Parse again now that the tool's yes/no options are known, so they never swallow a word.
    const booleans = new Set([...GLOBAL_FLAGS, ...Object.entries(tool.inputSchema.properties ?? {}).filter(([, s]) => s.type === "boolean").map(([k]) => normalize(k))]);
    const args = parseArgs(rest, booleans);
    if (args.flags.has("help")) {
        if (shortcut) console.log(`${shortcut.usage}\n`);
        return console.log(toolUsage(tool));
    }
    if (!shortcut && args.positionals.length) throw new CliError(`${command} takes options, not words.`, { code: "usage_error", recovery: { action: "show_help", command: cmd(`help ${command}`) } });
    const base = shortcut?.positional ? await shortcut.positional(args.positionals, args.flags) : {};
    return runTool(tool, args, base);
}

const argv = process.argv.slice(2);
// Every failure, including ones before the options are understood, ends here and is printed once:
// JSON on stdout under --json or when piped, a readable line on stderr otherwise.
main(argv).catch((error: unknown) => reportError(error instanceof CliError ? error : unexpected(error), argv));
