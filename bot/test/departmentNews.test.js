const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const { PermissionFlagsBits } = require("discord.js");
const news = require("../src/lib/departmentNews");

const MENTION_EVERYONE = PermissionFlagsBits.MentionEveryone;

// A feed as cs.uowm.gr sends it: the announcement's HTML escaped inside <description>.
const esc = (html) => html.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const item = ({ id, title, html = "<p>Κείμενο.</p>", date = "Thu, 03 Dec 2026 12:44:37 +0200", category = null }) => `<item>
<title>${esc(title)}</title>
<link>https://cs.uowm.gr/el/news/a/${id}/</link>
<guid isPermaLink="true">https://cs.uowm.gr/el/news/a/${id}/</guid>
<pubDate>${date}</pubDate>${category ? `\n<category>${category}</category>` : ""}
<description>${esc(html)}</description>
</item>`;
const feed = (...items) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Ανακοινώσεις</title>${items.join("\n")}</channel></rss>`;

let feedXml = feed();
let feedStatus = 200;
const fakeFetch = async () => ({ ok: feedStatus === 200, status: feedStatus, text: async () => feedXml });

// In-memory tables.
const items = new Map();
const state = new Map();
const ITEM_COLS = ["guid", "title", "link", "description", "categories", "published_at", "content_hash", "channel_id", "message_id", "posted_at", "skipped", "attempts", "last_error"];
const pool = {
    query: async (sql, p = []) => {
        if (sql.startsWith("CREATE TABLE")) return [];
        if (sql.startsWith("SELECT state_value FROM news_state")) return state.has(p[0]) ? [{ state_value: state.get(p[0]) }] : [];
        if (sql.startsWith("INSERT INTO news_state")) { state.set(p[0], p[1]); return []; }
        if (sql.startsWith("DELETE FROM news_state")) { state.delete(p[0]); return []; }
        if (sql.startsWith("SELECT * FROM news_items WHERE guid")) return items.has(p[0]) ? [{ ...items.get(p[0]) }] : [];
        if (sql.startsWith("SELECT * FROM news_items ORDER BY")) return [...items.values()].sort((a, b) => String(b.published_at).localeCompare(String(a.published_at))).slice(0, p[0]).map((r) => ({ ...r }));
        if (sql.startsWith("SELECT COUNT(*)")) return [{ n: items.size }];
        if (sql.trim().startsWith("INSERT INTO news_items")) { items.set(p[0], Object.fromEntries(ITEM_COLS.map((c, i) => [c, p[i]]))); return []; }
        return [];
    },
};

// A Discord channel that keeps its messages and says whom a message notified (like Discord, only
// with the permission: discordPings).
const CHANNEL = "222222222222222222";
const messages = new Map();
let discordPings = true;
let sendFails = false;
let nextId = 1;
const channel = {
    id: CHANNEL, name: "ανακοινώσεις-τμήματος", type: 0, rawPosition: 1, parent: null, permissionsFor: () => ({ has: (perm) => discordPings || perm !== MENTION_EVERYONE }),
    send: async (payload) => {
        if (sendFails) throw new Error("Missing Access");
        const id = `m${nextId++}`;
        messages.set(id, payload);
        const everyone = discordPings && Boolean(payload.allowedMentions?.parse?.includes("everyone"));
        return { id, mentions: { everyone, roles: new Map() } };
    },
    messages: { fetch: async (id) => {
        if (!messages.has(id)) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        return { id, edit: async (payload) => messages.set(id, { ...messages.get(id), ...payload }), delete: async () => messages.delete(id) };
    } },
};
const client = { channels: { fetch: async () => channel } };
const logs = [];
const log = async (embed) => logs.push(embed.toJSON());
const run = (extra = {}) => news.check(client, pool, { fetchImpl: fakeFetch, log, ...extra });
const embedOf = (id) => messages.get(id).embeds[0].toJSON();

async function settings(extra = {}) {
    const errors = await news.saveSettings(pool, { enabled: true, channelId: CHANNEL, feedUrl: news.FEED_URL, intervalMinutes: 10, ping: "", color: "#F4A11C", iconUrl: "https://cs.uowm.gr/icon.png", edits: true, ...extra });
    assert.deepEqual(errors, []);
}

test("the feed is read: entities, CDATA, categories and dates", () => {
    const list = news.parseFeed(feed(
        item({ id: "a1", title: "Ορκωμοσία & τελετή", category: "Πρωτοετών" }),
        `<item><title><![CDATA[Με <CDATA>]]></title><link>https://cs.uowm.gr/x/</link><description><![CDATA[<p>Γεια</p>]]></description></item>`,
    ));
    assert.equal(list.length, 2);
    assert.equal(list[0].title, "Ορκωμοσία & τελετή");
    assert.deepEqual(list[0].categories, ["Πρωτοετών"]);
    assert.equal(list[0].publishedAt.toISOString(), "2026-12-03T10:44:37.000Z");
    assert.equal(list[0].description, "<p>Κείμενο.</p>");
    assert.equal(list[1].title, "Με <CDATA>");
    assert.equal(list[1].guid, "https://cs.uowm.gr/x/");
    assert.equal(list[1].publishedAt, null);
    assert.throws(() => news.parseFeed("<html>404</html>"), /RSS/);
    assert.deepEqual(news.parseFeed(feed()), []);
    const atom = news.parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:1</id><title>Atom</title><link rel="alternate" href="https://cs.uowm.gr/a/"/><updated>2026-12-01T10:00:00Z</updated><summary>Σύνοψη</summary></entry></feed>`);
    assert.deepEqual([atom[0].guid, atom[0].link, atom[0].description], ["tag:1", "https://cs.uowm.gr/a/", "Σύνοψη"]);
});

test("the announcement's HTML becomes Discord markdown", () => {
    const md = news.htmlToMarkdown('<p>Πρώτη γραμμή<br>δεύτερη *όχι bold* 2026_2027</p><p><strong>Σημαντικό</strong> στο <a href="https://students.uowm.gr/">UniverSIS</a>, <a href="https://cs.uowm.gr/a_b">https://cs.uowm.gr/a_b</a></p><p>Συνημμένα:</p><ul><li><a href="https://cs.uowm.gr/f.pdf">Πρόγραμμα [v2]</a> (PDF)</li><li>Δεύτερο</li></ul>');
    assert.equal(md, [
        "Πρώτη γραμμή",
        "δεύτερη \\*όχι bold\\* 2026\\_2027",
        "",
        "**Σημαντικό** στο [UniverSIS](https://students.uowm.gr/), <https://cs.uowm.gr/a_b>",
        "",
        "Συνημμένα:",
        "• [Πρόγραμμα \\[v2\\]](https://cs.uowm.gr/f.pdf) (PDF)",
        "• Δεύτερο",
    ].join("\n"));
    assert.equal(news.htmlToMarkdown('<p>Δες https://cs.uowm.gr/a_b_c εδώ &amp; εκεί&nbsp;!</p><script>x</script><a href="javascript:alert(1)">κλικ</a>'), "Δες https://cs.uowm.gr/a_b_c εδώ & εκεί !\n\nκλικ");
    const long = news.shorten(`${"α".repeat(120)}\n${"β".repeat(150)}`, 200,"https://cs.uowm.gr/a/");
    assert.ok(long.startsWith("α".repeat(120) + "\n\n[… συνέχεια"), long);
    assert.ok(long.length <= 200);
    assert.equal(news.shorten("μικρό", 90, "x"), "μικρό");
});

test("the first read only marks what is in the feed; a new announcement is posted with its button", async () => {
    await settings();
    feedXml = feed(item({ id: "a2", title: "Δεύτερη", date: "Wed, 02 Dec 2026 10:00:00 +0200" }), item({ id: "a1", title: "Πρώτη", date: "Tue, 01 Dec 2026 10:00:00 +0200" }));
    const first = await run();
    assert.equal(first.seeded, 2);
    assert.equal(first.posted.length, 0);
    assert.equal(messages.size, 0);

    feedXml = feed(
        item({ id: "a4", title: "Τέταρτη", date: "Fri, 04 Dec 2026 10:00:00 +0200", category: "Πρωτοετών", html: '<p>Νέο <a href="https://cs.uowm.gr/f.pdf">αρχείο</a></p>' }),
        item({ id: "a3", title: "Τρίτη", date: "Thu, 03 Dec 2026 10:00:00 +0200" }),
        item({ id: "a2", title: "Δεύτερη", date: "Wed, 02 Dec 2026 10:00:00 +0200" }),
    );
    const second = await run();
    assert.deepEqual(second.posted.map((i) => i.title), ["Τρίτη", "Τέταρτη"]); // oldest first
    const posted = await news.getItem(pool, "https://cs.uowm.gr/el/news/a/a4/");
    const embed = embedOf(posted.messageId);
    assert.equal(embed.title, "Τέταρτη");
    assert.equal(embed.url, "https://cs.uowm.gr/el/news/a/a4/");
    assert.equal(embed.description, "Νέο [αρχείο](https://cs.uowm.gr/f.pdf)");
    assert.equal(embed.footer.text, "Τμήμα Πληροφορικής ΠΔΜ · Πρωτοετών");
    assert.equal(embed.footer.icon_url, "https://cs.uowm.gr/icon.png");
    assert.equal(embed.timestamp, "2026-12-04T08:00:00.000Z");
    const button = messages.get(posted.messageId).components[0].toJSON().components[0];
    assert.deepEqual([button.label, button.url], ["Άνοιγμα στο cs.uowm.gr", "https://cs.uowm.gr/el/news/a/a4/"]);
    assert.equal(messages.get(posted.messageId).content, undefined);
    assert.deepEqual(messages.get(posted.messageId).allowedMentions, { parse: [] });

    // Nothing new: nothing posted again.
    assert.equal((await run()).posted.length, 0);
    assert.equal(messages.size, 2);
});

test("an announcement the site changes is edited in Discord, without a ping", async () => {
    feedXml = feed(
        item({ id: "a4", title: "Τέταρτη (διόρθωση)", date: "Fri, 04 Dec 2026 10:00:00 +0200", html: "<p>Νέα ώρα.</p>" }),
        item({ id: "a3", title: "Τρίτη", date: "Thu, 03 Dec 2026 10:00:00 +0200" }),
    );
    const result = await run();
    assert.deepEqual(result.edited.map((i) => i.title), ["Τέταρτη (διόρθωση)"]);
    const posted = await news.getItem(pool, "https://cs.uowm.gr/el/news/a/a4/");
    assert.equal(embedOf(posted.messageId).description, "Νέα ώρα.");
    assert.deepEqual(messages.get(posted.messageId).allowedMentions, { parse: [] });
    assert.equal(messages.size, 2);
});

test("the ping goes with the new announcement, and a ping Discord ignored is reported", async () => {
    await settings({ ping: "everyone" });
    feedXml = feed(item({ id: "a5", title: "Πέμπτη", date: "Sat, 05 Dec 2026 10:00:00 +0200" }));
    const ok = await run();
    const sent = messages.get(ok.posted[0].messageId);
    assert.equal(sent.content, "@everyone");
    assert.deepEqual(sent.allowedMentions, { parse: ["everyone"] });
    assert.equal(ok.pingFailed, false);

    discordPings = false;
    logs.length = 0;
    feedXml = feed(item({ id: "a6", title: "Έκτη", date: "Sat, 05 Dec 2026 11:00:00 +0200" }), item({ id: "a5", title: "Πέμπτη", date: "Sat, 05 Dec 2026 10:00:00 +0200" }));
    const failed = await run();
    assert.equal(failed.pingFailed, true);
    assert.match(logs[0].title, /ping δεν έγινε/);
    discordPings = true;
    await settings();
});

test("a feed where nothing is known is only marked, and the admin log says so", async () => {
    logs.length = 0;
    const before = messages.size;
    feedXml = feed(item({ id: "n1", title: "Α" }), item({ id: "n2", title: "Β" }), item({ id: "n3", title: "Γ" }));
    const result = await run();
    assert.equal(result.seeded, 3);
    assert.equal(messages.size, before);
    assert.match(logs[0].title, /άγνωστο feed/);
});

test("a post that keeps failing is given up after a few tries and logged", async () => {
    logs.length = 0;
    sendFails = true;
    feedXml = feed(item({ id: "f1", title: "Αποτυχία", date: "Sun, 06 Dec 2026 10:00:00 +0200" }), item({ id: "n1", title: "Α" }));
    for (let i = 0; i < news.MAX_ATTEMPTS; i++) await run();
    const stuck = await news.getItem(pool, "https://cs.uowm.gr/el/news/a/f1/");
    assert.equal(stuck.attempts, news.MAX_ATTEMPTS);
    assert.equal(stuck.lastError, "Missing Access");
    assert.equal(logs.length, 1);
    assert.match(logs[0].title, /απέτυχε/);
    sendFails = false;
    assert.equal((await run()).posted.length, 0); // given up: sent only by hand from the panel
});

test("while off nothing is posted; a check on demand only marks what is new", async () => {
    await settings({ enabled: false });
    assert.equal(await news.checkDue(pool), false);
    feedXml = feed(item({ id: "off1", title: "Όσο ήταν ανενεργό" }), item({ id: "n1", title: "Α" }));
    assert.equal((await run()).total, 0); // not forced: not even read
    const forced = await run({ force: true });
    assert.equal(forced.seeded, 1);
    assert.equal(forced.posted.length, 0);
    assert.equal((await news.getItem(pool, "https://cs.uowm.gr/el/news/a/off1/")).skipped, true);
    await settings();
});

test("settings are checked", async () => {
    const errors = await news.saveSettings(pool, { enabled: true, channelId: "", feedUrl: "ftp://x", intervalMinutes: 0, ping: "nobody", color: "orange", iconUrl: "http://x", edits: false });
    assert.equal(errors.length, 6);
    assert.equal((await news.getSettings(pool)).enabled, true); // nothing saved
    state.set("checked_at", new Date().toISOString());
    assert.equal(await news.checkDue(pool), false);
    assert.equal(await news.checkDue(pool, Date.now() + 11 * 60 * 1000), true);
    await settings({ intervalMinutes: 1 });
    assert.equal(await news.checkDue(pool, Date.now() + 50 * 1000), true); // the next tick, a little under a minute later
    assert.equal(await news.checkDue(pool, Date.now() + 30 * 1000), false);
    await settings();
});

test("a feed that fails keeps its error for the panel", async () => {
    feedStatus = 503;
    await assert.rejects(run(), /503/);
    assert.match(await news.getState(pool, "last_error"), /503/);
    feedStatus = 200;
    await run();
    assert.equal(await news.getState(pool, "last_error"), null);
});

// The panel page.
const { createHandler } = require("../src/panel/server");
const session = require("../src/panel/session");

const ADMIN = "111111111111111111";
const roles = new Map([["r-admin", { id: "r-admin", name: "Admin" }]]);
const channels = new Map([[CHANNEL, channel]]);
process.env.ADMIN_ROLE_ID = "r-admin";
const guild = {
    id: "g", ownerId: "0",
    roles: { cache: roles, fetch: async () => roles },
    channels: { cache: channels, fetch: async () => channels },
    members: { me: { id: "bot" }, fetch: async () => ({ id: ADMIN, guild: { ownerId: "0" }, permissions: { has: () => false }, roles: { cache: new Set(["r-admin"]) }, user: { id: ADMIN, username: "a", globalName: "A", avatar: null, tag: "a" } }) },
};
const panelClient = { guilds: { fetch: async () => guild }, channels: { fetch: async (id) => { if (id === CHANNEL) return channel; throw new Error("no log"); } } };
const config = { baseUrl: "https://panel.example.com", clientId: "1", clientSecret: "s", sessionSecret: "z".repeat(40), guildId: "g" };
const cookie = `${session.SESSION_COOKIE}=${session.sign(config.sessionSecret, { uid: ADMIN, csrf: "tok", exp: Date.now() + 3600e3 })}`;
let server;
let base;
// The panel reads the feed with the global fetch: the feed comes from the fake, the rest goes through.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) => (String(url) === news.FEED_URL ? fakeFetch(url, options) : realFetch(url, options));
const panelReady = new Promise((resolve) => {
    server = http.createServer(createHandler({ client: panelClient, pool, config }));
    server.listen(0, "127.0.0.1", () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); });
});
after(() => { server.close(); globalThis.fetch = realFetch; });
const postForm = (pathname, fields) => fetch(base + pathname, {
    method: "POST", redirect: "manual",
    headers: { cookie, origin: config.baseUrl, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: "tok", ...fields }),
});
const form = (extra = {}) => ({ enabled: "1", edits: "1", channelId: CHANNEL, ping: "", intervalMinutes: "10", color: "#F4A11C", feedUrl: news.FEED_URL, iconUrl: "https://cs.uowm.gr/icon.png", ...extra });

test("panel: turning it on marks the feed, then one is sent by hand and taken down", async () => {
    await panelReady;
    await postForm("/department-news/settings", form({ enabled: "" }));
    feedXml = feed(item({ id: "p1", title: "Από το panel", date: "Mon, 07 Dec 2026 10:00:00 +0200", html: "<p>Δοκιμή <b>panel</b>.</p>" }));
    const before = messages.size;
    const on = await postForm("/department-news/settings", form());
    assert.equal(on.status, 303);
    assert.match(on.headers.get("location"), /done=enabled/);
    assert.equal(messages.size, before); // what was already in the feed is not sent
    const p1 = await news.getItem(pool, "https://cs.uowm.gr/el/news/a/p1/");
    assert.equal(p1.skipped, true);

    const html = await (await fetch(`${base}/department-news`, { headers: { cookie } })).text();
    assert.match(html, /Από το panel/);
    assert.match(html, /δεν στάλθηκε/);
    assert.match(html, /Δοκιμή <strong>panel<\/strong>\./); // the preview

    const sent = await postForm("/department-news/item", { guid: p1.guid, action: "send" });
    assert.match(sent.headers.get("location"), /done=sent/);
    const posted = await news.getItem(pool, p1.guid);
    assert.ok(posted.messageId && messages.has(posted.messageId));

    const removed = await postForm("/department-news/item", { guid: p1.guid, action: "remove" });
    assert.match(removed.headers.get("location"), /done=removed/);
    assert.equal(messages.has(posted.messageId), false);
    assert.equal((await news.getItem(pool, p1.guid)).messageId, null);
});

test("panel: no channel, a missing ping permission and bad values are refused", async () => {
    await panelReady;
    const noChannel = await postForm("/department-news/settings", form({ channelId: "" }));
    assert.equal(noChannel.status, 400);
    assert.match(await noChannel.text(), /Διαλέξτε κανάλι/);
    discordPings = false;
    const noPing = await postForm("/department-news/settings", form({ ping: "everyone" }));
    assert.equal(noPing.status, 400);
    assert.match(await noPing.text(), /Mention @everyone/);
    discordPings = true;
    const bad = await postForm("/department-news/settings", form({ intervalMinutes: "0" }));
    assert.equal(bad.status, 400);
    assert.equal((await news.getSettings(pool)).intervalMinutes, 10);
});
