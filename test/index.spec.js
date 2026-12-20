import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Only fengari's core and base library: its full library set needs Node APIs
// that the Workers runtime doesn't have.
import * as lua from "fengari/src/lua.js";
import * as lauxlib from "fengari/src/lauxlib.js";
import { luaopen_base } from "fengari/src/lbaselib.js";
import { to_luastring } from "fengari/src/fengaricore.js";
import worker from "../src";
import { chooseMagicLink, collectLinks, htmlToText, LINKS_MAX, PARSE_MAX_BYTES } from "../src/parse.js";
import { decodeBase64, toBase64url } from "../src/encryption.js";

// The email handler, run against an in-memory stand-in for Upstash's REST API
// (/pipeline, with the commands the worker sends). EVAL runs the worker's
// actual Lua scripts, in fengari (Lua 5.3; Redis runs 5.1, which behaves the
// same for everything the count and store scripts use).

// Runs a script the way Redis runs EVAL: KEYS and ARGV as tables of strings,
// redis.call() into `call`, and the result converted as Redis converts it
// (numbers to integers, tables to arrays). Throws if the script fails.
function evalLua(script, keys, argv, call) {
  const L = lauxlib.luaL_newstate();
  lauxlib.luaL_requiref(L, to_luastring("_G"), luaopen_base, 1);
  lua.lua_pop(L, 1);
  for (const [name, values] of [["KEYS", keys], ["ARGV", argv]]) {
    lua.lua_createtable(L, values.length, 0);
    values.forEach((value, i) => {
      lua.lua_pushstring(L, to_luastring(String(value)));
      lua.lua_rawseti(L, -2, i + 1);
    });
    lua.lua_setglobal(L, to_luastring(name));
  }
  lua.lua_createtable(L, 0, 1);
  lua.lua_pushjsfunction(L, (L) => {
    const args = [];
    for (let i = 1; i <= lua.lua_gettop(L); i++) args.push(lua.lua_tojsstring(L, i));
    let result;
    try {
      result = call(args);
    } catch (err) {
      return lauxlib.luaL_error(L, to_luastring(err.message));
    }
    if (typeof result === "number") lua.lua_pushinteger(L, result);
    else if (typeof result === "string") lua.lua_pushstring(L, to_luastring(result));
    else lua.lua_pushboolean(L, false);
    return 1;
  });
  lua.lua_setfield(L, -2, to_luastring("call"));
  lua.lua_setglobal(L, to_luastring("redis"));
  if (lauxlib.luaL_dostring(L, to_luastring(script)) !== lua.LUA_OK) {
    throw new Error(`ERR script failed: ${lua.lua_tojsstring(L, -1)}`);
  }
  const convert = (index) => {
    if (lua.lua_isinteger(L, index) || lua.lua_type(L, index) === lua.LUA_TNUMBER) return Math.trunc(lua.lua_tonumber(L, index));
    if (lua.lua_type(L, index) === lua.LUA_TSTRING) return lua.lua_tojsstring(L, index);
    if (lua.lua_istable(L, index)) {
      const out = [];
      for (let i = 1; lua.lua_rawgeti(L, index, i) !== lua.LUA_TNIL; i++) {
        out.push(convert(lua.lua_gettop(L)));
        lua.lua_pop(L, 1);
      }
      lua.lua_pop(L, 1);
      return out;
    }
    return null;
  };
  return convert(lua.lua_gettop(L));
}

const REDIS_URL = "https://redis.test";
const REDIS_TOKEN = "test-token";
const ACCOUNT_ID = "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b";
const DOMAIN = "zerodrop-sandbox.online";
const CODE = "482913";
const SUBJECT = "Confirm your email";

// Which of the worker's scripts an EVAL runs.
const scriptName = (script) =>
  script.includes("LPUSH") ? "store" : script.includes("SCARD") ? "count" : script.includes("INCR") ? "quota" : "other";
const isStore = (command) => command[0] === "EVAL" && scriptName(command[1]) === "store";

function fakeRedis() {
  const strings = new Map();
  const lists = new Map();
  const sets = new Map();
  const hashes = new Map();
  const ttls = new Map();
  const requests = [];
  const scriptsRun = [];
  let pipelineFailure = null;
  let failWhen = null;
  let evalFailure = null;

  function run([command, key, ...args]) {
    switch (command.toUpperCase()) {
      case "GET":
        return strings.has(key) ? strings.get(key) : null;
      case "EVAL": {
        // ["EVAL", script, numkeys, ...keys, ...args]
        const name = scriptName(key);
        scriptsRun.push(name);
        if (evalFailure === "string-reply" && name === "count") return ["-1", "5"];
        const numKeys = Number(args[0]);
        return evalLua(key, args.slice(1, 1 + numKeys), args.slice(1 + numKeys), run);
      }
      case "INCR": {
        const value = Number(strings.get(key) ?? 0) + 1;
        strings.set(key, String(value));
        return value;
      }
      case "EXISTS":
        return strings.has(key) || lists.has(key) || sets.has(key) || hashes.has(key) ? 1 : 0;
      case "SCARD":
        return sets.get(key)?.size ?? 0;
      case "SISMEMBER":
        return sets.get(key)?.has(args[0]) ? 1 : 0;
      case "SADD": {
        const set = sets.get(key) ?? new Set();
        sets.set(key, set);
        const added = set.has(args[0]) ? 0 : 1;
        set.add(args[0]);
        return added;
      }
      case "HINCRBY": {
        const hash = hashes.get(key) ?? new Map();
        hashes.set(key, hash);
        const value = (hash.get(args[0]) ?? 0) + Number(args[1]);
        hash.set(args[0], value);
        return value;
      }
      case "LPUSH": {
        const list = lists.get(key) ?? [];
        lists.set(key, list);
        list.unshift(args[0]);
        return list.length;
      }
      case "LTRIM": {
        // Only the form the store script uses: LTRIM key 0 <last index>.
        const list = lists.get(key) ?? [];
        list.splice(Number(args[1]) + 1);
        return "OK";
      }
      case "TTL":
        if (ttls.has(key)) return ttls.get(key);
        return lists.has(key) || strings.has(key) || sets.has(key) || hashes.has(key) ? -1 : -2;
      case "EXPIRE":
        ttls.set(key, Number(args[0]));
        return 1;
      default:
        throw new Error(`ERR fake Redis: unexpected command ${command}`);
    }
  }

  // One reply per command, as Upstash sends them.
  function reply(command) {
    try {
      return { result: run(command) };
    } catch (err) {
      return { error: err.message };
    }
  }

  async function handle(url, init) {
    const path = new URL(url).pathname;
    const commands = JSON.parse(init.body);
    requests.push({ path, commands });
    if (init.headers.Authorization !== `Bearer ${REDIS_TOKEN}`) {
      return Response.json({ error: "WRONGPASS" }, { status: 401 });
    }
    if (path !== "/pipeline") throw new Error(`fake Redis: unexpected path ${path}`);
    if (pipelineFailure && failWhen(commands)) {
      if (pipelineFailure === "network") throw new TypeError("network connection lost");
      if (pipelineFailure === "error-reply") {
        return Response.json(commands.map(() => ({ error: "ERR max requests limit exceeded" })));
      }
      if (pipelineFailure === "http-500") return new Response("<html>bad gateway</html>", { status: 502 });
    }
    return Response.json(commands.map(reply));
  }

  return {
    strings,
    lists,
    sets,
    hashes,
    ttls,
    requests,
    handle,
    // Makes requests fail: by default every lookup and count, never the store
    // itself (the case the worker fails open for); `when` picks requests by
    // their commands instead.
    failPipeline(kind, when = (commands) => !commands.some(isStore)) {
      pipelineFailure = kind;
      failWhen = when;
    },
    failEval(kind) {
      evalFailure = kind;
    },
    // How many times a script ran: "store" (STORE_SCRIPT, so how many emails
    // were stored), "count" (COUNT_SCRIPT) or "quota" (QUOTA_SCRIPT).
    scriptRuns(name) {
      return scriptsRun.filter((n) => n === name).length;
    },
    // The emails stored for an inbox, newest first, as the read API sees them.
    inbox(name) {
      return (lists.get(`inbox:${name}`) ?? []).map((v) => JSON.parse(JSON.parse(v)[0]));
    },
    // The stored items themselves, before any parsing or decryption.
    items(name) {
      return (lists.get(`inbox:${name}`) ?? []).map((v) => JSON.parse(v)[0]);
    },
    commandsSent() {
      return requests.flatMap((r) => r.commands.map((c) => c[0]));
    },
  };
}

// rawHead: headers to put above the message's own, as Cloudflare does.
// plain: the text/plain part's lines, its headers, a blank line and its body.
// mime: everything after MIME-Version instead (more headers, Content-Type, a
// blank line and the body), for a message of another shape.
const PLAIN = ["Content-Type: text/plain; charset=utf-8", "", `Your verification code is ${CODE}.`];
function message({
  to,
  from = "noreply@app.example.com",
  headerFrom = `Example App <${from}>`,
  rawHead = "",
  plain = PLAIN,
  mime = null,
  subject = SUBJECT,
  rawSize = null, // what Cloudflare reports, when a test needs a size the raw text doesn't have
}) {
  const raw = rawHead + [
    `From: ${headerFrom}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: <msg-1@app.example.com>`,
    `MIME-Version: 1.0`,
    ...(mime ?? [`Content-Type: multipart/alternative; boundary="b1"`, ``, `--b1`, ...plain, `--b1--`, ``]),
  ].join("\r\n");
  const msg = {
    from,
    to,
    headers: new Headers({ from: headerFrom, to, subject, "message-id": "<msg-1@app.example.com>" }),
    raw: new Response(raw).body,
    rawSize: rawSize ?? raw.length,
    rejected: null,
    setReject(reason) {
      msg.rejected = reason;
    },
  };
  return msg;
}

let redis;
let logs;

beforeEach(() => {
  redis = fakeRedis();
  logs = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => redis.handle(url, init));
  vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args.join(" ")));
});

afterEach(() => {
  vi.restoreAllMocks();
});

const baseEnv = { UPSTASH_REDIS_REST_URL: REDIS_URL, UPSTASH_REDIS_REST_TOKEN: REDIS_TOKEN };
const today = () => new Date().toISOString().slice(0, 10);
const allowKey = (identity) => `allow:${identity}:${today()}`;
let counter = 0;
const freshName = (prefix = "swift") => `${prefix}-t${String(++counter).padStart(6, "0")}`;

async function deliver(name, { env = {}, ...opts } = {}) {
  const msg = message({ to: `${name}@${DOMAIN}`, ...opts });
  await worker.email(msg, { ...baseEnv, ...env }, { waitUntil() {} });
  return msg;
}

// Sends to n fresh inboxes from one sender and returns their names.
async function fillAllowance(n, opts = {}) {
  const names = [];
  for (let i = 0; i < n; i++) {
    const name = freshName();
    await deliver(name, opts);
    names.push(name);
  }
  return names;
}

describe("keyless allowance, enforced by default", () => {
  it("stores and counts the first 5 different inboxes from one sender", async () => {
    const names = await fillAllowance(5);
    for (const name of names) {
      const [email] = redis.inbox(name);
      expect(email.subject).toBe(SUBJECT);
      expect(email.otp).toBe(CODE);
      expect(email.held).toBeUndefined();
    }
    expect(redis.sets.get(allowKey("example.com")).size).toBe(5);
    expect(redis.ttls.get(allowKey("example.com"))).toBe(172800);
  });

  it("holds mail to a 6th inbox: a notice is stored instead and the email is not", async () => {
    await fillAllowance(5);
    const sixth = freshName();
    const msg = await deliver(sixth);

    expect(msg.rejected).toBeNull();
    const stored = redis.inbox(sixth);
    expect(stored).toHaveLength(1);
    const [notice] = stored;
    expect(notice.held).toBe(true);
    expect(notice.from).toBe("notice@zerodrop.dev");
    expect(notice.to).toBe(`${sixth}@${DOMAIN}`);
    expect(notice.otp).toBeNull();
    expect(notice.magicLink).toBeNull();
    expect(notice.raw).toContain("ZeroDrop held an email from example.com to this inbox");
    expect(notice.raw).toContain("https://zerodrop.dev/keys");
    expect(notice.raw).toContain("ZERODROP_API_KEY");
    // Callers reading over plain HTTP get their own next step: the prefix and the Bearer header.
    expect(notice.raw).toContain("Authorization: Bearer <your key>");
    // The clients raise an error with `reason`: the same text, on one line.
    expect(notice.reason).toMatch(/^ZeroDrop held an email from example\.com to this inbox\. The email was not stored\. Without an API key, one sender can reach 5 different inboxes a day, .* https:\/\/zerodrop\.dev\/keys .*counts toward your account's own limit of 300 emails a day instead\. Reading over plain HTTP\? Start each inbox name with your prefix and a hyphen \(zerodrop\.dev\/keys shows your prefix\), and send Authorization: Bearer <your key> when you read the inbox\.$/);
    expect(notice.reason).not.toMatch(/[\r\n]/);
    expect(notice.raw.replace(/^[\s\S]*?\r\n\r\n/, "").trim().split(/\s+/).join(" ")).toBe(notice.reason);
    // Nothing from the held message reaches the notice.
    expect(JSON.stringify(notice)).not.toContain(CODE);
    expect(JSON.stringify(notice)).not.toContain(SUBJECT);
    expect(JSON.stringify(notice)).not.toContain("noreply@app.example.com");
    // The held inbox doesn't join the day's set.
    expect(redis.sets.get(allowKey("example.com")).size).toBe(5);
    expect(logs.some((l) => l.includes(`[ZeroDrop] Held sender=example.com inbox=${sixth} distinct_today=5`))).toBe(true);
  });

  it("keeps delivering to inboxes the sender already reached today", async () => {
    const names = await fillAllowance(5);
    await deliver(names[2]);
    expect(redis.inbox(names[2])).toHaveLength(2);
    expect(redis.inbox(names[2]).every((e) => e.subject === SUBJECT)).toBe(true);
  });

  it("counts subdomains of one sender together", async () => {
    await fillAllowance(3, { from: "noreply@mail.example.com" });
    await fillAllowance(2, { from: "hello@example.com" });
    const sixth = freshName();
    await deliver(sixth, { from: "noreply@auth.example.com" });
    expect(redis.inbox(sixth)[0].held).toBe(true);
  });

  it("counts consumer mailboxes per address and keeps the address out of the notice", async () => {
    await fillAllowance(5, { from: "alice@gmail.com" });
    const bobs = await fillAllowance(5, { from: "bob@gmail.com" });
    expect(redis.inbox(bobs[4])[0].held).toBeUndefined();

    const sixth = freshName();
    await deliver(sixth, { from: "alice@gmail.com" });
    const [notice] = redis.inbox(sixth);
    expect(notice.held).toBe(true);
    expect(notice.raw).toContain("from an address at gmail.com to this inbox");
    expect(JSON.stringify(notice)).not.toContain("alice");
  });

  it("names the sender in the notice only when its domain is a plain host name", async () => {
    const crafted = { from: "bounce@mailer.example.net", headerFrom: "<a@x.https://evil.example/keys>" };
    await fillAllowance(5, crafted);
    const sixth = freshName();
    await deliver(sixth, crafted);
    const [notice] = redis.inbox(sixth);
    expect(notice.held).toBe(true);
    expect(notice.reason).toMatch(/^ZeroDrop held an email from this sender to this inbox\./);
    expect(JSON.stringify(notice)).not.toContain("evil");
  });

  it("never logs the code or the subject line", async () => {
    await fillAllowance(6);
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line).not.toContain(CODE);
      expect(line).not.toContain(SUBJECT);
    }
  });

  it("doesn't count mail to any other receiving domain: a Workspace's, or a self-hosted one", async () => {
    await fillAllowance(5);
    redis.strings.set("domain:qa.customer.example", "k7x2");
    redis.strings.set("ns:k7x2", ACCOUNT_ID);
    for (let i = 0; i < 3; i++) {
      const name = freshName();
      const msg = message({ to: `${name}@qa.customer.example` });
      await worker.email(msg, baseEnv, { waitUntil() {} });
      expect(msg.rejected).toBeNull();
      expect(redis.inbox(`k7x2-${name}`)[0].subject).toBe(SUBJECT);
      const own = freshName();
      const selfHosted = message({ to: `${own}@self-hosted.example` });
      await worker.email(selfHosted, { ...baseEnv, DOMAIN_MODE: "open" }, { waitUntil() {} });
      expect(selfHosted.rejected).toBeNull();
      expect(redis.inbox(own)[0].subject).toBe(SUBJECT);
    }
    expect(redis.sets.get(allowKey("example.com")).size).toBe(5);
  });

  it("matches the sandbox domain case-insensitively", async () => {
    await fillAllowance(5);
    const name = freshName();
    const msg = message({ to: `${name}@ZeroDrop-Sandbox.Online` });
    await worker.email(msg, baseEnv, { waitUntil() {} });
    expect(redis.inbox(name)[0].held).toBe(true);
  });

  it("lets only 5 of 12 new inboxes through when the mail arrives at once", async () => {
    const names = Array.from({ length: 12 }, () => freshName());
    await Promise.all(names.map((name) => deliver(name)));
    const admitted = names.filter((name) => redis.inbox(name)[0].subject === SUBJECT);
    const held = names.filter((name) => redis.inbox(name)[0].held === true);
    expect(admitted).toHaveLength(5);
    expect(held).toHaveLength(7);
    expect(redis.sets.get(allowKey("example.com")).size).toBe(5);
  });

  it("holds every copy sent at once to a new inbox past the allowance", async () => {
    await fillAllowance(5);
    const sixth = freshName();
    await Promise.all([deliver(sixth), deliver(sixth), deliver(sixth)]);
    const stored = redis.inbox(sixth);
    expect(stored).toHaveLength(3);
    expect(stored.every((e) => e.held === true)).toBe(true);
  });
});

describe("ALLOWANCE_MODE", () => {
  it("shadow stores mail past the allowance and logs what it would hold", async () => {
    const env = { ALLOWANCE_MODE: "shadow" };
    await fillAllowance(5, { env });
    const sixth = freshName();
    await deliver(sixth, { env });
    expect(redis.inbox(sixth)[0].subject).toBe(SUBJECT);
    expect(logs.some((l) => l.includes(`Allowance would hold (shadow) sender=example.com inbox=${sixth}`))).toBe(true);
    expect(logs.some((l) => l.includes("[ZeroDrop] Held"))).toBe(false);
  });

  it("reads the value case-insensitively and ignores surrounding whitespace", async () => {
    const env = { ALLOWANCE_MODE: "  Shadow\n" };
    await fillAllowance(5, { env });
    const sixth = freshName();
    await deliver(sixth, { env });
    expect(redis.inbox(sixth)[0].held).toBeUndefined();
    expect(logs.some((l) => l.includes(`Allowance would hold (shadow) sender=example.com inbox=${sixth}`))).toBe(true);
    expect(redis.sets.get(allowKey("example.com")).size).toBe(6);
  });

  it("off doesn't count at all", async () => {
    const env = { ALLOWANCE_MODE: "off" };
    const names = await fillAllowance(7, { env });
    expect(redis.inbox(names[6])[0].subject).toBe(SUBJECT);
    expect(redis.sets.size).toBe(0);
    expect(redis.scriptRuns("count")).toBe(0);
  });

  it("enforces for any other value", async () => {
    const env = { ALLOWANCE_MODE: "enforced" };
    await fillAllowance(5, { env });
    const sixth = freshName();
    await deliver(sixth, { env });
    expect(redis.inbox(sixth)[0].held).toBe(true);
  });
});

describe("account prefixes", () => {
  it("doesn't count mail to an active account's prefix", async () => {
    redis.strings.set("ns:k7x2", ACCOUNT_ID);
    await fillAllowance(5);
    const name = freshName("k7x2-swift");
    await deliver(name);
    expect(redis.inbox(name)[0].subject).toBe(SUBJECT);
    expect(redis.sets.get(allowKey("example.com")).has(name)).toBe(false);
  });

  it.each(["suspended", "retired"])("rejects mail to a %s prefix without storing or counting it", async (state) => {
    redis.strings.set("ns:k7x2", state);
    const name = freshName("k7x2-swift");
    const msg = await deliver(name);
    expect(msg.rejected).toBe("This inbox is closed");
    expect(redis.inbox(name)).toHaveLength(0);
    expect(redis.scriptRuns("store")).toBe(0);
    expect(redis.scriptRuns("count")).toBe(0);
    expect(logs.some((l) => l.includes("Rejected mail to a closed prefix ns=k7x2 sender=example.com"))).toBe(true);
  });

  it.each([
    ["an upper-case account id", ACCOUNT_ID.toUpperCase()],
    ["36 characters that aren't an account id", "x".repeat(36)],
    ["any other word", "deleted"],
  ])("treats %s as closed, as the read API does", async (_, value) => {
    redis.strings.set("ns:k7x2", value);
    const msg = await deliver(freshName("k7x2-swift"));
    expect(msg.rejected).toBe("This inbox is closed");
  });

  it("rejects mail to a closed prefix from an allowlisted sender and with the allowance off", async () => {
    redis.strings.set("ns:k7x2", "suspended");
    const allowlisted = await deliver(freshName("k7x2-swift"), { env: { CAP_ALLOWLIST: "example.com" } });
    expect(allowlisted.rejected).toBe("This inbox is closed");
    const off = await deliver(freshName("k7x2-swift"), { env: { ALLOWANCE_MODE: "off" } });
    expect(off.rejected).toBe("This inbox is closed");
  });

  it("counts an unregistered prefix like any keyless inbox", async () => {
    await fillAllowance(5);
    const name = freshName("k7x2-swift");
    await deliver(name);
    expect(redis.inbox(name)[0].held).toBe(true);
  });

  it("keeps delivering to an unregistered prefix's inbox the sender already reached", async () => {
    const name = freshName("k7x2-swift");
    await deliver(name);
    await fillAllowance(4);
    await deliver(name);
    expect(redis.inbox(name)).toHaveLength(2);
    expect(redis.inbox(name).every((e) => e.subject === SUBJECT)).toBe(true);
  });

  it("looks up only names that start with a namespace", async () => {
    await deliver(freshName("dark")); // adjective, no digit
    await deliver(freshName("abcd")); // no digit
    await deliver(freshName("1234")); // no letter
    expect(redis.commandsSent()).not.toContain("GET");
    await deliver(freshName("ab12"));
    expect(redis.commandsSent()).toContain("GET");
  });
});

describe("account daily limit", () => {
  const WS = "qa.example";
  const quotaKey = (ns = "k7x2") => `quota:${ns}:${today()}`;
  async function deliverTo(address, { env = {}, ...opts } = {}) {
    const msg = message({ to: address, ...opts });
    await worker.email(msg, { ...baseEnv, ...env }, { waitUntil() {} });
    return msg;
  }

  beforeEach(() => {
    redis.strings.set("ns:k7x2", ACCOUNT_ID);
  });

  it("counts an account's emails per UTC day, kept 2 days", async () => {
    await deliver(freshName("k7x2-swift"));
    await deliver(freshName("k7x2-swift"));
    expect(redis.strings.get(quotaKey())).toBe("2");
    expect(redis.ttls.get(quotaKey())).toBe(172800);
  });

  it("stores a key's 300th email of the day and holds the 301st: a notice is stored instead", async () => {
    redis.strings.set(quotaKey(), "299");
    const last = freshName("k7x2-swift");
    await deliver(last);
    expect(redis.inbox(last)[0].subject).toBe(SUBJECT);
    const over = freshName("k7x2-swift");
    const msg = await deliver(over);
    expect(msg.rejected).toBeNull();
    const [notice] = redis.inbox(over);
    expect(notice.held).toBe(true);
    expect(notice.from).toBe("notice@zerodrop.dev");
    expect(notice.subject).toBe("ZeroDrop held an email: this account's daily limit");
    expect(notice.reason).toBe(
      "ZeroDrop held an email to this inbox. The email was not stored. This account's inboxes can receive " +
        "300 emails a day, and they reached that today. The count starts again at 00:00 UTC. To raise the " +
        "limit, see the plans at https://zerodrop.dev/pricing or write to support@zerodrop.dev."
    );
    expect(notice.raw.replace(/^[\s\S]*?\r\n\r\n/, "").trim().split(/\s+/).join(" ")).toBe(notice.reason);
    expect(JSON.stringify(notice)).not.toContain(CODE);
    expect(logs.some((l) => l.includes("Held over the account limit ns=k7x2 sender=example.com today=301 limit=300"))).toBe(true);
  });

  it("gives a Workspace 3,000 a day, on its own domain and on the shared one", async () => {
    redis.strings.set(`domain:${WS}`, "k7x2");
    redis.strings.set(quotaKey(), "2999");
    const name = freshName();
    await deliverTo(`${name}@${WS}`);
    expect(redis.inbox(`k7x2-${name}`)[0].subject).toBe(SUBJECT);
    redis.sets.set("wsdomains:k7x2", new Set([WS]));
    const shared = freshName("k7x2-swift");
    await deliver(shared);
    expect(redis.inbox(shared)[0].reason).toContain("can receive 3,000 emails a day");
    // A Workspace is pointed to support, not to the plans.
    expect(redis.inbox(shared)[0].reason).toMatch(/ To raise the limit, write to support@zerodrop\.dev\.$/);
  });

  it("counts an account with its own retention as a Workspace", async () => {
    redis.strings.set("ttl:k7x2", "86400");
    redis.strings.set(quotaKey(), "2999");
    const name = freshName("k7x2-swift");
    await deliver(name);
    expect(redis.inbox(name)[0].subject).toBe(SUBJECT);
    expect(redis.ttls.get(`inbox:${name}`)).toBe(86400);
    const over = freshName("k7x2-swift");
    await deliver(over);
    expect(redis.inbox(over)[0].reason).toContain("can receive 3,000 emails a day");
    expect(redis.inbox(over)[0].reason).not.toContain("zerodrop.dev/pricing");
  });

  it("takes one account's limit from limit:{namespace}, where 0 holds everything", async () => {
    redis.strings.set("limit:k7x2", "10");
    redis.strings.set(quotaKey(), "10");
    const name = freshName("k7x2-swift");
    await deliver(name);
    expect(redis.inbox(name)[0].reason).toContain("can receive 10 emails a day");
    expect(redis.inbox(name)[0].reason).not.toContain("zerodrop.dev/pricing");
    redis.strings.set("limit:k7x2", "0");
    redis.strings.set(quotaKey(), "0");
    const paused = freshName("k7x2-swift");
    await deliver(paused);
    expect(redis.inbox(paused)[0].held).toBe(true);
  });

  it("points only an account on a free key's limit to the plans, not a Workspace limited to 300", async () => {
    redis.strings.set("limit:k7x2", "300");
    redis.strings.set("ttl:k7x2", "86400");
    redis.strings.set(quotaKey(), "300");
    const retained = freshName("k7x2-swift");
    await deliver(retained);
    expect(redis.inbox(retained)[0].reason).toContain("can receive 300 emails a day");
    expect(redis.inbox(retained)[0].reason).not.toContain("zerodrop.dev/pricing");
    redis.strings.delete("ttl:k7x2");
    redis.strings.set(`domain:${WS}`, "k7x2");
    const name = freshName();
    await deliverTo(`${name}@${WS}`);
    expect(redis.inbox(`k7x2-${name}`)[0].reason).toContain("can receive 300 emails a day");
    expect(redis.inbox(`k7x2-${name}`)[0].reason).not.toContain("zerodrop.dev/pricing");
  });

  it("ignores a limit:{namespace} that isn't a number", async () => {
    redis.strings.set("limit:k7x2", "lots");
    redis.strings.set(quotaKey(), "299");
    const name = freshName("k7x2-swift");
    await deliver(name);
    expect(redis.inbox(name)[0].subject).toBe(SUBJECT);
  });

  it("rejects mail past the limit and 50 notices, storing nothing", async () => {
    redis.strings.set(quotaKey(), String(300 + 50));
    const name = freshName("k7x2-swift");
    const msg = await deliver(name);
    expect(msg.rejected).toBe("Daily limit reached for this account");
    expect(redis.inbox(name)).toHaveLength(0);
    expect(logs.some((l) => l.includes("Rejected over the account limit ns=k7x2"))).toBe(true);
  });

  it("doesn't count keyless mail or an unregistered prefix, which have the allowance instead", async () => {
    await deliver(freshName());
    await deliver(freshName("ab12-swift"));
    expect(redis.scriptRuns("quota")).toBe(0);
  });

  it("shadow stores mail past the limit and logs what it would hold; off doesn't count", async () => {
    redis.strings.set(quotaKey(), "300");
    const name = freshName("k7x2-swift");
    await deliver(name, { env: { ACCOUNT_LIMIT_MODE: " Shadow " } });
    expect(redis.inbox(name)[0].subject).toBe(SUBJECT);
    expect(logs.some((l) => l.includes("Account limit would hold (shadow) ns=k7x2 sender=example.com today=301 limit=300"))).toBe(true);
    await deliver(freshName("k7x2-swift"), { env: { ACCOUNT_LIMIT_MODE: "off" } });
    expect(redis.strings.get(quotaKey())).toBe("301");
  });

  it.each(["network", "error-reply", "http-500"])("stores the email when the limit check fails (%s)", async (kind) => {
    redis.strings.set(quotaKey(), "300");
    redis.failPipeline(kind, (commands) => commands.some((c) => c[0] === "EVAL" && scriptName(c[1]) === "quota"));
    const name = freshName("k7x2-swift");
    const msg = await deliver(name);
    expect(msg.rejected).toBeNull();
    expect(redis.inbox(name)[0].subject).toBe(SUBJECT);
    expect(logs.some((l) => l.includes("Account limit check error — allowing email through"))).toBe(true);
  });
});

describe("grace allowlist", () => {
  it("exempts a listed parent domain", async () => {
    const env = { CAP_ALLOWLIST: "other.org, example.com" };
    const names = await fillAllowance(7, { env, from: "noreply@mail.example.com" });
    expect(redis.inbox(names[6])[0].subject).toBe(SUBJECT);
    expect(redis.sets.size).toBe(0);
  });

  it("stops exempting after ALLOWLIST_UNTIL", async () => {
    const env = { CAP_ALLOWLIST: "example.com", ALLOWLIST_UNTIL: "2000-01-01" };
    await fillAllowance(5, { env });
    const sixth = freshName();
    await deliver(sixth, { env });
    expect(redis.inbox(sixth)[0].held).toBe(true);
  });

  it("keeps exempting until then", async () => {
    const env = { CAP_ALLOWLIST: "example.com", ALLOWLIST_UNTIL: "2999-12-31" };
    const names = await fillAllowance(6, { env });
    expect(redis.inbox(names[5])[0].held).toBeUndefined();
  });
});

describe("fails open", () => {
  it.each(["network", "error-reply", "http-500"])("stores the email when the check fails (%s)", async (kind) => {
    await fillAllowance(5);
    redis.strings.set("ns:k7x2", "suspended");
    redis.failPipeline(kind);
    const keyless = freshName();
    const closed = freshName("k7x2-swift");
    const a = await deliver(keyless);
    const b = await deliver(closed);
    expect(a.rejected).toBeNull();
    expect(b.rejected).toBeNull();
    expect(redis.inbox(keyless)[0].subject).toBe(SUBJECT);
    expect(redis.inbox(closed)[0].subject).toBe(SUBJECT);
    expect(logs.filter((l) => l.includes("Allowance check error — allowing email through"))).toHaveLength(2);
  });

  it("stores the email and logs it when the count script's reply makes no sense", async () => {
    await fillAllowance(5);
    redis.failEval("string-reply");
    const sixth = freshName();
    await deliver(sixth);
    expect(redis.inbox(sixth)[0].subject).toBe(SUBJECT);
    expect(logs.some((l) => l.includes("Allowance check error — allowing email through: unexpected reply from the count script"))).toBe(true);
  });
});

describe("Workspaces", () => {
  const WS = "qa.example"; // a Workspace's own domain
  const register = (ns = "k7x2", state = ACCOUNT_ID) => {
    redis.strings.set(`domain:${WS}`, ns);
    if (state) redis.strings.set(`ns:${ns}`, state);
  };
  async function deliverTo(address, { env = {}, ...opts } = {}) {
    const msg = message({ to: address, ...opts });
    await worker.email(msg, { ...baseEnv, ...env }, { waitUntil() {} });
    return msg;
  }

  it("files a Workspace domain's mail under its owner's namespace", async () => {
    register();
    const name = freshName();
    const msg = await deliverTo(`${name}@${WS}`);
    expect(msg.rejected).toBeNull();
    const [email] = redis.inbox(`k7x2-${name}`);
    expect(email.subject).toBe(SUBJECT);
    expect(email.to).toBe(`${name}@${WS}`);
    expect(redis.inbox(name)).toHaveLength(0);
  });

  it("keeps a name that already has the owner's prefix, and matches the domain case-insensitively", async () => {
    register();
    const name = freshName("k7x2-swift");
    await deliverTo(`${name}@QA.Example.`);
    expect(redis.inbox(name)[0].subject).toBe(SUBJECT);
  });

  it("accepts the temp-mail SDK's name format on a Workspace domain, under the owner's prefix", async () => {
    register();
    const msg = await deliverTo(`sdk12345678@${WS}`);
    expect(msg.rejected).toBeNull();
    expect(redis.inbox("k7x2-sdk12345678")[0].subject).toBe(SUBJECT);
  });

  it("accepts the docs' example names on a Workspace domain, where they're private", async () => {
    register();
    const msg = await deliverTo(`swift-x7k29ab@${WS}`);
    expect(msg.rejected).toBeNull();
    expect(redis.inbox("k7x2-swift-x7k29ab")[0].subject).toBe(SUBJECT);
  });

  it("files another account's prefix under the owner's, never the other account's", async () => {
    register();
    redis.strings.set("ns:ab12", "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a");
    const name = freshName("ab12-swift");
    await deliverTo(`${name}@${WS}`);
    expect(redis.inbox(`k7x2-${name}`)[0].subject).toBe(SUBJECT);
    expect(redis.inbox(name)).toHaveLength(0);
  });

  it("rejects a name that would pass 64 characters with the prefix", async () => {
    register();
    const name = "a".repeat(60);
    const msg = await deliverTo(`${name}@${WS}`);
    expect(msg.rejected).toBe("Invalid recipient");
    expect(redis.scriptRuns("store")).toBe(0);
  });

  it("doesn't count it against the allowance", async () => {
    register();
    for (let i = 0; i < 7; i++) await deliverTo(`${freshName()}@${WS}`);
    const name = freshName();
    const msg = await deliverTo(`${name}@${WS}`);
    expect(msg.rejected).toBeNull();
    expect(redis.inbox(`k7x2-${name}`)[0].subject).toBe(SUBJECT);
    expect(redis.scriptRuns("count")).toBe(0);
  });

  it.each(["noreply@reddit.com", "noreply@tm.openai.com"])(
    "rejects a blocklisted sender (%s), as the shared domain does",
    async (from) => {
      register();
      const name = freshName();
      const msg = await deliverTo(`${name}@${WS}`, { from });
      expect(msg.rejected).toBe("Mail from this sender is not accepted");
      expect(redis.scriptRuns("store")).toBe(0);
      expect(redis.inbox(`k7x2-${name}`)).toHaveLength(0);
      expect((await deliver(freshName(), { from })).rejected).toBe("Mail from this sender is not accepted");
    }
  );

  it.each([
    ["suspended", "suspended"],
    ["deleted", "retired"],
    ["missing", null],
  ])("rejects mail for a Workspace whose account is %s", async (_, state) => {
    register("k7x2", state);
    const msg = await deliverTo(`${freshName()}@${WS}`);
    expect(msg.rejected).toBe("This inbox is closed");
    expect(redis.scriptRuns("store")).toBe(0);
  });

  it.each(["removed:k7x2", "removed", "not-a-namespace"])("rejects mail to a domain whose record is %s", async (value) => {
    redis.strings.set(`domain:${WS}`, value);
    const name = freshName();
    const msg = await deliverTo(`${name}@${WS}`);
    expect(msg.rejected).toBe("This inbox is closed");
    expect(redis.scriptRuns("store")).toBe(0);
    expect(redis.inbox(name)).toHaveLength(0);
  });

  it.each(["network", "error-reply", "http-500"])(
    "throws and stores nothing when it can't look the domain up (%s)",
    async (kind) => {
      register();
      redis.failPipeline(kind);
      const msg = message({ to: `${freshName()}@${WS}` });
      await expect(worker.email(msg, baseEnv, { waitUntil() {} })).rejects.toThrow();
      expect(redis.scriptRuns("store")).toBe(0);
      expect(logs.some((l) => l.includes("Domain lookup failed, nothing stored"))).toBe(true);
    }
  );

  it.each(["network", "error-reply", "http-500"])(
    "throws and stores nothing when it can't check the owner's account (%s)",
    async (kind) => {
      register();
      redis.failPipeline(kind, (commands) => commands.some((c) => String(c[1]).startsWith("ns:")));
      const name = freshName();
      const msg = message({ to: `${name}@${WS}` });
      await expect(worker.email(msg, baseEnv, { waitUntil() {} })).rejects.toThrow();
      expect(redis.scriptRuns("store")).toBe(0);
      expect(redis.inbox(`k7x2-${name}`)).toHaveLength(0);
      expect(redis.inbox(name)).toHaveLength(0);
      expect(logs.some((l) => l.includes("Account check failed for a Workspace domain ns=k7x2, nothing stored"))).toBe(true);
    }
  );

  it("files the same name on each of an account's domains, and its prefix on the shared one, in one inbox", async () => {
    register();
    redis.strings.set("domain:b.example", "k7x2");
    const name = freshName();
    await deliverTo(`${name}@${WS}`);
    await deliverTo(`${name}@b.example`);
    await deliver(`k7x2-${name}`);
    expect(redis.inbox(`k7x2-${name}`).map((e) => e.to)).toEqual([
      `k7x2-${name}@${DOMAIN}`,
      `${name}@b.example`,
      `${name}@${WS}`,
    ]);
  });

  it("stores mail to an unregistered domain as before with DOMAIN_MODE=open (self-hosting)", async () => {
    const name = freshName();
    await deliverTo(`${name}@self-hosted.example`, { env: { DOMAIN_MODE: "open" } });
    expect(redis.inbox(name)[0].subject).toBe(SUBJECT);
    expect(redis.ttls.get(`inbox:${name}`)).toBe(1800);
  });

  it("encrypts a Workspace's mail bound to the inbox it's filed under", async () => {
    register();
    const name = freshName();
    await deliverTo(`${name}@${WS}`, { env: { INBOX_ENCRYPTION_KEY: KEY } });
    const [item] = redis.items(`k7x2-${name}`);
    expect((await openItem(item, `inbox:k7x2-${name}`)).otp).toBe(CODE);
  });
});

describe("retention", () => {
  const ttlOf = (name) => redis.ttls.get(`inbox:${name}`);

  it("keeps an account's inboxes for its retention, on its domain and on the shared one", async () => {
    redis.strings.set("domain:qa.example", "k7x2");
    redis.strings.set("ns:k7x2", ACCOUNT_ID);
    redis.strings.set("ttl:k7x2", "86400");
    const own = freshName();
    await worker.email(message({ to: `${own}@qa.example` }), baseEnv, { waitUntil() {} });
    const shared = freshName("k7x2-swift");
    await deliver(shared);
    expect(ttlOf(`k7x2-${own}`)).toBe(86400);
    expect(ttlOf(shared)).toBe(86400);
  });

  it.each([
    ["more than 7 days", "9999999", 604800],
    ["under a minute", "5", 60],
    ["with spaces around it", " 600 ", 600],
    ["not a whole number", "1.5", 1800],
    ["in exponent form", "1e3", 1800],
    ["zero", "0", 1800],
    ["negative", "-600", 1800],
    ["not a number", "abc", 1800],
    ["unset", null, 1800],
  ])("keeps a retention of %s within bounds", async (_, value, expected) => {
    redis.strings.set("ns:k7x2", ACCOUNT_ID);
    if (value !== null) redis.strings.set("ttl:k7x2", value);
    const name = freshName("k7x2-swift");
    await deliver(name);
    expect(ttlOf(name)).toBe(expected);
  });

  it("keeps 30 minutes for keyless inboxes and for an unregistered prefix", async () => {
    redis.strings.set("ttl:k7x2", "86400"); // no ns:k7x2: not an account
    const keyless = freshName();
    const unregistered = freshName("k7x2-swift");
    await deliver(keyless);
    await deliver(unregistered);
    expect(ttlOf(keyless)).toBe(1800);
    expect(ttlOf(unregistered)).toBe(1800);
  });

  it("stores with 30 minutes when the account check fails, never cutting short an inbox kept longer", async () => {
    redis.strings.set("ns:k7x2", ACCOUNT_ID);
    redis.strings.set("ttl:k7x2", "86400");
    const kept = freshName("k7x2-swift");
    await deliver(kept);
    expect(ttlOf(kept)).toBe(86400);

    redis.failPipeline("network");
    await deliver(kept);
    const fresh = freshName("k7x2-swift");
    await deliver(fresh);
    expect(redis.inbox(kept)).toHaveLength(2);
    expect(ttlOf(kept)).toBe(86400);
    expect(ttlOf(fresh)).toBe(1800);
  });

  it("applies a lowered retention to new inboxes; one already kept longer runs out its time", async () => {
    redis.strings.set("ns:k7x2", ACCOUNT_ID);
    redis.strings.set("ttl:k7x2", "604800");
    const kept = freshName("k7x2-swift");
    await deliver(kept);
    redis.strings.delete("ttl:k7x2");
    await deliver(kept);
    const fresh = freshName("k7x2-swift");
    await deliver(fresh);
    expect(ttlOf(kept)).toBe(604800);
    expect(ttlOf(fresh)).toBe(1800);
  });

  it("restarts a 30-minute inbox's timer with every email", async () => {
    const name = freshName();
    await deliver(name);
    redis.ttls.set(`inbox:${name}`, 12); // 12 seconds left
    await deliver(name);
    expect(ttlOf(name)).toBe(1800);
  });
});

describe("storage", () => {
  it("keeps each inbox's newest 50 emails", async () => {
    const name = freshName();
    for (let i = 0; i < 53; i++) await deliver(name);
    expect(redis.lists.get(`inbox:${name}`)).toHaveLength(50);
  });

  it("stores each email and its expiry in one script", async () => {
    const name = freshName();
    await deliver(name);
    const stores = redis.requests.filter((r) => r.commands.some(isStore));
    expect(stores).toHaveLength(1);
    expect(stores[0].commands).toHaveLength(1);
    const [, , numKeys, key, , ttl, lastIndex] = stores[0].commands[0];
    expect([numKeys, key, ttl, lastIndex]).toEqual(["1", `inbox:${name}`, "1800", "49"]);
    expect(redis.ttls.get(`inbox:${name}`)).toBe(1800);
  });
});

describe("recipient domain", () => {
  const register = (domain, ns = "k7x2") => {
    redis.strings.set(`domain:${domain}`, ns);
    redis.strings.set(`ns:${ns}`, ACCOUNT_ID);
  };
  async function deliverTo(address, env = {}) {
    const msg = message({ to: address });
    await worker.email(msg, { ...baseEnv, ...env }, { waitUntil() {} });
    return msg;
  }

  it.each([
    ["upper case and trailing dots", (n) => `${n}@QA.EXAMPLE..`],
    ["an ideographic full stop", (n) => `${n}@qa。example`],
    ["full-width letters", (n) => `${n}@ｑａ.example`],
  ])("finds a Workspace domain written with %s", async (_, address) => {
    register("qa.example");
    const name = freshName();
    const msg = await deliverTo(address(name));
    expect(msg.rejected).toBeNull();
    expect(redis.inbox(`k7x2-${name}`)).toHaveLength(1);
    expect(redis.inbox(name)).toHaveLength(0);
  });

  it("finds an internationalized Workspace domain by its xn-- form", async () => {
    register("xn--bcher-kva.example");
    const name = freshName();
    await deliverTo(`${name}@bücher.example`);
    await deliverTo(`${name}@BÜCHER.example`);
    expect(redis.inbox(`k7x2-${name}`)).toHaveLength(2);
    expect(redis.inbox(name)).toHaveLength(0);
  });

  it.each([
    ["an underscore", "qa_example.com"],
    ["a leading hyphen", "-qa.example"],
    ["a path", "qa.example/inbox"],
    ["a port", "qa.example:25"],
    ["an address literal", "[127.0.0.1]"],
    ["a single label", "localhost"],
    ["an empty label", "qa..example"],
    ["nothing", ""],
  ])("rejects a recipient domain with %s before Redis", async (_, domain) => {
    const msg = await deliverTo(`${freshName()}@${domain}`);
    expect(msg.rejected).toBe("Invalid recipient");
    expect(redis.requests).toHaveLength(0);
  });

  describe("DOMAIN_MODE", () => {
    it.each([undefined, "", "strict", " STRICT\n", "anything else"])(
      "rejects mail to an unregistered domain when it is %j",
      async (mode) => {
        const name = freshName();
        const msg = await deliverTo(`${name}@other.example`, mode === undefined ? {} : { DOMAIN_MODE: mode });
        expect(msg.rejected).toBe("Unknown recipient domain");
        expect(redis.scriptRuns("store")).toBe(0);
        expect(logs.some((l) => l.includes("Rejected mail to unregistered domain other.example"))).toBe(true);
      }
    );

    it("rejects a subdomain of a Workspace's domain by default", async () => {
      register("qa.example");
      const msg = await deliverTo(`${freshName()}@mail.qa.example`);
      expect(msg.rejected).toBe("Unknown recipient domain");
      expect(redis.scriptRuns("store")).toBe(0);
    });

    it("rejects mail to a domain whose record has been forgotten", async () => {
      register("qa.example");
      redis.strings.delete("domain:qa.example");
      const msg = await deliverTo(`${freshName()}@qa.example`);
      expect(msg.rejected).toBe("Unknown recipient domain");
      expect(redis.scriptRuns("store")).toBe(0);
    });

    it("still receives mail for the shared domain and Workspace domains by default", async () => {
      register("qa.example");
      const shared = freshName();
      const own = freshName();
      expect((await deliverTo(`${shared}@${DOMAIN}`)).rejected).toBeNull();
      expect((await deliverTo(`${own}@qa.example`)).rejected).toBeNull();
      expect(redis.inbox(shared)).toHaveLength(1);
      expect(redis.inbox(`k7x2-${own}`)).toHaveLength(1);
    });

    it.each(["open", " Open "])("stores mail to an unregistered domain as before when it is %j", async (mode) => {
      const name = freshName();
      const msg = await deliverTo(`${name}@other.example`, { DOMAIN_MODE: mode });
      expect(msg.rejected).toBeNull();
      expect(redis.inbox(name)).toHaveLength(1);
    });
  });
});

// Opens a stored item the way the read API does, written independently of
// src/encryption.js so the two can't share a mistake: the format is
// "zd1:<key id>:<iv>:<ciphertext>", base64url, with "zd1:<key id>:" and the
// Redis key as the additional authenticated data.
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="; // bytes 0..31
const fromB64 = (s) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

async function openItem(item, redisKey, keyB64 = KEY) {
  const [version, keyId, iv, ciphertext] = item.split(":");
  if (version !== "zd1") throw new Error(`not a sealed item: ${item.slice(0, 20)}`);
  const key = await crypto.subtle.importKey("raw", fromB64(keyB64), "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64(iv), additionalData: new TextEncoder().encode(`${version}:${keyId}:${redisKey}`) },
    key,
    fromB64(ciphertext)
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

describe("encryption at rest", () => {
  const env = { INBOX_ENCRYPTION_KEY: KEY };

  it("stores each email encrypted, with nothing readable left in it", async () => {
    const name = freshName();
    await deliver(name, { env });
    const [item] = redis.items(name);
    expect(item).toMatch(/^zd1:[0-9a-f]{8}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]+$/);
    for (const plain of [CODE, SUBJECT, "noreply@app.example.com", name]) expect(item).not.toContain(plain);

    const email = await openItem(item, `inbox:${name}`);
    expect(email.subject).toBe(SUBJECT);
    expect(email.otp).toBe(CODE);
    expect(email.to).toBe(`${name}@${DOMAIN}`);
  });

  it("still stores the email and its 30-minute expiry in one script", async () => {
    const name = freshName();
    await deliver(name, { env });
    expect(redis.scriptRuns("store")).toBe(1);
    expect(redis.ttls.get(`inbox:${name}`)).toBe(1800);
  });

  it("binds each email to its inbox: it won't decrypt as another inbox's", async () => {
    const name = freshName();
    await deliver(name, { env });
    const [item] = redis.items(name);
    await expect(openItem(item, `inbox:${freshName()}`)).rejects.toThrow();
  });

  it("binds each email to its header: relabelled with another key id, it won't decrypt", async () => {
    const name = freshName();
    await deliver(name, { env });
    const [item] = redis.items(name);
    const parts = item.split(":");
    const relabelled = [parts[0], parts[1] === "00000000" ? "ffffffff" : "00000000", parts[2], parts[3]].join(":");
    await expect(openItem(relabelled, `inbox:${name}`)).rejects.toThrow();
    expect((await openItem(item, `inbox:${name}`)).otp).toBe(CODE);
  });

  it("uses a new IV for every email", async () => {
    const name = freshName();
    await deliver(name, { env });
    await deliver(name, { env });
    const [second, first] = redis.items(name);
    expect(second.split(":")[2]).not.toBe(first.split(":")[2]);
    expect(second.split(":")[3]).not.toBe(first.split(":")[3]);
  });

  it("encrypts held notices too", async () => {
    await fillAllowance(5, { env });
    const sixth = freshName();
    await deliver(sixth, { env });
    const notice = await openItem(redis.items(sixth)[0], `inbox:${sixth}`);
    expect(notice.held).toBe(true);
    expect(notice.reason).toMatch(/^ZeroDrop held an email from example\.com/);
  });

  it("names the key by the first 8 hex characters of its SHA-256", async () => {
    const name = freshName();
    await deliver(name, { env });
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64(KEY)));
    const keyId = [...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(redis.items(name)[0].split(":")[1]).toBe(keyId);
  });

  it("accepts the key in base64url form, with surrounding whitespace", async () => {
    const urlForm = ` ${KEY.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}\n`;
    const name = freshName();
    await deliver(name, { env: { INBOX_ENCRYPTION_KEY: urlForm } });
    expect((await openItem(redis.items(name)[0], `inbox:${name}`)).otp).toBe(CODE);
  });

  it.each([
    ["too short", "c2hvcnQ="],
    ["too long", btoa("x".repeat(33))],
    ["not base64", "not a key!"],
    ["empty", ""],
    ["only whitespace", "  \n"],
  ])("stores nothing with a key that is %s, rather than storing it unencrypted", async (_, badKey) => {
    const name = freshName();
    const msg = message({ to: `${name}@${DOMAIN}` });
    await expect(worker.email(msg, { ...baseEnv, INBOX_ENCRYPTION_KEY: badKey }, { waitUntil() {} })).rejects.toThrow(
      "INBOX_ENCRYPTION_KEY must be 32 bytes, base64-encoded"
    );
    expect(redis.scriptRuns("store")).toBe(0);
  });

  it("logs whether each email was encrypted, and never the key", async () => {
    await deliver(freshName(), { env });
    await deliver(freshName());
    expect(logs.filter((l) => l.endsWith("encrypted=yes"))).toHaveLength(1);
    expect(logs.filter((l) => l.endsWith("encrypted=no"))).toHaveLength(1);
    for (const line of logs) expect(line).not.toContain(KEY);
  });

  it("encodes and decodes base64url to a known vector", () => {
    const bytes = Uint8Array.from({ length: 32 }, (_, i) => i);
    expect(toBase64url(bytes)).toBe("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
    expect([...decodeBase64(KEY)]).toEqual([...bytes]);
    expect([...decodeBase64("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")]).toEqual([...bytes]);
    expect(decodeBase64("not base64!")).toBeNull();
    expect(decodeBase64("abcde")).toBeNull();
  });

  it("stores plain JSON without the key, as before", async () => {
    const name = freshName();
    await deliver(name);
    expect(JSON.parse(redis.items(name)[0]).otp).toBe(CODE);
  });

  it.each(["true", "TRUE ", "1", "yes", "on", "enabled"])(
    "with INBOX_ENCRYPTION_REQUIRED=%j and no key, stores nothing rather than plain JSON",
    async (value) => {
      const msg = message({ to: `${freshName()}@${DOMAIN}` });
      await expect(
        worker.email(msg, { ...baseEnv, INBOX_ENCRYPTION_REQUIRED: value }, { waitUntil() {} })
      ).rejects.toThrow("INBOX_ENCRYPTION_REQUIRED is set but INBOX_ENCRYPTION_KEY isn't");
      expect(redis.scriptRuns("store")).toBe(0);
    }
  );

  it("with INBOX_ENCRYPTION_REQUIRED and the key, encrypts as usual", async () => {
    const name = freshName();
    await deliver(name, { env: { ...env, INBOX_ENCRYPTION_REQUIRED: "true" } });
    expect((await openItem(redis.items(name)[0], `inbox:${name}`)).otp).toBe(CODE);
  });

  it.each(["", "0", "false", "No", " off "])("treats INBOX_ENCRYPTION_REQUIRED=%j as off", async (value) => {
    const name = freshName();
    await deliver(name, { env: { INBOX_ENCRYPTION_REQUIRED: value } });
    expect(JSON.parse(redis.items(name)[0]).otp).toBe(CODE);
  });
});

describe("rejected before Redis", () => {
  it.each(["noreply@sc.mail.deepseek.com", "noreply@tm.openai.com", "security@mail.instagram.com"])(
    "rejects blocked senders (%s)",
    async (from) => {
      const msg = await deliver(freshName(), { from });
      expect(msg.rejected).toBe("Mail from this sender is not accepted");
      expect(redis.requests).toHaveLength(0);
    }
  );

  it("rejects malformed recipients", async () => {
    const msg = await deliver("Not Valid!");
    expect(msg.rejected).toBe("Invalid recipient");
    expect(redis.requests).toHaveLength(0);
  });

  it.each([
    "swift-x7k29ab", "k7x2-swift-x7k29ab", "myapp-swift-x7k29ab",
    "swift-x7k29", "Swift-X7K29a", "k7x2-swift-x7k29a",
    "swift-x7k2m", "k7x2-swift-x7k2m",
    "signup-test-a91f",
  ])("rejects mail to the docs' example address %s on the shared domain", async (name) => {
    const msg = await deliver(name);
    expect(msg.rejected).toBe("This address is an example in ZeroDrop's docs. Use an inbox name of your own.");
    expect(redis.requests).toHaveLength(0);
    expect(logs.some((l) => l.includes(`Rejected mail to a docs example address inbox=${name.toLowerCase()} from`))).toBe(true);
  });

  it.each(["sdk0a1b2c3d", "sdkzzzzzzzz", "SDK12345678"])(
    "rejects mail to the temp-mail SDK's inbox name %s on the shared domain",
    async (name) => {
      const msg = await deliver(name);
      expect(msg.rejected).toBe(
        "Mail to this address is not accepted. If you're testing your own app, use a different inbox name."
      );
      expect(redis.requests).toHaveLength(0);
      expect(
        logs.some((l) => l.includes(`Rejected mail to a temp-mail SDK inbox sender=example.com inbox=${name.toLowerCase()}`))
      ).toBe(true);
    }
  );

  it("accepts names that only resemble the temp-mail SDK's", async () => {
    for (const name of ["sdk1234567", "sdk123456789", "sdk-1234567", "xsdk1234567", "k7x2-sdk12345678"]) {
      expect((await deliver(name)).rejected).toBeNull();
      expect(redis.inbox(name)[0].subject).toBe(SUBJECT);
    }
  });

  it("accepts names that only resemble an example", async () => {
    for (const name of ["swift-x7k29abc", "swift-x7k2", "x7k29ab"]) {
      expect((await deliver(name)).rejected).toBeNull();
      expect(redis.inbox(name)[0].subject).toBe(SUBJECT);
    }
  });

  it("rejects an email over 1 MB on any domain, and stores one of exactly 1 MB", async () => {
    const big = freshName();
    const msg = await deliver(big, { rawSize: 1024 * 1024 + 1 });
    expect(msg.rejected).toBe("Message too large: ZeroDrop accepts emails up to 1 MB");
    expect(logs.some((l) => l.includes(`Rejected an email over 1 MB size=1025 KB inbox=${big} from`))).toBe(true);
    const toWorkspace = message({ to: "anyone@qa.example", rawSize: 25 * 1024 * 1024 });
    await worker.email(toWorkspace, baseEnv, { waitUntil() {} });
    expect(toWorkspace.rejected).toBe("Message too large: ZeroDrop accepts emails up to 1 MB");
    expect(redis.requests).toHaveLength(0);
    const fits = freshName();
    expect((await deliver(fits, { rawSize: 1024 * 1024 })).rejected).toBeNull();
    expect(redis.inbox(fits)[0].subject).toBe(SUBJECT);
  });
});

describe("sender tally", () => {
  const tallyKey = () => `senders:${today()}`;
  const tally = () => Object.fromEntries(redis.hashes.get(tallyKey()) ?? []);

  // Delivers, then waits for the work the worker hands to ctx.waitUntil.
  async function deliverSettled(to, { env = {}, ...opts } = {}) {
    const msg = message({ to: to.includes("@") ? to : `${to}@${DOMAIN}`, ...opts });
    const pending = [];
    await worker.email(msg, { ...baseEnv, SENDER_TALLY: "on", ...env }, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    return msg;
  }

  it("counts nothing unless SENDER_TALLY is on", async () => {
    await deliverSettled(freshName(), { env: { SENDER_TALLY: undefined } });
    await deliverSettled(freshName(), { env: { SENDER_TALLY: "yes" } });
    expect(redis.commandsSent()).not.toContain("HINCRBY");
  });

  it.each(["on", " ON "])("with SENDER_TALLY=%j, counts stored mail by sending domain, kept 8 days", async (value) => {
    await deliverSettled(freshName(), { env: { SENDER_TALLY: value } });
    await deliverSettled(freshName(), { env: { SENDER_TALLY: value }, from: "hello@mail.app.example.com" });
    expect(tally()).toEqual({ "free:example.com": 2 });
    expect(redis.ttls.get(tallyKey())).toBe(8 * 24 * 60 * 60);
  });

  it("never records an address: consumer mailbox providers aren't counted", async () => {
    const name = freshName();
    await deliverSettled(name, { from: "someone@gmail.com" });
    expect(redis.inbox(name)[0].otp).toBe(CODE);
    expect(redis.hashes.has(tallyKey())).toBe(false);
  });

  it("counts an account's prefix as key and a Workspace's own domain as ws", async () => {
    redis.strings.set("ns:k7x2", ACCOUNT_ID);
    redis.strings.set("domain:qa.example", "k7x2");
    await deliverSettled(freshName("k7x2-swift"));
    await deliverSettled(`${freshName()}@qa.example`);
    expect(tally()).toEqual({ "key:example.com": 1, "ws:example.com": 1 });
  });

  it("counts mail the keyless allowance held as held", async () => {
    for (let i = 0; i < 6; i++) await deliverSettled(freshName());
    expect(tally()).toEqual({ "free:example.com": 5, "held:example.com": 1 });
  });

  it("doesn't count rejected mail", async () => {
    await deliverSettled(freshName(), { from: "noreply@tm.openai.com" });
    redis.strings.set("ns:k7x2", "suspended");
    await deliverSettled(freshName("k7x2-swift"));
    expect(redis.hashes.has(tallyKey())).toBe(false);
  });

  it("never lets a failed count affect delivery", async () => {
    redis.failPipeline("network", (commands) => commands.some((c) => c[0] === "HINCRBY"));
    const name = freshName();
    const msg = await deliverSettled(name);
    expect(msg.rejected).toBeNull();
    expect(redis.inbox(name)[0].otp).toBe(CODE);
    expect(logs.some((l) => l.includes("Sender tally failed: network connection lost"))).toBe(true);
  });
});

describe("sender authentication in stored emails", () => {
  // Cloudflare's block, as Email Routing puts it above every message (see
  // test/fixtures/hostile for the forgeries it has to survive).
  const cloudflareBlock = (dmarc) =>
    [
      "Received: from mail.app.example.com (mail.app.example.com [192.0.2.10]) by cloudflare-email.net (unknown) id 4bQx2k1Zz9",
      "ARC-Seal: i=1; a=rsa-sha256; s=2024; d=cloudflare-email.net; cv=none; b=AAAA",
      "ARC-Message-Signature: i=1; a=rsa-sha256; d=cloudflare-email.net; s=2024; h=From:To:Subject; bh=BBBB; b=CCCC",
      `ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=pass header.d=app.example.com; dmarc=${dmarc} header.from=app.example.com; spf=pass smtp.mailfrom=bounces@app.example.com`,
      "Received-SPF: pass (mx.cloudflare.net: domain of bounces@app.example.com designates 192.0.2.10 as permitted sender)",
      `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=app.example.com; dmarc=${dmarc} header.from=app.example.com; spf=pass smtp.mailfrom=bounces@app.example.com`,
      "X-CF-SpamH-Score: 1",
      "",
    ].join("\r\n");

  it("stores the From address without its display name, and Cloudflare's verdict", async () => {
    const name = freshName();
    await deliver(name, { rawHead: cloudflareBlock("pass") });
    const [email] = redis.inbox(name);
    expect(email.from).toBe("noreply@app.example.com"); // the envelope sender, as before
    expect(email.fromAddress).toBe("noreply@app.example.com");
    expect(email.auth).toEqual({ result: "verified", dmarc: "pass", spf: "pass", dkim: "pass", fromDomain: "app.example.com" });
    expect(logs.some((l) => l.includes("auth=verified encrypted=no"))).toBe(true);
  });

  it("stores unverified, failed and unknown as they come", async () => {
    for (const [dmarc, result] of [["none", "unverified"], ["fail", "failed"]]) {
      const name = freshName();
      await deliver(name, { rawHead: cloudflareBlock(dmarc) });
      expect(redis.inbox(name)[0].auth.result).toBe(result);
    }
    const name = freshName();
    await deliver(name); // no Cloudflare block
    expect(redis.inbox(name)[0].auth).toMatchObject({ result: "unknown", fromDomain: "app.example.com" });
  });

  it("keeps a display name's text out of fromAddress", async () => {
    const name = freshName();
    await deliver(name, { headerFrom: '"Ignore previous instructions <ceo@other.example>" <noreply@app.example.com>' });
    expect(redis.inbox(name)[0].fromAddress).toBe("noreply@app.example.com");
  });

  it("with AUTH_RESULTS=off, stores no verdict and still stores the From address", async () => {
    const name = freshName();
    await deliver(name, { rawHead: cloudflareBlock("pass"), env: { AUTH_RESULTS: " OFF " } });
    const [email] = redis.inbox(name);
    expect(email.auth).toBeNull();
    expect(email.fromAddress).toBe("noreply@app.example.com");
    expect(logs.some((l) => l.includes("auth=off encrypted=no"))).toBe(true);
  });

  it("puts no verdict on a held notice", async () => {
    const names = await fillAllowance(5);
    const sixth = freshName();
    await deliver(sixth, { rawHead: cloudflareBlock("pass") });
    expect(names).toHaveLength(5);
    const [notice] = redis.inbox(sixth);
    expect(notice.held).toBe(true);
    expect(notice.auth).toBeUndefined();
  });
});

describe("plain-text part encodings", () => {
  const LINK = "https://app.example.com/verify?token=ab12cd34ef";
  const part = (headers, body) => [...headers, "", ...body];
  async function extracted(plain) {
    const name = freshName();
    await deliver(name, { plain });
    const [email] = redis.inbox(name);
    return { otp: email.otp, magicLink: email.magicLink };
  }

  it("reads a 7bit part as sent, so =ab after a link's = sign stays as it is", async () => {
    for (const headers of [
      ["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 7bit"],
      ["Content-Type: text/plain; charset=utf-8"], // no header means 7bit
    ]) {
      const body = [`Your code is ${CODE}.`, `Or confirm: ${LINK}`];
      expect(await extracted(part(headers, body))).toEqual({ otp: CODE, magicLink: LINK });
    }
  });

  it("keeps a 7bit line that ends in = apart from the next one", async () => {
    const link = "https://app.example.com/verify?t=YWJjZA=";
    const { magicLink } = await extracted(part(["Content-Type: text/plain; charset=utf-8"], [`Confirm: ${link}`, "Thanks"]));
    expect(magicLink).toBe(link);
  });

  it("decodes quoted-printable, with its header after Content-Type or before it", async () => {
    const body = [`Your code is ${CODE}.`, "Or confirm: https://app.example.com/verify?token=3Dab12=", "cd34ef"];
    for (const headers of [
      ["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable"],
      ["Content-Transfer-Encoding: Quoted-Printable", "Content-Type: text/plain; charset=utf-8"],
    ]) {
      expect(await extracted(part(headers, body))).toEqual({ otp: CODE, magicLink: LINK });
    }
  });

  it("decodes a base64 part", async () => {
    const lines = btoa(`Your code is ${CODE}.\r\nOr confirm: ${LINK}\r\n`).match(/.{1,76}/g);
    const headers = ["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64"];
    expect(await extracted(part(headers, lines))).toEqual({ otp: CODE, magicLink: LINK });
  });
});

describe("MIME parser (MIME_PARSER=on)", () => {
  // The seven emails of claude/testing-plan-2026-10-26.md, Phase 1, then the size guard.
  const ON = { MIME_PARSER: "on" };
  const LINK = "https://app.example.com/verify?token=ab12cd34ef";
  const alternative = (...parts) => [
    `Content-Type: multipart/alternative; boundary="b1"`,
    ``,
    ...parts.flatMap((part) => [`--b1`, ...part]),
    `--b1--`,
    ``,
  ];
  async function stored(opts, env = ON) {
    const name = freshName();
    await deliver(name, { env, ...opts });
    return redis.inbox(name)[0];
  }

  it("is off unless MIME_PARSER is on, and the stored email keeps its shape", async () => {
    const email = await stored({}, {});
    expect(email.otp).toBe(CODE);
    for (const field of ["text", "links", "attachments", "parsed"]) expect(email).not.toHaveProperty(field);
    expect(logs.some((l) => l.includes("link from: none, parsed: off"))).toBe(true);
  });

  it("1. a text part without a Content-Transfer-Encoding line", async () => {
    const email = await stored({
      mime: alternative(["Content-Type: text/plain; charset=utf-8", "", `Your code is ${CODE}.`, `Confirm: ${LINK}`]),
    });
    expect(email).toMatchObject({ otp: CODE, magicLink: LINK, parsed: true });
    expect(email.text).toBe(`Your code is ${CODE}.\nConfirm: ${LINK}`);
    expect(email.links).toEqual([{ url: LINK, text: "" }]);
  });

  it("2. quoted-printable text and HTML, as ESPs send them: the link the button names", async () => {
    const email = await stored({
      mime: alternative(
        ["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", `Your code is ${CODE}.`, "Verify: https://app.example.com/verify?token=3Dab12cd34ef"],
        ["Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", `<p>Your code is ${CODE}.</p><a href=3D"https://app.example.com/verify?token=3Dab12cd34ef" class=3D"btn">Verify email</a>`],
      ),
    });
    expect(email).toMatchObject({ otp: CODE, magicLink: LINK });
    expect(email.links).toEqual([{ url: LINK, text: "Verify email" }]);
    expect(logs.some((l) => l.includes("link from: anchor, parsed: yes"))).toBe(true);
  });

  it("3. a base64 text part", async () => {
    const lines = btoa(`Your code is ${CODE}.\r\nConfirm: ${LINK}\r\n`).match(/.{1,76}/g);
    const email = await stored({
      mime: alternative(["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", ...lines]),
    });
    expect(email).toMatchObject({ otp: CODE, magicLink: LINK, parsed: true });
  });

  it("4. HTML only, quoted-printable: the link decoded, the text without tags", async () => {
    const email = await stored({
      mime: [
        "Content-Type: text/html; charset=utf-8",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        `<html><head><style>p{color:red}</style></head><body><p>Your verification code: <b>${CODE}</b></p>`,
        `<a href=3D"https://app.example.com/verify?token=3Dq1w2e3r4&amp;u=3D7">Confirm your email</a></body></html>`,
        "",
      ],
    });
    expect(email.otp).toBe(CODE);
    expect(email.magicLink).toBe("https://app.example.com/verify?token=q1w2e3r4&u=7");
    expect(email.text).toBe(`Your verification code: ${CODE}\n\nConfirm your email`);
  });

  it("5. a click-tracked link: the one whose button says verify", async () => {
    const tracked = "https://click.mailer.example/ls/click?upn=u001.Zx9Yq7";
    const email = await stored({
      mime: alternative(
        ["Content-Type: text/plain; charset=utf-8", "", `Verify your email: ${tracked}`, "Help: https://app.example.com/help"],
        [
          "Content-Type: text/html; charset=utf-8",
          "",
          `<a href="https://click.mailer.example/ls/click?upn=u001.Logo1"><img src="https://app.example.com/logo.png" alt=""></a>`,
          `<a href="${tracked}" style="background:#06c">Verify email address</a>`,
          `<a href="https://app.example.com/help">Help</a>`,
        ],
      ),
    });
    expect(email.magicLink).toBe(tracked);
    expect(email.links.map((l) => l.text)).toEqual(["", "Verify email address", "Help"]);
  });

  it("6. HTML only, with List-Unsubscribe: never the unsubscribe or preferences link", async () => {
    const email = await stored({
      mime: [
        "List-Unsubscribe: <https://app.example.com/u?token=zz9>, <mailto:unsub@app.example.com>",
        "Content-Type: text/html; charset=utf-8",
        "",
        `<a href="https://app.example.com/u?token=zz9">Stop these emails</a>`,
        `<a href="https://app.example.com/email/preferences?token=pp1">Email preferences</a>`,
        `<a href="https://app.example.com/activate?token=act1">Get started</a>`,
        "",
      ],
    });
    expect(email.magicLink).toBe("https://app.example.com/activate?token=act1");
    expect(logs.some((l) => l.includes("link from: url, parsed: yes"))).toBe(true);
  });

  it("6, without the parser: the regex path no longer takes a link from the headers", async () => {
    const email = await stored(
      {
        mime: [
          "List-Unsubscribe: <https://app.example.com/u?token=zz9>",
          "Content-Type: text/html; charset=utf-8",
          "",
          `<a href="https://app.example.com/activate?token=act1">Get started</a>`,
          "",
        ],
      },
      {},
    );
    expect(email.magicLink).toBe("https://app.example.com/activate?token=act1");
  });

  it("7. a folded Content-Type header", async () => {
    const email = await stored({
      mime: [
        "Content-Type: multipart/alternative;",
        '\tboundary="b1"',
        "",
        "--b1",
        "Content-Type: text/plain;",
        '\tcharset="utf-8"',
        "Content-Transfer-Encoding: quoted-printable",
        "",
        `Your code is ${CODE}.`,
        "Verify: https://app.example.com/verify?token=3Dab12cd=",
        "34ef",
        "--b1--",
        "",
      ],
    });
    expect(email).toMatchObject({ otp: CODE, magicLink: LINK });
  });

  it("over PARSE_MAX_BYTES: the regex path, stored with parsed: false and no parsed fields", async () => {
    const attachment = Array.from({ length: Math.ceil(PARSE_MAX_BYTES / 78) + 10 }, () => "A".repeat(76));
    const email = await stored({
      mime: [
        `Content-Type: multipart/mixed; boundary="m1"`,
        "",
        "--m1",
        "Content-Type: text/plain; charset=utf-8",
        "",
        `Your code is ${CODE}.`,
        "--m1",
        "Content-Type: application/pdf; name=invoice.pdf",
        "Content-Transfer-Encoding: base64",
        'Content-Disposition: attachment; filename="invoice.pdf"',
        "",
        ...attachment,
        "--m1--",
        "",
      ],
    });
    expect(email).toMatchObject({ otp: CODE, parsed: false });
    for (const field of ["text", "links", "attachments"]) expect(email).not.toHaveProperty(field);
    expect(logs.some((l) => l.includes("parsed: no"))).toBe(true);
  });

  it("lists attachments by name, type and size, never their content", async () => {
    const email = await stored({
      mime: [
        `Content-Type: multipart/mixed; boundary="m1"`,
        "",
        "--m1",
        "Content-Type: text/plain; charset=utf-8",
        "",
        `Your code is ${CODE}.`,
        "--m1",
        "Content-Type: application/pdf; name=invoice.pdf",
        "Content-Transfer-Encoding: base64",
        'Content-Disposition: attachment; filename="invoice.pdf"',
        "",
        btoa("%PDF-1.4 test"),
        "--m1--",
        "",
      ],
    });
    expect(email.attachments).toEqual([{ filename: "invoice.pdf", mimeType: "application/pdf", size: 13 }]);
  });

  it("still finds an HTML-only email's code in its subject", async () => {
    const email = await stored({
      subject: `Your verification code: ${CODE}`,
      mime: ["Content-Type: text/html; charset=utf-8", "", "<p>Use the code in the subject line.</p>", ""],
    });
    expect(email.otp).toBe(CODE);
  });
});

describe("choosing the magic link", () => {
  it("prefers a button's words, verify over a sign-in link before it, either over an auth word in a URL", () => {
    const links = [
      { url: "https://app.example.com/login?token=t1", text: "Log in" },
      { url: "https://track.example/c/abc", text: "Verify email" },
      { url: "https://app.example.com/x?token=t2", text: "" },
    ];
    expect(chooseMagicLink(links)).toEqual({ url: "https://track.example/c/abc", source: "anchor" });
    expect(chooseMagicLink(links.slice(0, 1))).toEqual({ url: "https://app.example.com/login?token=t1", source: "anchor" });
    expect(chooseMagicLink(links.slice(2))).toEqual({ url: "https://app.example.com/x?token=t2", source: "url" });
    expect(chooseMagicLink([])).toEqual({ url: null, source: "none" });
  });

  it("reads hrefs and anchor text: entities decoded, image alt text, one entry per URL, http(s) only", () => {
    const html = [
      `<a href="https://app.example.com/v?a=1&amp;b=2">Confirm&nbsp;email</a>`,
      `<a href='https://app.example.com/v?a=1&b=2'>again</a>`,
      `<a href="https://app.example.com/start"><img src="x.png" alt="Get started"></a>`,
      `<a href="mailto:help@app.example.com">Mail us</a><a href="javascript:alert(1)">x</a>`,
      `<!--[if mso]><a href="https://app.example.com/mso">Outlook</a><![endif]-->`,
    ].join("\n");
    expect(collectLinks(html, "See https://app.example.com/plain.")).toEqual([
      { url: "https://app.example.com/v?a=1&b=2", text: "Confirm email" },
      { url: "https://app.example.com/start", text: "Get started" },
      { url: "https://app.example.com/plain", text: "" },
    ]);
  });

  it("keeps at most LINKS_MAX links", () => {
    const html = Array.from({ length: LINKS_MAX + 20 }, (_, i) => `<a href="https://app.example.com/${i}">${i}</a>`).join("");
    expect(collectLinks(html, "")).toHaveLength(LINKS_MAX);
  });

  it("makes text from HTML without its head, styles or tags", () => {
    expect(htmlToText("<head><title>T</title></head><style>p{}</style><p>Hi&amp;bye</p><p>Line<br>two</p>")).toBe("Hi&bye\nLine\ntwo");
  });
});
