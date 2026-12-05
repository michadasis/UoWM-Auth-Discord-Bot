// The department's announcements, from the RSS feed of cs.uowm.gr, posted by the bot in the channel
// chosen in the admin panel (in place of MonitoRSS). Every few minutes the bot reads the feed and
// posts each new announcement as an embed: the title links to it, the text is the announcement
// with its attachments as links, and a button opens it on the site. An announcement the site edits
// later is edited in Discord too. When the feed is first read, everything already in it is only
// marked as seen, so nothing old is posted again; the panel can still send any of them by hand.

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const crypto = require("crypto");
const { pingMention, pinged } = require("./pings");
const colors = require("./colors");

const TICK_MS = 60 * 1000; // how often to see whether a check is due
const SLACK_MS = 15 * 1000; // a check a few seconds early still counts, or "every minute" would be every two
const MAX_PER_CHECK = 10; // more new ones than this wait for the next check
const MAX_ATTEMPTS = 3; // a post that keeps failing is given up and shown in the panel
const DESCRIPTION_MAX = 3500; // Discord allows 4096 in an embed; longer text links to the site
const FEED_URL = "https://cs.uowm.gr/el/news/rss.xml";
const ICON_URL = "https://cs.uowm.gr/icon.png";
const FOOTER = "Τμήμα Πληροφορικής ΠΔΜ";
const USER_AGENT = "UoWM-Discord-Bot (department announcements)";

let ready = null;
function ensureSchema(pool) {
    ready ??= (async () => {
        await pool.query(`CREATE TABLE IF NOT EXISTS news_items (
            guid VARCHAR(191) NOT NULL,
            title VARCHAR(300) NOT NULL,
            link VARCHAR(500) NOT NULL,
            description MEDIUMTEXT NULL,
            categories TEXT NULL,
            published_at DATETIME NULL,
            content_hash CHAR(40) NOT NULL,
            channel_id VARCHAR(20) NULL,
            message_id VARCHAR(20) NULL,
            posted_at DATETIME NULL,
            skipped TINYINT NOT NULL DEFAULT 0,
            attempts INT NOT NULL DEFAULT 0,
            last_error VARCHAR(500) NULL,
            seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (guid),
            KEY news_items_published (published_at)
        )`);
        await pool.query(`CREATE TABLE IF NOT EXISTS news_state (
            state_key VARCHAR(50) NOT NULL,
            state_value TEXT NOT NULL,
            PRIMARY KEY (state_key)
        )`);
    })().catch((err) => { ready = null; throw err; });
    return ready;
}

async function getState(pool, key) {
    const rows = await pool.query("SELECT state_value FROM news_state WHERE state_key = ?", [key]);
    return rows[0]?.state_value ?? null;
}

async function setState(pool, key, value) {
    if (value === null) return pool.query("DELETE FROM news_state WHERE state_key = ?", [key]);
    return pool.query("INSERT INTO news_state (state_key, state_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)", [key, String(value)]);
}

// Times are stored as UTC "YYYY-MM-DD HH:MM:SS".
const toSql = (date) => (date ? date.toISOString().slice(0, 19).replace("T", " ") : null);
const fromSql = (value) => (value ? new Date(value instanceof Date ? value.getTime() : `${String(value).replace(" ", "T")}Z`) : null);
const parseJson = (value, fallback) => { try { return value ? JSON.parse(value) : fallback; } catch { return fallback; } };

// ---- The feed ----

const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(text) {
    return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
        if (name[0] === "#") {
            const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
            return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
        }
        return XML_ENTITIES[name.toLowerCase()] ?? whole;
    });
}

// The text of an element: CDATA as is, anything else with its XML entities decoded.
function xmlText(raw) {
    if (raw == null) return "";
    const cdata = raw.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
    return cdata ? cdata[1] : decodeEntities(raw);
}

const tagRe = (name) => new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i");
const firstTag = (block, name) => xmlText(block.match(tagRe(name))?.[1] ?? null).trim();
const allTags = (block, name) => [...block.matchAll(new RegExp(tagRe(name).source, "gi"))].map((m) => xmlText(m[1]).trim()).filter(Boolean);

function hashOf(item) {
    return crypto.createHash("sha1").update(JSON.stringify([item.title, item.link, item.description, item.categories])).digest("hex");
}

// RSS 2.0 (or Atom) -> [{ guid, title, link, description (HTML), categories, publishedAt }], newest first.
function parseFeed(xml) {
    const text = String(xml || "");
    const rss = [...text.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)].map((m) => {
        const b = m[1];
        const link = firstTag(b, "link");
        return { guid: firstTag(b, "guid") || link, title: firstTag(b, "title"), link, description: firstTag(b, "description") || firstTag(b, "content:encoded"), categories: allTags(b, "category"), publishedAt: firstTag(b, "pubDate") };
    });
    const atom = rss.length ? [] : [...text.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)].map((m) => {
        const b = m[1];
        const link = decodeEntities(b.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)?.[1] ?? b.match(/<link[^>]*href=["']([^"']+)["']/i)?.[1] ?? "");
        const categories = [...b.matchAll(/<category[^>]*term=["']([^"']+)["']/gi)].map((c) => decodeEntities(c[1]));
        return { guid: firstTag(b, "id") || link, title: firstTag(b, "title"), link, description: firstTag(b, "content") || firstTag(b, "summary"), categories, publishedAt: firstTag(b, "published") || firstTag(b, "updated") };
    });
    if (!rss.length && !atom.length && !/<(rss|feed|rdf:RDF)[\s>]/i.test(text)) throw new Error("Η διεύθυνση δεν δίνει RSS feed.");
    return [...rss, ...atom]
        .filter((i) => i.guid && i.title)
        .map((i) => {
            const date = new Date(i.publishedAt);
            const item = { guid: i.guid.slice(0, 191), title: i.title.slice(0, 300), link: /^https?:\/\//i.test(i.link) ? i.link.slice(0, 500) : "", description: i.description, categories: i.categories, publishedAt: Number.isNaN(date.getTime()) ? null : date };
            return { ...item, hash: hashOf(item) };
        });
}

async function fetchFeed(url, fetchImpl = fetch) {
    const res = await fetchImpl(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/rss+xml, application/xml, text/xml" }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`Το feed απάντησε ${res.status}.`);
    return parseFeed(await res.text());
}

// ---- The message ----

// Discord markdown that the text could trigger by accident; addresses are left as they are.
const escapeMarkdown = (text) => text.split(/(https?:\/\/[^\s<>"]+)/).map((part, i) => (i % 2 ? part : part.replace(/([\\*_~`|>#[\]])/g, "\\$1"))).join("");

// The announcement's HTML as Discord markdown: paragraphs, line breaks, lists, bold, italics and
// links (attachments are links too). Anything else is dropped and only its text kept.
function htmlToMarkdown(html) {
    const out = [];
    const links = [];
    const source = String(html || "").replace(/<(script|style)[\s\S]*?<\/\1\s*>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
    for (const part of source.split(/(<[^>]*>)/)) {
        if (!part) continue;
        const tag = part.match(/^<\s*(\/?)\s*([a-z0-9]+)([^>]*)>$/i);
        if (!tag) {
            if (!part.startsWith("<")) out.push(escapeMarkdown(decodeEntities(part).replace(/[ \t\r\n ]+/g, " ")));
            continue;
        }
        const closing = tag[1], name = tag[2].toLowerCase(), attrs = tag[3];
        if (name === "br") out.push("\n");
        else if (["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "table", "blockquote"].includes(name)) out.push("\n\n");
        else if (name === "tr") out.push("\n");
        else if (name === "li") out.push(closing ? "\n" : "\n• ");
        else if (["strong", "b"].includes(name)) out.push("**");
        else if (["em", "i"].includes(name)) out.push("*");
        else if (name === "a") {
            if (!closing) {
                const href = decodeEntities(attrs.match(/href\s*=\s*["']([^"']+)["']/i)?.[1] ?? "");
                links.push(/^https?:\/\//i.test(href) ? href : null);
                out.push(links.at(-1) ? "\u0001" : "");
            } else {
                const href = links.pop();
                if (href) out.push(`\u0002${href}\u0003`);
            }
        }
    }
    let text = out.join("");
    // A link: its text in brackets, or the address alone when the text is the address.
    text = text.replace(/\u0001([^\u0001\u0002]*)\u0002([^\u0003]*)\u0003/g, (_, label, href) => {
        const plain = label.replace(/\\(.)/g, "$1").trim();
        if (!plain || plain === href) return `<${href}>`;
        return `[${label.trim().replace(/\n+/g, " ")}](${href.replace(/\)/g, "%29")})`;
    }).replace(/[\u0001-\u0003]/g, "");
    return text
        .replace(/\*\*\s*\*\*/g, "")
        .split("\n").map((line) => line.trim()).join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .replace(/\n\n(?=• )/g, "\n") // a list sits under its heading, one item per line
        .trim();
}

// At most max characters, cut at a line (or a word) with a pointer to the rest on the site.
function shorten(text, max, link) {
    if (text.length <= max) return text;
    const more = link ? `\n\n[… συνέχεια στο cs.uowm.gr](${link})` : "\n\n…";
    let cut = text.slice(0, max - more.length);
    const line = cut.lastIndexOf("\n");
    cut = line > max / 2 ? cut.slice(0, line) : cut.slice(0, cut.lastIndexOf(" ") > 0 ? cut.lastIndexOf(" ") : cut.length);
    return `${cut.trimEnd()}${more}`;
}

// The embed for an announcement, and the button that opens it.
function buildEmbed(item, settings) {
    const embed = new EmbedBuilder().setColor(settings.color || "#F4A11C").setTitle(item.title.slice(0, 256));
    if (item.link) embed.setURL(item.link);
    const description = shorten(htmlToMarkdown(item.description), DESCRIPTION_MAX, item.link);
    if (description) embed.setDescription(description);
    const footer = [FOOTER, ...(item.categories || [])].join(" · ").slice(0, 2048);
    embed.setFooter(settings.iconUrl ? { text: footer, iconURL: settings.iconUrl } : { text: footer });
    if (item.publishedAt) embed.setTimestamp(item.publishedAt);
    return embed;
}

function buildMessage(item, settings, { ping = "" } = {}) {
    const message = { embeds: [buildEmbed(item, settings)], allowedMentions: { parse: [] } };
    if (item.link) message.components = [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Άνοιγμα στο cs.uowm.gr").setURL(item.link))];
    const mention = pingMention(ping);
    if (mention) {
        message.content = mention.text;
        message.allowedMentions = mention.allowedMentions;
    }
    return message;
}

// ---- Settings ----

const SETTINGS = {
    enabled: { default: "0" },
    channel_id: { default: "" },
    feed_url: { default: FEED_URL },
    interval_minutes: { default: "1", min: 1, max: 1440 },
    ping: { default: "" },
    color: { default: "#F4A11C" },
    icon_url: { default: ICON_URL },
    edits: { default: "1" },
};

async function getSettings(pool) {
    await ensureSchema(pool);
    const s = {};
    for (const [key, def] of Object.entries(SETTINGS)) s[key] = (await getState(pool, `setting_${key}`)) ?? def.default;
    return {
        enabled: s.enabled === "1", channelId: s.channel_id || null, feedUrl: s.feed_url, intervalMinutes: Number(s.interval_minutes) || 1,
        ping: pingMention(s.ping) ? s.ping : "", color: s.color, iconUrl: s.icon_url, edits: s.edits === "1",
    };
}

// Saves what the panel sent; returns the errors (nothing is saved when there are any).
async function saveSettings(pool, input) {
    const errors = [];
    const minutes = Number(input.intervalMinutes);
    const { min, max } = SETTINGS.interval_minutes;
    if (!Number.isInteger(minutes) || minutes < min || minutes > max) errors.push(`Ο έλεγχος γίνεται κάθε ${min} έως ${max} λεπτά.`);
    const feedUrl = String(input.feedUrl || "").trim();
    if (!/^https?:\/\/[^\s"<>]+$/i.test(feedUrl) || feedUrl.length > 500) errors.push("Η διεύθυνση του feed πρέπει να είναι https://...");
    const channelId = String(input.channelId || "");
    if (channelId && !/^\d{17,20}$/.test(channelId)) errors.push("Άγνωστο κανάλι.");
    if (input.enabled && !channelId) errors.push("Διαλέξτε κανάλι για να ενεργοποιηθεί.");
    const ping = String(input.ping || "");
    if (ping && !pingMention(ping)) errors.push("Άγνωστος ρόλος για το ping.");
    const color = String(input.color || "");
    if (!/^#[0-9a-f]{6}$/i.test(color)) errors.push("Το χρώμα είναι της μορφής #F4A11C.");
    const iconUrl = String(input.iconUrl || "").trim();
    if (iconUrl && (!/^https:\/\/[^\s"<>]+$/i.test(iconUrl) || iconUrl.length > 500)) errors.push("Το εικονίδιο πρέπει να είναι διεύθυνση https://.");
    if (errors.length) return errors;
    await ensureSchema(pool);
    await setState(pool, "setting_enabled", input.enabled ? "1" : "0");
    await setState(pool, "setting_channel_id", channelId);
    await setState(pool, "setting_feed_url", feedUrl);
    await setState(pool, "setting_interval_minutes", String(minutes));
    await setState(pool, "setting_ping", ping);
    await setState(pool, "setting_color", color.toUpperCase());
    await setState(pool, "setting_icon_url", iconUrl);
    await setState(pool, "setting_edits", input.edits ? "1" : "0");
    return [];
}

// ---- Stored announcements ----

function toItem(r) {
    return {
        guid: r.guid, title: r.title, link: r.link, description: r.description || "", categories: parseJson(r.categories, []), publishedAt: fromSql(r.published_at),
        hash: r.content_hash, channelId: r.channel_id || null, messageId: r.message_id || null, postedAt: fromSql(r.posted_at),
        skipped: Boolean(Number(r.skipped)), attempts: Number(r.attempts) || 0, lastError: r.last_error || null,
    };
}

async function listItems(pool, limit = 30) {
    await ensureSchema(pool);
    return (await pool.query("SELECT * FROM news_items ORDER BY published_at DESC, seen_at DESC LIMIT ?", [limit])).map(toItem);
}

async function getItem(pool, guid) {
    await ensureSchema(pool);
    const [row] = await pool.query("SELECT * FROM news_items WHERE guid = ?", [guid]);
    return row ? toItem(row) : null;
}

async function saveItem(pool, i) {
    await pool.query(
        `INSERT INTO news_items (guid, title, link, description, categories, published_at, content_hash, channel_id, message_id, posted_at, skipped, attempts, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE title = VALUES(title), link = VALUES(link), description = VALUES(description), categories = VALUES(categories),
           published_at = VALUES(published_at), content_hash = VALUES(content_hash), channel_id = VALUES(channel_id), message_id = VALUES(message_id),
           posted_at = VALUES(posted_at), skipped = VALUES(skipped), attempts = VALUES(attempts), last_error = VALUES(last_error)`,
        [i.guid, i.title, i.link, i.description, JSON.stringify(i.categories || []), toSql(i.publishedAt), i.hash, i.channelId ?? null, i.messageId ?? null,
            toSql(i.postedAt ?? null), i.skipped ? 1 : 0, i.attempts || 0, i.lastError ? String(i.lastError).slice(0, 500) : null],
    );
}

async function countItems(pool) {
    const [row] = await pool.query("SELECT COUNT(*) AS n FROM news_items");
    return Number(row?.n) || 0;
}

// ---- Posting ----

// Posts an announcement in the channel and remembers the message. Returns { item, pingFailed }.
async function post(client, pool, item, settings, { channelId = settings.channelId, ping = settings.ping } = {}) {
    const channel = await client.channels.fetch(channelId);
    const message = await channel.send(buildMessage(item, settings, { ping }));
    const posted = { ...item, channelId: channel.id ?? channelId, messageId: message.id, postedAt: new Date(), skipped: false, lastError: null };
    await saveItem(pool, posted);
    return { item: posted, pingFailed: Boolean(pingMention(ping)) && !pinged(message, ping) };
}

// Edits the posted message after the site changed the announcement; an edit notifies no one.
async function edit(client, item, settings) {
    const channel = await client.channels.fetch(item.channelId);
    const message = await channel.messages.fetch(item.messageId);
    const payload = buildMessage(item, settings);
    await message.edit({ embeds: payload.embeds, components: payload.components ?? [], allowedMentions: { parse: [] } });
}

// Deletes the posted message (if it is still there) and forgets it, so it can be sent again.
async function unpost(client, pool, guid) {
    const item = await getItem(pool, guid);
    if (!item?.messageId) return false;
    try {
        const channel = await client.channels.fetch(item.channelId);
        await (await channel.messages.fetch(item.messageId)).delete();
    } catch {
        // Already gone.
    }
    await saveItem(pool, { ...item, channelId: null, messageId: null, postedAt: null, skipped: true });
    return true;
}

// Reads the feed and posts what is new. The first time (or when none of the feed is known, as when
// the site changes how it names announcements) everything in the feed is only marked as seen; so
// is anything new while posting is off, or with seed (when posting is turned on: what is already
// in the feed was posted by MonitoRSS). Returns { posted, edited, seeded, failed, pingFailed, total }.
async function check(client, pool, { fetchImpl = fetch, log = null, force = false, seed = false } = {}) {
    const settings = await getSettings(pool);
    const result = { posted: [], edited: [], seeded: 0, failed: [], pingFailed: false, total: 0 };
    if (!settings.enabled && !force) return result;
    let items;
    try {
        items = await fetchFeed(settings.feedUrl, fetchImpl);
    } catch (err) {
        await setState(pool, "checked_at", new Date().toISOString());
        await setState(pool, "last_error", err.message.slice(0, 500));
        throw err;
    }
    result.total = items.length;
    const stored = new Map();
    for (const item of items) {
        const known = await getItem(pool, item.guid);
        if (known) stored.set(item.guid, known);
    }
    const fresh = items.filter((i) => !stored.has(i.guid));

    const firstTime = (await countItems(pool)) === 0;
    const unknownFeed = !firstTime && stored.size === 0 && fresh.length > 2;
    if (fresh.length && (seed || !settings.enabled || firstTime || unknownFeed)) {
        for (const item of fresh) await saveItem(pool, { ...item, skipped: true });
        result.seeded = fresh.length;
        if (unknownFeed && !seed && settings.enabled && log) {
            await log(new EmbedBuilder().setColor(colors.orange).setTitle("Ανακοινώσεις τμήματος: άγνωστο feed")
                .setDescription(`Καμία από τις ${fresh.length} ανακοινώσεις του feed δεν είχε ξαναδιαβαστεί, οπότε σημειώθηκαν ως διαβασμένες χωρίς να σταλούν (για να μη σταλούν όλες μαζί). Αν κάποια είναι νέα, στείλτε τη από το panel.`));
        }
    } else {
        // New ones: stored first, then posted oldest first.
        for (const item of fresh) await saveItem(pool, item);
    }
    // Ones that changed on the site.
    for (const item of items) {
        const known = stored.get(item.guid);
        if (!known || known.hash === item.hash) continue;
        const updated = { ...known, ...item, hash: item.hash };
        await saveItem(pool, updated);
        if (settings.edits && known.messageId && settings.enabled) {
            try {
                await edit(client, updated, settings);
                result.edited.push(updated);
            } catch (err) {
                console.error(`Department news: could not edit "${item.title}": ${err.message}`);
            }
        }
    }

    if (settings.enabled && settings.channelId) {
        const pending = (await pendingItems(pool, items)).slice(0, MAX_PER_CHECK);
        for (const item of pending) {
            try {
                const { item: posted, pingFailed } = await post(client, pool, item, settings);
                result.posted.push(posted);
                if (pingFailed) result.pingFailed = true;
            } catch (err) {
                const attempts = item.attempts + 1;
                await saveItem(pool, { ...item, attempts, lastError: err.message });
                if (attempts >= MAX_ATTEMPTS) result.failed.push({ ...item, lastError: err.message });
                console.error(`Department news: could not post "${item.title}": ${err.message}`);
            }
        }
        if (log && result.failed.length) {
            await log(new EmbedBuilder().setColor(colors.red).setTitle("Ανακοινώσεις τμήματος: η αποστολή απέτυχε")
                .setDescription(result.failed.map((i) => `• ${i.title}: ${i.lastError}`).join("\n").slice(0, 4000)));
        }
        if (log && result.pingFailed) {
            await log(new EmbedBuilder().setColor(colors.orange).setTitle("Ανακοινώσεις τμήματος: το ping δεν έγινε")
                .setDescription("Η ανακοίνωση στάλθηκε, αλλά το Discord δεν ειδοποίησε κανέναν. Δώστε στον ρόλο του bot το permission «Mention @everyone, @here, and All Roles» στο κανάλι των ανακοινώσεων."));
        }
    }
    await setState(pool, "checked_at", new Date().toISOString());
    await setState(pool, "last_error", null);
    return result;
}

// Announcements waiting to be posted (not sent, not skipped, not given up), oldest first. Only
// those still in the feed: one that left the feed before it could be sent stays unsent.
async function pendingItems(pool, items) {
    const pending = [];
    for (const { guid } of items) {
        const item = await getItem(pool, guid);
        if (item && !item.messageId && !item.skipped && item.attempts < MAX_ATTEMPTS) pending.push(item);
    }
    return pending.sort((a, b) => (a.publishedAt?.getTime() ?? 0) - (b.publishedAt?.getTime() ?? 0));
}

async function checkDue(pool, now = Date.now()) {
    const settings = await getSettings(pool);
    if (!settings.enabled) return false;
    const last = Date.parse((await getState(pool, "checked_at")) || "") || 0;
    return now - last >= settings.intervalMinutes * 60 * 1000 - SLACK_MS;
}

function startChecking(client, pool, options = async () => ({})) {
    let running = false;
    const run = async () => {
        if (running) return;
        running = true;
        try {
            if (!(await checkDue(pool))) return;
            const result = await check(client, pool, await options());
            if (result.posted.length) console.log(`Department news: posted ${result.posted.map((i) => `"${i.title}"`).join(", ")}.`);
            if (result.seeded) console.log(`Department news: ${result.seeded} announcements already in the feed marked as seen.`);
        } catch (err) {
            console.error(`Department news check failed: ${err.message}`);
        } finally {
            running = false;
        }
    };
    run();
    const timer = setInterval(run, TICK_MS);
    timer.unref?.();
    return timer;
}

module.exports = {
    ensureSchema, getState, setState, parseFeed, fetchFeed, htmlToMarkdown, shorten, buildEmbed, buildMessage, getSettings, saveSettings,
    listItems, getItem, saveItem, post, edit, unpost, check, checkDue, startChecking, FEED_URL, MAX_PER_CHECK, MAX_ATTEMPTS,
};
