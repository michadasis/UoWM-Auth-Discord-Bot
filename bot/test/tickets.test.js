const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const { ChannelType, PermissionFlagsBits: Perm } = require("discord.js");
const tickets = require("../src/lib/tickets");

// In-memory tables.
const state = new Map();
const rows = new Map();
let nextTicket = 1;
const listRow = (r) => ({ ...r, has_transcript: r.transcript ? 1 : 0 });
const pool = {
    query: async (sql, p = []) => {
        const q = sql.replace(/\s+/g, " ").trim();
        if (q.startsWith("CREATE TABLE")) return [];
        if (q.startsWith("SELECT state_value FROM ticket_state")) return state.has(p[0]) ? [{ state_value: state.get(p[0]) }] : [];
        if (q.startsWith("INSERT INTO ticket_state")) { state.set(p[0], p[1]); return []; }
        if (q.startsWith("DELETE FROM ticket_state")) { state.delete(p[0]); return []; }
        if (q.startsWith("INSERT INTO tickets")) {
            const id = nextTicket++;
            rows.set(id, { id, channel_id: null, user_id: p[0], user_name: p[1], type_key: p[2], type_label: p[3], reason: p[4], status: "open", members: null, claimed_by: null, claimed_name: null, opened_at: p[5], closed_at: null, closed_by: null, closed_name: null, deleted_at: null, message_count: null, transcript: null });
            return { insertId: id };
        }
        if (q.startsWith("DELETE FROM tickets")) { rows.delete(p[0]); return []; }
        if (q.startsWith("UPDATE tickets SET channel_id")) {
            const r = rows.get(p[9]);
            Object.assign(r, { channel_id: p[0], status: p[1], members: p[2], claimed_by: p[3], claimed_name: p[4], closed_at: p[5], closed_by: p[6], closed_name: p[7], deleted_at: p[8] });
            return [];
        }
        if (q.startsWith("UPDATE tickets SET transcript")) { Object.assign(rows.get(p[2]), { transcript: p[0], message_count: p[1] }); return []; }
        if (q.startsWith("SELECT transcript FROM tickets")) return rows.has(p[0]) ? [{ transcript: rows.get(p[0]).transcript }] : [];
        if (q.startsWith("SELECT status, COUNT(*)")) {
            const counts = {};
            for (const r of rows.values()) counts[r.status] = (counts[r.status] || 0) + 1;
            return Object.entries(counts).map(([status, n]) => ({ status, n }));
        }
        if (q.includes("FROM tickets WHERE id = ?")) return rows.has(p[0]) ? [listRow(rows.get(p[0]))] : [];
        if (q.includes("FROM tickets WHERE channel_id = ?")) return [...rows.values()].filter((r) => r.channel_id === p[0] && r.status !== "deleted").sort((a, b) => b.id - a.id).slice(0, 1).map(listRow);
        if (q.includes("FROM tickets WHERE user_id = ?")) return [...rows.values()].filter((r) => r.user_id === p[0] && r.status === "open").map(listRow);
        if (q.includes("FROM tickets ORDER BY id DESC")) return [...rows.values()].sort((a, b) => b.id - a.id).slice(0, p[0]).map(listRow);
        if (!/\btickets?\b|ticket_state/.test(q)) return []; // the panel's own tables
        throw new Error(`unexpected SQL: ${q}`);
    },
};

// A small Discord: channels keep their messages and permission overwrites.
const GUILD = "900000000000000000";
const STAFF = "300000000000000001";
const CATEGORY = "400000000000000001";
const CLOSED = "400000000000000002";
const PANEL_CHANNEL = "500000000000000001";
const LOG_CHANNEL = "500000000000000002";
const MEMBER = "600000000000000001";
const HELPER = "600000000000000002";
const OUTSIDER = "600000000000000003";

let nextId = 1000;
let clock = Date.UTC(2026, 11, 5, 10, 0, 0);
const channels = new Map();
const userOf = (id, username) => ({ id, username, globalName: username, bot: false, displayAvatarURL: () => `https://cdn.discordapp.com/avatars/${id}.png`, dms: [], send: async function (p) { this.dms.push(p); } });
const users = new Map([[MEMBER, userOf(MEMBER, "maria")], [HELPER, userOf(HELPER, "helper")], [OUTSIDER, userOf(OUTSIDER, "other")]]);
const botUser = { id: "700000000000000001", username: "UoWM", bot: true, displayAvatarURL: () => "https://cdn.discordapp.com/avatars/bot.png" };

function makeChannel(id, name, { type = ChannelType.GuildText, parent = null, overwrites = [] } = {}) {
    const ch = {
        id, name, type, parentId: parent, rawPosition: channels.size, parent: null, guild: null, deleted: false, edits: [],
        overwrites: new Map(overwrites.map((o) => [o.id, o])),
        messages: new Map(),
        permissionsFor: () => ({ has: () => true }),
        permissionOverwrites: {
            edit: async (target, opts) => { ch.overwrites.set(target, { ...(ch.overwrites.get(target) || {}), id: target, ...opts }); },
            delete: async (target) => { ch.overwrites.delete(target); },
        },
        send: async (payload) => {
            const msg = {
                id: String(nextId++), createdTimestamp: (clock += 1000), author: botUser, member: null, editedTimestamp: null,
                content: payload.content ?? "", embeds: payload.embeds ?? [], components: payload.components ?? [], files: payload.files ?? [],
                allowedMentions: payload.allowedMentions, attachments: new Map(), mentions: { users: new Map() },
                edit: async (p) => Object.assign(msg, p), delete: async () => ch.messages.delete(msg.id),
            };
            ch.messages.set(msg.id, msg);
            return msg;
        },
        // A member writing in the channel.
        say: (user, content) => {
            const msg = { id: String(nextId++), createdTimestamp: (clock += 1000), author: user, content, embeds: [], attachments: new Map(), mentions: { users: new Map() } };
            ch.messages.set(msg.id, msg);
        },
        edit: async (opts) => { ch.edits.push(opts); if (opts.name) ch.name = opts.name; if (opts.parent) ch.parentId = opts.parent; return ch; },
        delete: async () => { ch.deleted = true; channels.delete(id); },
    };
    ch.messages.fetch = async (arg) => {
        if (typeof arg === "string") {
            const m = ch.messages.get(arg);
            if (!m) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
            return m;
        }
        const list = [...ch.messages.values()].filter((m) => typeof m.createdTimestamp === "number")
            .filter((m) => !arg?.before || m.createdTimestamp < ch.messages.get(arg.before).createdTimestamp)
            .sort((a, b) => b.createdTimestamp - a.createdTimestamp).slice(0, arg?.limit ?? 50);
        return new Map(list.map((m) => [m.id, m]));
    };
    channels.set(id, ch);
    return ch;
}

const roles = new Map([
    [GUILD, { id: GUILD, name: "@everyone", position: 0 }],
    [STAFF, { id: STAFF, name: "Moderator", position: 5 }],
    ["r-admin", { id: "r-admin", name: "Admin", position: 9 }],
]);
const guild = {
    id: GUILD, name: "Πληροφορική UoWM", ownerId: "0",
    roles: { cache: roles, fetch: async () => roles },
    channels: {
        cache: channels, fetch: async () => channels,
        create: async (opts) => {
            const ch = makeChannel(String(nextId++), opts.name, { parent: opts.parent, overwrites: opts.permissionOverwrites });
            ch.guild = guild;
            ch.topic = opts.topic;
            created.push(opts);
            return ch;
        },
    },
    members: { me: { id: botUser.id, permissions: { has: () => true } }, cache: new Map() },
};
const created = [];
makeChannel(CATEGORY, "Tickets", { type: ChannelType.GuildCategory });
makeChannel(CLOSED, "Κλειστά tickets", { type: ChannelType.GuildCategory });
makeChannel(PANEL_CHANNEL, "βοήθεια");
makeChannel(LOG_CHANNEL, "ticket-logs");
for (const ch of channels.values()) ch.guild = guild;

const client = {
    channels: { fetch: async (id) => { if (!channels.has(id)) throw new Error("Unknown Channel"); return channels.get(id); } },
    users: { fetch: async (id) => users.get(id) },
};

const member = (id, roleIds = []) => ({ id, roles: { cache: new Set(roleIds) }, permissions: { has: () => false } });

// An interaction as discord.js gives it, recording what the bot answered.
function interaction(customId, { user = users.get(MEMBER), roleIds = [], channel = null, modal = null } = {}) {
    const i = {
        customId, client, guild, user, member: member(user.id, roleIds), channel, channelId: channel?.id ?? PANEL_CHANNEL,
        replies: [], deferred: false, replied: false, modal: null,
        isButton: () => !modal, isModalSubmit: () => Boolean(modal),
        fields: { getTextInputValue: () => modal },
        reply: async (p) => { i.replied = true; i.replies.push(p); },
        update: async (p) => { i.replied = true; i.replies.push({ update: true, ...p }); },
        deferReply: async () => { i.deferred = true; },
        editReply: async (p) => { i.replies.push(p); },
        showModal: async (m) => { i.modal = m.toJSON(); },
    };
    return i;
}
const lastReply = (i) => i.replies[i.replies.length - 1];
const logMessages = () => [...channels.get(LOG_CHANNEL).messages.values()];

async function configure(extra = {}) {
    const errors = await tickets.saveSettings(pool, {
        enabled: true, categoryId: CATEGORY, closedCategoryId: CLOSED, staffRoles: [STAFF], logChannelId: LOG_CHANNEL, maxOpen: 1,
        nameFormat: "ticket-{number}", askReason: true, reasonLabel: "Τι χρειάζεσαι;", pingStaff: true, userCanClose: true, dmTranscript: true,
        welcome: "Γεια σου {user}! Ticket {number} για {type}.", color: "#F4A11C", ...extra,
    });
    assert.deepEqual(errors, []);
}

test("settings are checked before they are saved", async () => {
    const bad = await tickets.saveSettings(pool, { enabled: true, staffRoles: [], maxOpen: 0, nameFormat: "help", askReason: true, reasonLabel: "x".repeat(50), welcome: "", color: "red" });
    assert.equal(bad.length, 6);
    assert.equal((await tickets.getSettings(pool)).enabled, false);
    await configure();
    const s = await tickets.getSettings(pool);
    assert.deepEqual([s.enabled, s.categoryId, s.staffRoles, s.maxOpen, s.askReason, s.dmTranscript], [true, CATEGORY, [STAFF], 1, true, true]);
});

test("the message with the buttons is posted, edited in place and taken down", async () => {
    const panel = await tickets.getPanel(pool);
    await tickets.savePanel(pool, { ...panel, types: [...panel.types, { key: "report", label: "Αναφορά μέλους", emoji: "🚨", style: "danger" }] });
    const posted = await tickets.publishPanel(client, pool, PANEL_CHANNEL);
    const msg = channels.get(PANEL_CHANNEL).messages.get(posted.messageId);
    const ids = msg.components[0].toJSON().components.map((c) => c.custom_id);
    assert.deepEqual(ids, ["ticket:open:general", "ticket:open:report"]);
    const again = await tickets.publishPanel(client, pool, PANEL_CHANNEL);
    assert.equal(again.edited, true);
    assert.equal(channels.get(PANEL_CHANNEL).messages.size, 1);
    await tickets.unpublishPanel(client, pool);
    assert.equal(channels.get(PANEL_CHANNEL).messages.size, 0);
    assert.equal((await tickets.getPanel(pool)).messageId, null);
});

let ticketChannel;

test("a click asks for the topic, then opens a private channel with a ping for the staff", async () => {
    const click = interaction("ticket:open:report");
    await tickets.handle(click, pool);
    assert.equal(click.modal.custom_id, "ticket:reason:report");
    assert.equal(click.modal.components[0].components[0].label, "Τι χρειάζεσαι;");

    const submit = interaction("ticket:reason:report", { modal: "Δεν μπορώ να κάνω /auth <b>βοήθεια</b>" });
    await tickets.handle(submit, pool);
    ticketChannel = [...channels.values()].find((c) => c.name === "ticket-0001");
    assert.ok(ticketChannel, "channel created");
    assert.equal(lastReply(submit).content, `Το ticket σου άνοιξε: <#${ticketChannel.id}>`);
    assert.equal(ticketChannel.parentId, CATEGORY);
    // Only the member, the staff and the bot see it.
    const ow = created[0].permissionOverwrites;
    assert.deepEqual(ow.find((o) => o.id === GUILD).deny, [Perm.ViewChannel]);
    assert.ok(ow.find((o) => o.id === MEMBER).allow.includes(Perm.SendMessages));
    assert.ok(ow.find((o) => o.id === STAFF).allow.includes(Perm.ViewChannel));
    assert.ok(ow.find((o) => o.id === botUser.id).allow.includes(Perm.ManageChannels));

    const welcome = [...ticketChannel.messages.values()][0];
    assert.equal(welcome.content, `<@${MEMBER}> <@&${STAFF}>`);
    assert.deepEqual(welcome.allowedMentions, { users: [MEMBER], roles: [STAFF] });
    const embed = welcome.embeds[0].toJSON();
    assert.equal(embed.title, "Ticket #0001 · Αναφορά μέλους");
    assert.equal(embed.description, `Γεια σου <@${MEMBER}>! Ticket 0001 για Αναφορά μέλους.`);
    assert.equal(embed.fields[0].value, "Δεν μπορώ να κάνω /auth <b>βοήθεια</b>");
    assert.deepEqual(welcome.components[0].toJSON().components.map((c) => c.custom_id), ["ticket:close:1", "ticket:claim:1"]);
    assert.match(logMessages().at(-1).embeds[0].toJSON().title, /Ticket #0001 άνοιξε/);

    // One open ticket each.
    const second = interaction("ticket:open:general");
    await tickets.handle(second, pool);
    assert.equal(second.modal, null);
    assert.match(lastReply(second).content, new RegExp(`ήδη ανοιχτό ticket: <#${ticketChannel.id}>`));
});

test("only the staff claim; the member closes after confirming and loses access", async () => {
    ticketChannel.say(users.get(MEMBER), "Γεια, δεν μου ήρθε **ο κωδικός** <script>alert(1)</script>");
    const notStaff = interaction("ticket:claim:1", { channel: ticketChannel });
    await tickets.handle(notStaff, pool);
    assert.match(lastReply(notStaff).content, /μόνο για την ομάδα/);

    const claim = interaction("ticket:claim:1", { user: users.get(HELPER), roleIds: [STAFF], channel: ticketChannel });
    await tickets.handle(claim, pool);
    const claimButton = lastReply(claim).components[0].toJSON().components[1];
    assert.equal(claimButton.disabled, true);
    assert.match(claimButton.label, /Ανέλαβε: helper/);
    ticketChannel.say(users.get(HELPER), "Θα το δω τώρα.");

    const outsider = interaction("ticket:close:1", { user: users.get(OUTSIDER), channel: ticketChannel });
    await tickets.handle(outsider, pool);
    assert.match(lastReply(outsider).content, /Μόνο η ομάδα/);

    const close = interaction("ticket:close:1", { channel: ticketChannel });
    await tickets.handle(close, pool);
    assert.deepEqual(lastReply(close).components[0].toJSON().components.map((c) => c.custom_id), ["ticket:confirm:1", "ticket:cancel:1"]);
    const cancel = interaction("ticket:cancel:1", { channel: ticketChannel });
    await tickets.handle(cancel, pool);
    assert.equal((await tickets.getTicket(pool, 1)).status, "open");

    const confirm = interaction("ticket:confirm:1", { channel: ticketChannel });
    await tickets.handle(confirm, pool);
    const t = await tickets.getTicket(pool, 1);
    assert.equal(t.status, "closed");
    assert.equal(t.closedBy, MEMBER);
    assert.equal(t.claimedBy, HELPER);
    assert.equal(ticketChannel.overwrites.get(MEMBER).ViewChannel, false);
    assert.deepEqual(ticketChannel.edits.at(-1), { name: "closed-0001", parent: CLOSED, lockPermissions: false });
    const controls = [...ticketChannel.messages.values()].at(-1);
    assert.deepEqual(controls.components[0].toJSON().components.map((c) => c.custom_id), ["ticket:transcript:1", "ticket:reopen:1", "ticket:delete:1"]);

    // The transcript: in the database, in the log and in the member's DMs, with the HTML escaped.
    assert.equal(t.hasTranscript, true);
    const html = await tickets.getTranscript(pool, 1);
    assert.match(html, /δεν μου ήρθε <strong>ο κωδικός<\/strong> &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /Θα το δω τώρα\./);
    const closedLog = logMessages().at(-1);
    assert.match(closedLog.embeds[0].toJSON().title, /έκλεισε/);
    assert.equal(closedLog.files[0].name, "transcript-ticket-0001.html");
    assert.equal(users.get(MEMBER).dms.length, 1);
});

test("the staff reopen it, then delete it", async () => {
    const reopenByMember = interaction("ticket:reopen:1", { channel: ticketChannel });
    await tickets.handle(reopenByMember, pool);
    assert.match(lastReply(reopenByMember).content, /μόνο για την ομάδα/);

    const reopen = interaction("ticket:reopen:1", { user: users.get(HELPER), roleIds: [STAFF], channel: ticketChannel });
    await tickets.handle(reopen, pool);
    assert.equal((await tickets.getTicket(pool, 1)).status, "open");
    assert.equal(ticketChannel.overwrites.get(MEMBER).ViewChannel, true);
    assert.deepEqual(ticketChannel.edits.at(-1), { name: "ticket-0001", parent: CATEGORY, lockPermissions: false });

    await tickets.closeTicket(client, pool, await tickets.getTicket(pool, 1), users.get(HELPER), ticketChannel);
    ticketChannel.say(users.get(HELPER), "Σημείωση μετά το κλείσιμο.");
    const logsBefore = logMessages().length;
    const del = interaction("ticket:delete:1", { user: users.get(HELPER), roleIds: [STAFF], channel: ticketChannel });
    const handled = tickets.handle(del, pool, { deleteDelayMs: 0 });
    await handled;
    assert.equal(ticketChannel.deleted, true);
    const t = await tickets.getTicket(pool, 1);
    assert.equal(t.status, "deleted");
    assert.match(await tickets.getTranscript(pool, 1), /Σημείωση μετά το κλείσιμο/);
    const deletedLog = logMessages().slice(logsBefore).at(-1);
    assert.equal(deletedLog.files.length, 1); // written to after it closed: the new transcript

    // A button of a deleted ticket does nothing.
    const late = interaction("ticket:close:1", { channel: ticketChannel });
    await tickets.handle(late, pool);
    assert.match(lastReply(late).content, /δεν ισχύει πια/);
});

test("/ticket add and remove, and a channel deleted by hand", async () => {
    const submit = interaction("ticket:reason:general", { modal: "Δεύτερο θέμα" });
    await tickets.handle(submit, pool);
    const t = await tickets.ticketByChannel(pool, [...channels.values()].find((c) => c.name === "ticket-0002").id);
    const ch = channels.get(t.channelId);
    assert.equal(await tickets.addMember(pool, t, users.get(OUTSIDER), ch), true);
    assert.equal(await tickets.addMember(pool, t, users.get(OUTSIDER), ch), false);
    assert.equal(ch.overwrites.get(OUTSIDER).SendMessages, true);
    await tickets.closeTicket(client, pool, t, users.get(HELPER), ch);
    assert.equal(ch.overwrites.get(OUTSIDER).ViewChannel, false); // added members lose it too
    assert.equal(await tickets.removeMember(pool, t, users.get(OUTSIDER), ch), true);
    assert.equal(ch.overwrites.has(OUTSIDER), false);
    await tickets.channelGone(pool, ch.id);
    assert.equal((await tickets.getTicket(pool, t.id)).status, "deleted");
});

test("tickets are refused when off, and a failed channel is not left behind", async () => {
    await configure({ enabled: false });
    const off = interaction("ticket:open:general", { user: users.get(OUTSIDER) });
    await tickets.handle(off, pool);
    assert.match(lastReply(off).content, /δεν είναι ενεργά/);
    await configure();
    const create = guild.channels.create;
    guild.channels.create = async () => { throw new Error("Missing Permissions"); };
    const fail = interaction("ticket:reason:general", { user: users.get(OUTSIDER), modal: "Θέμα" });
    await tickets.handle(fail, pool);
    guild.channels.create = create;
    assert.match(lastReply(fail).content, /Δεν ήταν δυνατό να ανοίξει/);
    assert.equal((await tickets.openTicketsOf(pool, OUTSIDER)).length, 0);
    assert.match(logMessages().at(-1).embeds[0].toJSON().description, /Missing Permissions/);
});

// The panel page.
const { createHandler } = require("../src/panel/server");
const session = require("../src/panel/session");

const ADMIN = "111111111111111111";
process.env.ADMIN_ROLE_ID = "r-admin";
const adminMember = { id: ADMIN, guild: { ownerId: "0" }, permissions: { has: () => false }, roles: { cache: new Set(["r-admin"]) }, user: { id: ADMIN, username: "a", globalName: "A", avatar: null, tag: "a" } };
const panelGuild = { ...guild, members: { ...guild.members, fetch: async () => adminMember } };
const panelClient = { ...client, guilds: { fetch: async () => panelGuild } };
const config = { baseUrl: "https://panel.example.com", clientId: "1", clientSecret: "s", sessionSecret: "z".repeat(40), guildId: GUILD };
const cookie = `${session.SESSION_COOKIE}=${session.sign(config.sessionSecret, { uid: ADMIN, csrf: "tok", exp: Date.now() + 3600e3 })}`;
let server;
let base;
const panelReady = new Promise((resolve) => {
    server = http.createServer(createHandler({ client: panelClient, pool, config }));
    server.listen(0, "127.0.0.1", () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); });
});
after(() => server.close());
const postForm = (pathname, fields) => fetch(base + pathname, {
    method: "POST", redirect: "manual",
    headers: { cookie, origin: config.baseUrl, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
});
const settingsForm = (extra = []) => [["csrf", "tok"], ["enabled", "1"], ["askReason", "1"], ["pingStaff", "1"], ["userCanClose", "1"], ["staffRoles", STAFF], ["categoryId", CATEGORY], ["closedCategoryId", CLOSED], ["logChannelId", LOG_CHANNEL], ["maxOpen", "2"], ["nameFormat", "ticket-{number}"], ["reasonLabel", "Θέμα"], ["welcome", "Γεια {user}"], ["color", "#F4A11C"], ...extra];

test("panel: the page lists the tickets and serves a transcript on its own", async () => {
    await panelReady;
    const html = await (await fetch(`${base}/tickets`, { headers: { cookie } })).text();
    assert.match(html, /#0001 · maria/);
    assert.match(html, /διαγράφηκε/);
    assert.match(html, /href="\/tickets\/transcript\?id=1"/);
    assert.match(html, /🔒 Κλείσιμο/);
    const page = await fetch(`${base}/tickets/transcript?id=1`, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
    assert.doesNotMatch(page.headers.get("content-security-policy"), /script-src/);
    assert.match(await page.text(), /Ticket #0001/);
    assert.equal((await fetch(`${base}/tickets/transcript?id=999`, { headers: { cookie } })).status, 404);
});

test("panel: settings are saved; turning on without staff or with a missing category is refused", async () => {
    await panelReady;
    const ok = await postForm("/tickets/settings", settingsForm());
    assert.equal(ok.status, 303);
    assert.equal((await tickets.getSettings(pool)).maxOpen, 2);
    const noStaff = await postForm("/tickets/settings", settingsForm().filter(([k]) => k !== "staffRoles"));
    assert.equal(noStaff.status, 400);
    assert.match(await noStaff.text(), /τουλάχιστον έναν ρόλο/);
    const same = await postForm("/tickets/settings", settingsForm().map(([k, v]) => [k, k === "closedCategoryId" ? CATEGORY : v]));
    assert.equal(same.status, 400);
    assert.equal((await tickets.getSettings(pool)).closedCategoryId, CLOSED);
});

test("panel: the message is saved, published, moved and taken down", async () => {
    await panelReady;
    const fields = (channelId, action, labels = ["Βοήθεια", "", "", "", ""]) => [["csrf", "tok"], ["action", action], ["channelId", channelId], ["title", "Tickets"], ["description", "Πάτα **εδώ**"], ["color", "#123456"], ["footer", "UoWM"],
        ...labels.flatMap((l, i) => [["type_key", i === 0 ? "general" : ""], ["type_label", l], ["type_emoji", i === 0 ? "📩" : ""], ["type_style", "success"]])];
    const none = await postForm("/tickets/panel", fields(PANEL_CHANNEL, "save", ["", "", "", "", ""]));
    assert.equal(none.status, 400);
    assert.match(await none.text(), /τουλάχιστον ένα κουμπί/);

    const published = await postForm("/tickets/panel", fields(PANEL_CHANNEL, "publish"));
    assert.match(published.headers.get("location"), /done=published/);
    const panel = await tickets.getPanel(pool);
    const msg = channels.get(PANEL_CHANNEL).messages.get(panel.messageId);
    assert.equal(msg.embeds[0].toJSON().description, "Πάτα **εδώ**");
    assert.equal(msg.components[0].toJSON().components[0].custom_id, "ticket:open:general");

    const updated = await postForm("/tickets/panel", fields(PANEL_CHANNEL, "publish", ["Βοήθεια", "Αναφορά", "", "", ""]));
    assert.match(updated.headers.get("location"), /done=updated/);
    assert.equal(msg.components[0].toJSON().components.length, 2);

    const moved = await postForm("/tickets/panel", fields(LOG_CHANNEL, "publish"));
    assert.match(moved.headers.get("location"), /done=published/);
    assert.equal(channels.get(PANEL_CHANNEL).messages.size, 0);
    const now = await tickets.getPanel(pool);
    assert.equal(now.channelId, LOG_CHANNEL);
    assert.ok(channels.get(LOG_CHANNEL).messages.has(now.messageId));

    const removed = await postForm("/tickets/panel", fields(LOG_CHANNEL, "unpublish"));
    assert.match(removed.headers.get("location"), /done=removed/);
    assert.equal(channels.get(LOG_CHANNEL).messages.has(now.messageId), false);
});

test("an open ticket whose channel was deleted while the bot was offline does not block a new one", async () => {
    await configure();
    const first = interaction("ticket:reason:general", { user: users.get(OUTSIDER), modal: "Πρώτο" });
    await tickets.handle(first, pool);
    const [open] = await tickets.openTicketsOf(pool, OUTSIDER);
    channels.delete(open.channelId); // gone, and no channelDelete event reached the bot
    const second = interaction("ticket:reason:general", { user: users.get(OUTSIDER), modal: "Δεύτερο" });
    await tickets.handle(second, pool);
    assert.match(lastReply(second).content, /Το ticket σου άνοιξε/);
    assert.equal((await tickets.getTicket(pool, open.id)).status, "deleted");
});
