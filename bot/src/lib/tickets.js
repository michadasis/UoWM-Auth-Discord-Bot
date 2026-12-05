// Tickets, like Ticket Tool: a message with buttons ("Άνοιγμα ticket"); a click (and, if asked, a
// short description in a form) opens a private channel for the member and the staff roles. In the
// channel: close (with a confirmation), claim; once closed the member no longer sees it and the
// staff get transcript, reopen and delete. Every ticket's transcript is kept for the panel and
// sent to the log channel. All settings, the message and its buttons are set in the panel.

const {
    EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle,
    ChannelType, OverwriteType, PermissionFlagsBits: Perm, AttachmentBuilder, MessageFlags,
} = require("discord.js");
const colors = require("./colors");

const PREFIX = "ticket";
const STYLES = { primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary, success: ButtonStyle.Success, danger: ButtonStyle.Danger };
const MAX_TYPES = 5;
const MAX_TRANSCRIPT_MESSAGES = 5000;
const DELETE_DELAY_MS = 5000;

// What the member and the staff may do in an open ticket.
const MEMBER_ALLOW = [Perm.ViewChannel, Perm.SendMessages, Perm.ReadMessageHistory, Perm.AttachFiles, Perm.EmbedLinks];
const BOT_ALLOW = [...MEMBER_ALLOW, Perm.ManageChannels];
const MEMBER_OPEN = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true };

class TicketError extends Error {}

let ready = null;
function ensureSchema(pool) {
    ready ??= (async () => {
        await pool.query(`CREATE TABLE IF NOT EXISTS tickets (
            id INT NOT NULL AUTO_INCREMENT,
            channel_id VARCHAR(20) NULL,
            user_id VARCHAR(20) NOT NULL,
            user_name VARCHAR(100) NOT NULL DEFAULT '',
            type_key VARCHAR(40) NOT NULL DEFAULT '',
            type_label VARCHAR(100) NOT NULL DEFAULT '',
            reason TEXT NULL,
            status VARCHAR(10) NOT NULL DEFAULT 'open',
            members TEXT NULL,
            claimed_by VARCHAR(20) NULL,
            claimed_name VARCHAR(100) NULL,
            opened_at DATETIME NOT NULL,
            closed_at DATETIME NULL,
            closed_by VARCHAR(20) NULL,
            closed_name VARCHAR(100) NULL,
            deleted_at DATETIME NULL,
            message_count INT NULL,
            transcript MEDIUMTEXT NULL,
            PRIMARY KEY (id),
            KEY tickets_user (user_id, status),
            KEY tickets_channel (channel_id)
        )`);
        await pool.query(`CREATE TABLE IF NOT EXISTS ticket_state (
            state_key VARCHAR(50) NOT NULL,
            state_value TEXT NOT NULL,
            PRIMARY KEY (state_key)
        )`);
    })().catch((err) => { ready = null; throw err; });
    return ready;
}

async function getState(pool, key) {
    await ensureSchema(pool);
    const rows = await pool.query("SELECT state_value FROM ticket_state WHERE state_key = ?", [key]);
    return rows[0]?.state_value ?? null;
}

async function setState(pool, key, value) {
    await ensureSchema(pool);
    if (value === null) return pool.query("DELETE FROM ticket_state WHERE state_key = ?", [key]);
    return pool.query("INSERT INTO ticket_state (state_key, state_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)", [key, String(value)]);
}

const toSql = (date) => (date ? date.toISOString().slice(0, 19).replace("T", " ") : null);
const fromSql = (value) => (value ? new Date(value instanceof Date ? value.getTime() : `${String(value).replace(" ", "T")}Z`) : null);
const parseJson = (value, fallback) => { try { return value ? JSON.parse(value) : fallback; } catch { return fallback; } };
const isId = (v) => /^\d{17,20}$/.test(String(v || ""));
const pad = (n) => String(n).padStart(4, "0");

// ---- Settings ----

const DEFAULT_WELCOME = "Γεια σου {user}! Η ομάδα του server θα σου απαντήσει σύντομα.\nΓράψε εδώ το θέμα σου όσο πιο αναλυτικά γίνεται. Όταν τελειώσουμε, πάτα 🔒 **Κλείσιμο**.";
const SETTINGS = {
    enabled: "0",
    category_id: "",
    closed_category_id: "",
    staff_roles: "",
    log_channel_id: "",
    max_open: "1",
    name_format: "ticket-{number}",
    ask_reason: "1",
    reason_label: "Πες μας με λίγα λόγια τι χρειάζεσαι",
    ping_staff: "1",
    user_can_close: "1",
    dm_transcript: "0",
    welcome: DEFAULT_WELCOME,
    color: "#F4A11C",
};

async function getSettings(pool) {
    const s = {};
    for (const [key, def] of Object.entries(SETTINGS)) s[key] = (await getState(pool, `setting_${key}`)) ?? def;
    return {
        enabled: s.enabled === "1", categoryId: s.category_id || null, closedCategoryId: s.closed_category_id || null,
        staffRoles: s.staff_roles.split(",").filter(isId), logChannelId: s.log_channel_id || null,
        maxOpen: Number(s.max_open) || 1, nameFormat: s.name_format, askReason: s.ask_reason === "1", reasonLabel: s.reason_label,
        pingStaff: s.ping_staff === "1", userCanClose: s.user_can_close === "1", dmTranscript: s.dm_transcript === "1",
        welcome: s.welcome, color: s.color,
    };
}

// Saves what the panel sent; returns the errors (nothing is saved when there are any).
async function saveSettings(pool, input) {
    const errors = [];
    for (const [key, label] of [["categoryId", "Κατηγορία ανοιχτών"], ["closedCategoryId", "Κατηγορία κλειστών"], ["logChannelId", "Κανάλι καταγραφής"]]) {
        if (input[key] && !isId(input[key])) errors.push(`${label}: άγνωστο κανάλι.`);
    }
    const staffRoles = [...new Set((input.staffRoles || []).map(String))];
    if (staffRoles.some((id) => !isId(id))) errors.push("Άγνωστος ρόλος ομάδας.");
    if (input.enabled && !staffRoles.length) errors.push("Διαλέξτε τουλάχιστον έναν ρόλο ομάδας (ποιοι βλέπουν και απαντούν στα tickets).");
    const maxOpen = Number(input.maxOpen);
    if (!Number.isInteger(maxOpen) || maxOpen < 1 || maxOpen > 10) errors.push("Ανοιχτά tickets ανά μέλος: από 1 έως 10.");
    const nameFormat = String(input.nameFormat || "").trim();
    if (!nameFormat.includes("{number}") && !nameFormat.includes("{user}")) errors.push("Το όνομα του καναλιού χρειάζεται {number} ή {user}.");
    if (nameFormat.length > 60) errors.push("Το όνομα του καναλιού είναι έως 60 χαρακτήρες.");
    const reasonLabel = String(input.reasonLabel || "").trim();
    if (input.askReason && (!reasonLabel || reasonLabel.length > 45)) errors.push("Η ερώτηση της φόρμας είναι 1 έως 45 χαρακτήρες (όριο του Discord).");
    const welcome = String(input.welcome || "").replace(/\r\n/g, "\n").trim();
    if (!welcome || welcome.length > 3000) errors.push("Το μήνυμα καλωσορίσματος είναι 1 έως 3000 χαρακτήρες.");
    const color = String(input.color || "");
    if (!/^#[0-9a-f]{6}$/i.test(color)) errors.push("Το χρώμα είναι της μορφής #F4A11C.");
    if (errors.length) return errors;
    const values = {
        enabled: input.enabled ? "1" : "0", category_id: input.categoryId || "", closed_category_id: input.closedCategoryId || "",
        staff_roles: staffRoles.join(","), log_channel_id: input.logChannelId || "", max_open: String(maxOpen), name_format: nameFormat,
        ask_reason: input.askReason ? "1" : "0", reason_label: reasonLabel || SETTINGS.reason_label, ping_staff: input.pingStaff ? "1" : "0",
        user_can_close: input.userCanClose ? "1" : "0", dm_transcript: input.dmTranscript ? "1" : "0", welcome, color: color.toUpperCase(),
    };
    for (const [key, value] of Object.entries(values)) await setState(pool, `setting_${key}`, value);
    return [];
}

// ---- The message with the buttons ----

const DEFAULT_PANEL = {
    channelId: null, messageId: null,
    title: "📩 Βοήθεια από την ομάδα του server",
    description: "Χρειάζεσαι βοήθεια με την επαλήθευση, τους ρόλους ή θέλεις να αναφέρεις κάτι;\n\nΠάτα το κουμπί παρακάτω και θα ανοίξει ένα **ιδιωτικό κανάλι** μόνο για εσένα και την ομάδα διαχείρισης.",
    color: "#F4A11C",
    footer: "Πληροφορική UoWM · Tickets",
    types: [{ key: "general", label: "Άνοιγμα ticket", emoji: "📩", style: "primary" }],
};

async function getPanel(pool) {
    const saved = parseJson(await getState(pool, "panel"), {});
    const panel = { ...DEFAULT_PANEL, ...saved };
    if (!Array.isArray(panel.types) || !panel.types.length) panel.types = DEFAULT_PANEL.types;
    return panel;
}

const savePanel = (pool, panel) => setState(pool, "panel", JSON.stringify({
    channelId: panel.channelId || null, messageId: panel.messageId || null, title: panel.title, description: panel.description,
    color: panel.color, footer: panel.footer, types: panel.types,
}));

// "<:x:123>" -> { id, name, animated }; anything else is a Unicode emoji.
function parseEmoji(text) {
    const value = String(text || "").trim();
    if (!value) return null;
    const custom = value.match(/^<(a?):([\w~]{1,32}):(\d{17,20})>$/);
    if (custom) return { id: custom[3], name: custom[2], animated: custom[1] === "a" };
    return { unicode: value };
}

function button(customId, label, style, emoji) {
    const b = new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
    const e = parseEmoji(emoji);
    if (e?.id) b.setEmoji({ id: e.id, name: e.name, animated: e.animated });
    else if (e?.unicode) b.setEmoji(e.unicode);
    return b;
}

function buildPanelMessage(panel) {
    const embed = new EmbedBuilder().setColor(panel.color || "#F4A11C");
    if (panel.title) embed.setTitle(panel.title);
    if (panel.description) embed.setDescription(panel.description);
    if (panel.footer) embed.setFooter({ text: panel.footer });
    const row = new ActionRowBuilder().addComponents(panel.types.slice(0, MAX_TYPES)
        .map((t) => button(`${PREFIX}:open:${t.key}`, t.label || "Άνοιγμα ticket", STYLES[t.style] ?? ButtonStyle.Primary, t.emoji)));
    return { embeds: [embed], components: [row], allowedMentions: { parse: [] } };
}

// Posts the message, or edits it in place when it is still in the same channel.
async function publishPanel(client, pool, channelId) {
    const panel = await getPanel(pool);
    const channel = await client.channels.fetch(channelId);
    const payload = buildPanelMessage(panel);
    if (panel.messageId && panel.channelId === channelId) {
        try {
            const message = await channel.messages.fetch(panel.messageId);
            await message.edit(payload);
            return { ...panel, edited: true };
        } catch {
            // Deleted by hand: a new one below.
        }
    } else if (panel.messageId && panel.channelId) {
        await unpublishPanel(client, pool);
    }
    const message = await channel.send(payload);
    const saved = { ...panel, channelId, messageId: message.id };
    await savePanel(pool, saved);
    return saved;
}

async function unpublishPanel(client, pool) {
    const panel = await getPanel(pool);
    if (panel.messageId && panel.channelId) {
        try {
            const channel = await client.channels.fetch(panel.channelId);
            await (await channel.messages.fetch(panel.messageId)).delete();
        } catch {
            // Already gone.
        }
    }
    await savePanel(pool, { ...panel, messageId: null });
}

// ---- Tickets in the database ----

function toTicket(r) {
    return {
        id: Number(r.id), number: pad(r.id), channelId: r.channel_id || null, userId: r.user_id, userName: r.user_name || "",
        typeKey: r.type_key || "", typeLabel: r.type_label || "", reason: r.reason || "", status: r.status,
        members: parseJson(r.members, []), claimedBy: r.claimed_by || null, claimedName: r.claimed_name || null,
        openedAt: fromSql(r.opened_at), closedAt: fromSql(r.closed_at), closedBy: r.closed_by || null, closedName: r.closed_name || null,
        deletedAt: fromSql(r.deleted_at), messageCount: r.message_count == null ? null : Number(r.message_count),
        hasTranscript: Boolean(Number(r.has_transcript ?? (r.transcript ? 1 : 0))),
    };
}

const LIST_COLUMNS = "id, channel_id, user_id, user_name, type_key, type_label, reason, status, members, claimed_by, claimed_name, opened_at, closed_at, closed_by, closed_name, deleted_at, message_count, transcript IS NOT NULL AS has_transcript";

async function getTicket(pool, id) {
    await ensureSchema(pool);
    const rows = await pool.query(`SELECT ${LIST_COLUMNS} FROM tickets WHERE id = ?`, [Number(id)]);
    return rows[0] ? toTicket(rows[0]) : null;
}

async function ticketByChannel(pool, channelId) {
    await ensureSchema(pool);
    const rows = await pool.query(`SELECT ${LIST_COLUMNS} FROM tickets WHERE channel_id = ? AND status <> 'deleted' ORDER BY id DESC LIMIT 1`, [channelId]);
    return rows[0] ? toTicket(rows[0]) : null;
}

async function openTicketsOf(pool, userId) {
    await ensureSchema(pool);
    return (await pool.query(`SELECT ${LIST_COLUMNS} FROM tickets WHERE user_id = ? AND status = 'open' ORDER BY id`, [userId])).map(toTicket);
}

// The member's open tickets whose channel still exists; one deleted while the bot was offline is
// marked deleted, so it does not count against the limit.
async function liveOpenTickets(pool, guild, userId) {
    const live = [];
    for (const t of await openTicketsOf(pool, userId)) {
        if (t.channelId && guild?.channels?.cache && !guild.channels.cache.has(t.channelId)) {
            t.status = "deleted";
            t.deletedAt = new Date();
            await saveTicket(pool, t);
        } else live.push(t);
    }
    return live;
}

async function listTickets(pool, limit = 50) {
    await ensureSchema(pool);
    return (await pool.query(`SELECT ${LIST_COLUMNS} FROM tickets ORDER BY id DESC LIMIT ?`, [limit])).map(toTicket);
}

async function countTickets(pool) {
    await ensureSchema(pool);
    const rows = await pool.query("SELECT status, COUNT(*) AS n FROM tickets GROUP BY status");
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}

async function getTranscript(pool, id) {
    await ensureSchema(pool);
    const rows = await pool.query("SELECT transcript FROM tickets WHERE id = ?", [Number(id)]);
    return rows[0]?.transcript ?? null;
}

function saveTicket(pool, t) {
    return pool.query(
        "UPDATE tickets SET channel_id = ?, status = ?, members = ?, claimed_by = ?, claimed_name = ?, closed_at = ?, closed_by = ?, closed_name = ?, deleted_at = ? WHERE id = ?",
        [t.channelId, t.status, JSON.stringify(t.members || []), t.claimedBy, t.claimedName, toSql(t.closedAt), t.closedBy, t.closedName, toSql(t.deletedAt), t.id],
    );
}

// ---- Who may do what ----

function isStaff(member, settings) {
    if (!member) return false;
    if (member.permissions?.has?.(Perm.Administrator)) return true;
    const ids = [...settings.staffRoles, process.env.ADMIN_ROLE_ID, process.env.MODERATOR_ROLE_ID].filter(Boolean);
    return ids.some((id) => member.roles?.cache?.has(id));
}

// Why the bot cannot open tickets with these settings, or [] when it can.
function setupProblems(guild, settings) {
    const problems = [];
    const me = guild.members.me;
    const category = settings.categoryId ? guild.channels.cache.get(settings.categoryId) : null;
    if (settings.categoryId && category?.type !== ChannelType.GuildCategory) problems.push("Η κατηγορία για τα ανοιχτά tickets δεν υπάρχει.");
    if (settings.closedCategoryId && guild.channels.cache.get(settings.closedCategoryId)?.type !== ChannelType.GuildCategory) problems.push("Η κατηγορία για τα κλειστά tickets δεν υπάρχει.");
    for (const id of settings.staffRoles) if (!guild.roles.cache.has(id)) problems.push("Ένας ρόλος της ομάδας δεν υπάρχει πια.");
    if (me) {
        const where = category ?? null;
        const perms = where ? where.permissionsFor(me) : me.permissions;
        const missing = [[Perm.ManageChannels, "Manage Channels"], [Perm.ManageRoles, "Manage Roles"], [Perm.ViewChannel, "View Channel"], [Perm.SendMessages, "Send Messages"], [Perm.EmbedLinks, "Embed Links"], [Perm.AttachFiles, "Attach Files"], [Perm.ReadMessageHistory, "Read Message History"]]
            .filter(([p]) => !perms?.has(p)).map(([, name]) => name);
        if (missing.length) problems.push(`Το bot χρειάζεται ${missing.join(", ")}${where ? ` στην κατηγορία ${where.name}` : ""}.`);
    }
    return problems;
}

// ---- Messages inside a ticket ----

function fill(text, ticket) {
    return text.replaceAll("{user}", `<@${ticket.userId}>`).replaceAll("{type}", ticket.typeLabel).replaceAll("{number}", ticket.number);
}

function welcomeMessage(ticket, settings) {
    const embed = new EmbedBuilder().setColor(settings.color).setTitle(`Ticket #${ticket.number}${ticket.typeLabel ? ` · ${ticket.typeLabel}` : ""}`)
        .setDescription(fill(settings.welcome, ticket).slice(0, 4096));
    if (ticket.reason) embed.addFields({ name: "Θέμα", value: ticket.reason.slice(0, 1024) });
    const staff = settings.pingStaff ? settings.staffRoles : [];
    return {
        content: [`<@${ticket.userId}>`, ...staff.map((id) => `<@&${id}>`)].join(" "),
        embeds: [embed],
        components: [openControls(ticket)],
        allowedMentions: { users: [ticket.userId], roles: staff },
    };
}

function openControls(ticket) {
    return new ActionRowBuilder().addComponents(
        button(`${PREFIX}:close:${ticket.id}`, "Κλείσιμο", ButtonStyle.Danger, "🔒"),
        ticket.claimedBy
            ? button(`${PREFIX}:claim:${ticket.id}`, `Ανέλαβε: ${ticket.claimedName || "μέλος της ομάδας"}`.slice(0, 80), ButtonStyle.Success, "🙋").setDisabled(true)
            : button(`${PREFIX}:claim:${ticket.id}`, "Ανάληψη", ButtonStyle.Secondary, "🙋"),
    );
}

function closedControls(ticket) {
    return new ActionRowBuilder().addComponents(
        button(`${PREFIX}:transcript:${ticket.id}`, "Transcript", ButtonStyle.Secondary, "📑"),
        button(`${PREFIX}:reopen:${ticket.id}`, "Επαναφορά", ButtonStyle.Secondary, "🔓"),
        button(`${PREFIX}:delete:${ticket.id}`, "Διαγραφή", ButtonStyle.Danger, "⛔"),
    );
}

const note = (color, text) => ({ embeds: [new EmbedBuilder().setColor(color).setDescription(text)], allowedMentions: { parse: [] } });

function channelName(settings, ticket, user) {
    const name = settings.nameFormat.replaceAll("{number}", ticket.number).replaceAll("{user}", user.username || "member").replaceAll("{type}", ticket.typeLabel || "")
        .toLowerCase().replace(/\s+/g, "-").replace(/[^\p{L}\p{N}_-]/gu, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
    return (name || `ticket-${ticket.number}`).slice(0, 90);
}

// ---- The log channel ----

async function sendLog(client, settings, payload) {
    const id = settings.logChannelId || process.env.ADMIN_CHANNEL_ID;
    if (!id) return;
    try {
        const channel = await client.channels.fetch(id);
        await channel.send({ allowedMentions: { parse: [] }, ...payload });
    } catch (err) {
        console.error(`Could not write the ticket log: ${err.message}`);
    }
}

const stamp = (date) => (date ? `<t:${Math.floor(date.getTime() / 1000)}:f>` : "—");

function summaryEmbed(ticket, color, title) {
    const embed = new EmbedBuilder().setColor(color).setTitle(title).addFields(
        { name: "Μέλος", value: `<@${ticket.userId}> (${ticket.userName || ticket.userId})`, inline: true },
        { name: "Κατηγορία", value: ticket.typeLabel || "—", inline: true },
        { name: "Άνοιξε", value: stamp(ticket.openedAt), inline: true },
    );
    if (ticket.closedBy) embed.addFields({ name: "Έκλεισε από", value: `<@${ticket.closedBy}>`, inline: true });
    if (ticket.claimedBy) embed.addFields({ name: "Ανέλαβε", value: `<@${ticket.claimedBy}>`, inline: true });
    if (ticket.messageCount != null) embed.addFields({ name: "Μηνύματα", value: String(ticket.messageCount), inline: true });
    if (ticket.reason) embed.addFields({ name: "Θέμα", value: ticket.reason.slice(0, 1024) });
    return embed;
}

// ---- Transcripts ----

const escapeHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// Discord markdown, mentions and links as HTML (escaped first).
function renderText(text, message, guild) {
    const blocks = [];
    const keep = (html) => `\u0000${blocks.push(html) - 1}\u0000`;
    let s = escapeHtml(text)
        .replace(/```(?:[\w+-]*\n)?([\s\S]*?)```/g, (_, code) => keep(`<pre>${code}</pre>`))
        .replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${code}</code>`))
        .replace(/&lt;@!?(\d{17,20})&gt;/g, (_, id) => keep(`<span class="mention">@${escapeHtml(message.mentions?.users?.get?.(id)?.username ?? guild?.members?.cache?.get(id)?.displayName ?? "χρήστης")}</span>`))
        .replace(/&lt;@&amp;(\d{17,20})&gt;/g, (_, id) => keep(`<span class="mention">@${escapeHtml(guild?.roles?.cache?.get(id)?.name ?? "ρόλος")}</span>`))
        .replace(/&lt;#(\d{17,20})&gt;/g, (_, id) => keep(`<span class="mention">#${escapeHtml(guild?.channels?.cache?.get(id)?.name ?? "κανάλι")}</span>`))
        .replace(/&lt;a?:(\w+):(\d{17,20})&gt;/g, (_, name, id) => keep(`<img class="emoji" src="https://cdn.discordapp.com/emojis/${id}.png?size=32" alt=":${name}:">`))
        .replace(/@(everyone|here)\b/g, (_, who) => keep(`<span class="mention">@${who}</span>`))
        .replace(/https?:\/\/[^\s<]+[^\s<.,:;"')\]]/g, (url) => keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`));
    s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/__(.+?)__/g, "<u>$1</u>").replace(/~~(.+?)~~/g, "<s>$1</s>")
        .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>").replace(/\n/g, "<br>");
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[Number(i)]);
}

const TRANSCRIPT_CSS = `body{margin:0;background:#313338;color:#dbdee1;font:15px/1.4 "gg sans","Noto Sans",Helvetica,Arial,sans-serif}
header{padding:20px 24px;border-bottom:1px solid #1f2023;background:#2b2d31}header h1{margin:0 0 6px;font-size:20px;color:#f2f3f5}header div{color:#949ba4;font-size:13px}
main{padding:8px 0 24px}.m{display:flex;gap:14px;padding:6px 24px}.m:hover{background:#2e3035}.m img.av{width:40px;height:40px;border-radius:50%;flex:none}
.n{font-weight:600;color:#f2f3f5}.bot{background:#5865f2;color:#fff;font-size:10px;padding:1px 4px;border-radius:3px;margin-left:4px;vertical-align:1px}
.t{color:#949ba4;font-size:12px;margin-left:6px}.c{word-wrap:break-word;white-space:normal}.ed{color:#949ba4;font-size:11px}
.mention{background:rgba(88,101,242,.3);color:#c9cdfb;border-radius:3px;padding:0 2px}code{background:#2b2d31;padding:1px 4px;border-radius:3px;font-size:13px}
pre{background:#2b2d31;border:1px solid #1e1f22;border-radius:4px;padding:8px;white-space:pre-wrap;font-size:13px}a{color:#00a8fc}
.emb{border-left:4px solid #1e1f22;background:#2b2d31;border-radius:4px;padding:8px 12px;margin-top:4px;max-width:520px}.emb .et{font-weight:600;color:#f2f3f5}
.emb .ef{margin-top:6px}.emb .fn{font-weight:600;font-size:13px;color:#f2f3f5}.att img{max-width:400px;max-height:300px;border-radius:4px;margin-top:4px;display:block}
.att a{display:inline-block;margin-top:4px}.emoji{width:20px;height:20px;vertical-align:-4px}`;

function renderMessage(m, guild) {
    const author = m.author ?? {};
    const name = m.member?.displayName ?? author.globalName ?? author.username ?? "Άγνωστος";
    const avatar = author.displayAvatarURL?.({ size: 64, extension: "png" }) ?? "https://cdn.discordapp.com/embed/avatars/0.png";
    const when = new Date(m.createdTimestamp ?? Date.now()).toLocaleString("el-GR", { timeZone: "Europe/Athens" });
    const parts = [];
    if (m.content) parts.push(`<div class="c">${renderText(m.content, m, guild)}${m.editedTimestamp ? ' <span class="ed">(επεξεργασμένο)</span>' : ""}</div>`);
    for (const e of m.embeds ?? []) {
        const data = e.data ?? e;
        const color = data.color != null ? `#${Number(data.color).toString(16).padStart(6, "0")}` : "#1e1f22";
        parts.push(`<div class="emb" style="border-left-color:${color}">${data.title ? `<div class="et">${renderText(data.title, m, guild)}</div>` : ""}${data.description ? `<div>${renderText(data.description, m, guild)}</div>` : ""}${(data.fields ?? []).map((f) => `<div class="ef"><div class="fn">${renderText(f.name, m, guild)}</div><div>${renderText(f.value, m, guild)}</div></div>`).join("")}</div>`);
    }
    for (const a of m.attachments?.values?.() ?? []) {
        const url = escapeHtml(a.url);
        parts.push(`<div class="att">${String(a.contentType || "").startsWith("image/") ? `<a href="${url}" target="_blank" rel="noopener noreferrer"><img src="${url}" alt="${escapeHtml(a.name)}"></a>` : `<a href="${url}" target="_blank" rel="noopener noreferrer">📎 ${escapeHtml(a.name)}</a>`}</div>`);
    }
    if (!parts.length) parts.push('<div class="c ed">(χωρίς κείμενο)</div>');
    return `<div class="m"><img class="av" src="${escapeHtml(avatar)}" alt=""><div><span class="n">${escapeHtml(name)}</span>${author.bot ? '<span class="bot">BOT</span>' : ""}<span class="t">${escapeHtml(when)}</span>${parts.join("")}</div></div>`;
}

// Every message of the channel, oldest first (up to MAX_TRANSCRIPT_MESSAGES).
async function fetchAllMessages(channel) {
    const all = [];
    let before;
    while (all.length < MAX_TRANSCRIPT_MESSAGES) {
        const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
        const list = [...batch.values()];
        all.push(...list);
        if (list.length < 100) break;
        before = list.reduce((a, b) => ((a.createdTimestamp ?? 0) < (b.createdTimestamp ?? 0) ? a : b)).id;
    }
    return all.sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0));
}

async function buildTranscript(channel, ticket) {
    const guild = channel.guild ?? null;
    const messages = await fetchAllMessages(channel);
    const when = (d) => (d ? d.toLocaleString("el-GR", { timeZone: "Europe/Athens" }) : "—");
    const html = `<!DOCTYPE html><html lang="el"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ticket #${ticket.number}</title><style>${TRANSCRIPT_CSS}</style></head><body>
<header><h1>Ticket #${ticket.number}${ticket.typeLabel ? ` · ${escapeHtml(ticket.typeLabel)}` : ""}</h1><div>${escapeHtml(guild?.name ?? "")} · #${escapeHtml(channel.name ?? "")} · Μέλος: ${escapeHtml(ticket.userName || ticket.userId)} · Άνοιξε: ${escapeHtml(when(ticket.openedAt))}${ticket.closedAt ? ` · Έκλεισε: ${escapeHtml(when(ticket.closedAt))}${ticket.closedName ? ` από ${escapeHtml(ticket.closedName)}` : ""}` : ""} · ${messages.length} μηνύματα</div></header>
<main>${messages.map((m) => renderMessage(m, guild)).join("\n")}</main></body></html>`;
    return { html, count: messages.length };
}

// Builds the transcript, keeps it for the panel and returns it as a Discord file.
async function saveTranscript(pool, channel, ticket) {
    const { html, count } = await buildTranscript(channel, ticket);
    await pool.query("UPDATE tickets SET transcript = ?, message_count = ? WHERE id = ?", [html, count, ticket.id]);
    ticket.messageCount = count;
    ticket.hasTranscript = true;
    return new AttachmentBuilder(Buffer.from(html, "utf8"), { name: `transcript-ticket-${ticket.number}.html` });
}

// ---- What the buttons do ----

const opening = new Set(); // members whose ticket is being opened right now (double clicks)

// Opens a ticket for interaction.user. Throws TicketError with a message for the member.
async function openTicket(client, pool, { guild, user, typeKey, reason = "" }) {
    const settings = await getSettings(pool);
    if (!settings.enabled) throw new TicketError("Τα tickets δεν είναι ενεργά αυτή τη στιγμή.");
    const panel = await getPanel(pool);
    const type = panel.types.find((t) => t.key === typeKey) ?? panel.types[0];
    const open = await liveOpenTickets(pool, guild, user.id);
    if (open.length >= settings.maxOpen) {
        throw new TicketError(`Έχεις ήδη ανοιχτό ticket: ${open.map((t) => (t.channelId ? `<#${t.channelId}>` : `#${t.number}`)).join(", ")}.`);
    }
    if (opening.has(user.id)) throw new TicketError("Το ticket σου ανοίγει ήδη, περίμενε λίγο.");
    opening.add(user.id);
    try {
        const result = await pool.query("INSERT INTO tickets (user_id, user_name, type_key, type_label, reason, status, opened_at) VALUES (?, ?, ?, ?, ?, 'open', ?)",
            [user.id, String(user.username || "").slice(0, 100), type.key, String(type.label || "").slice(0, 100), reason || null, toSql(new Date())]);
        const ticket = await getTicket(pool, Number(result.insertId));
        const me = guild.members.me;
        const overwrites = [
            { id: guild.id, type: OverwriteType.Role, deny: [Perm.ViewChannel] },
            ...(me ? [{ id: me.id, type: OverwriteType.Member, allow: BOT_ALLOW }] : []),
            { id: user.id, type: OverwriteType.Member, allow: MEMBER_ALLOW },
            ...settings.staffRoles.filter((id) => guild.roles.cache.has(id)).map((id) => ({ id, type: OverwriteType.Role, allow: MEMBER_ALLOW })),
        ];
        let channel;
        try {
            channel = await guild.channels.create({
                name: channelName(settings, ticket, user), type: ChannelType.GuildText, parent: settings.categoryId || null,
                topic: `Ticket #${ticket.number} · ${user.username} (${user.id})${type.label ? ` · ${type.label}` : ""}`.slice(0, 1024),
                permissionOverwrites: overwrites, reason: `Ticket #${ticket.number} για ${user.username}`,
            });
        } catch (err) {
            await pool.query("DELETE FROM tickets WHERE id = ?", [ticket.id]);
            await sendLog(client, settings, { embeds: [new EmbedBuilder().setColor(colors.red).setTitle("Ticket δεν άνοιξε").setDescription(`Για <@${user.id}>: ${err.message}\nΕλέγξτε στο panel (Tickets) τα permissions του bot.`)] });
            throw new TicketError("Δεν ήταν δυνατό να ανοίξει το ticket. Ενημερώθηκαν οι διαχειριστές· δοκίμασε ξανά αργότερα.");
        }
        ticket.channelId = channel.id;
        await saveTicket(pool, ticket);
        await channel.send(welcomeMessage(ticket, settings));
        await sendLog(client, settings, { embeds: [summaryEmbed(ticket, colors.green, `Ticket #${ticket.number} άνοιξε`).addFields({ name: "Κανάλι", value: `<#${channel.id}>`, inline: true })] });
        return { ticket, channel };
    } finally {
        opening.delete(user.id);
    }
}

// The staff members and the member themselves (if allowed) may close; only staff do the rest.
async function closeTicket(client, pool, ticket, by, channel) {
    const settings = await getSettings(pool);
    ticket.status = "closed";
    ticket.closedAt = new Date();
    ticket.closedBy = by.id;
    ticket.closedName = String(by.username || "").slice(0, 100);
    await saveTicket(pool, ticket);
    for (const id of [ticket.userId, ...ticket.members]) {
        await channel.permissionOverwrites.edit(id, { ViewChannel: false }, { type: OverwriteType.Member, reason: `Ticket #${ticket.number} έκλεισε` }).catch((err) => console.error(`Ticket #${ticket.number}: hiding it from ${id} failed: ${err.message}`));
    }
    // Rename and move are one request, not awaited: Discord allows two renames per 10 minutes.
    channel.edit({ name: `closed-${ticket.number}`, ...(settings.closedCategoryId ? { parent: settings.closedCategoryId, lockPermissions: false } : {}) })
        .catch((err) => console.error(`Ticket #${ticket.number}: rename failed: ${err.message}`));
    await channel.send({
        embeds: [new EmbedBuilder().setColor(colors.yellow).setDescription(`🔒 Το ticket έκλεισε από <@${by.id}>.`), new EmbedBuilder().setColor(0x2b2d31).setDescription("**Χειριστήρια ομάδας**")],
        components: [closedControls(ticket)], allowedMentions: { parse: [] },
    });
    let file = null;
    try {
        file = await saveTranscript(pool, channel, ticket);
    } catch (err) {
        console.error(`Ticket #${ticket.number}: transcript failed: ${err.message}`);
    }
    await sendLog(client, settings, { embeds: [summaryEmbed(ticket, colors.yellow, `Ticket #${ticket.number} έκλεισε`)], files: file ? [file] : [] });
    if (settings.dmTranscript && file) {
        try {
            const member = await client.users.fetch(ticket.userId);
            await member.send({ embeds: [summaryEmbed(ticket, settings.color, `Το ticket #${ticket.number} έκλεισε`).setDescription("Ευχαριστούμε! Εδώ είναι ολόκληρη η συζήτηση.")], files: [file] });
        } catch {
            // DMs closed.
        }
    }
    return ticket;
}

async function reopenTicket(client, pool, ticket, by, channel) {
    const settings = await getSettings(pool);
    ticket.status = "open";
    ticket.closedAt = null;
    ticket.closedBy = null;
    ticket.closedName = null;
    await saveTicket(pool, ticket);
    for (const id of [ticket.userId, ...ticket.members]) {
        await channel.permissionOverwrites.edit(id, MEMBER_OPEN, { type: OverwriteType.Member, reason: `Ticket #${ticket.number} άνοιξε ξανά` }).catch((err) => console.error(`Ticket #${ticket.number}: showing it to ${id} failed: ${err.message}`));
    }
    const user = await client.users.fetch(ticket.userId).catch(() => ({ username: ticket.userName }));
    channel.edit({ name: channelName(settings, ticket, user), ...(settings.closedCategoryId && settings.categoryId ? { parent: settings.categoryId, lockPermissions: false } : {}) })
        .catch((err) => console.error(`Ticket #${ticket.number}: rename failed: ${err.message}`));
    await channel.send({ content: `<@${ticket.userId}>`, ...note(colors.green, `🔓 Το ticket άνοιξε ξανά από <@${by.id}>.`), allowedMentions: { users: [ticket.userId] } });
    await sendLog(client, settings, { embeds: [new EmbedBuilder().setColor(colors.green).setDescription(`🔓 Το ticket #${ticket.number} (<#${channel.id}>) άνοιξε ξανά από <@${by.id}>.`)] });
    return ticket;
}

async function deleteTicket(client, pool, ticket, by, channel, { delayMs = DELETE_DELAY_MS } = {}) {
    const settings = await getSettings(pool);
    const before = ticket.messageCount;
    let file = null;
    try {
        file = await saveTranscript(pool, channel, ticket);
    } catch (err) {
        console.error(`Ticket #${ticket.number}: transcript failed: ${err.message}`);
    }
    ticket.status = "deleted";
    ticket.deletedAt = new Date();
    await saveTicket(pool, ticket);
    // The transcript went to the log when it closed; again only if something was written since.
    const changed = file && ticket.messageCount !== before;
    await sendLog(client, settings, {
        embeds: [new EmbedBuilder().setColor(colors.red).setDescription(`⛔ Το ticket #${ticket.number} διαγράφηκε από <@${by.id}>.${changed && before != null ? " Το transcript ενημερώθηκε με όσα γράφτηκαν μετά το κλείσιμο." : ""}`)],
        files: changed ? [file] : [],
    });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    await channel.delete(`Ticket #${ticket.number} διαγράφηκε από ${by.username}`).catch((err) => console.error(`Ticket #${ticket.number}: deleting the channel failed: ${err.message}`));
    return ticket;
}

async function claimTicket(pool, ticket, by) {
    ticket.claimedBy = by.id;
    ticket.claimedName = String(by.globalName || by.username || "").slice(0, 100);
    await saveTicket(pool, ticket);
    return ticket;
}

async function addMember(pool, ticket, user, channel) {
    if (user.id === ticket.userId || ticket.members.includes(user.id)) return false;
    await channel.permissionOverwrites.edit(user.id, ticket.status === "open" ? MEMBER_OPEN : { ViewChannel: false }, { type: OverwriteType.Member, reason: `Προστέθηκε στο ticket #${ticket.number}` });
    ticket.members.push(user.id);
    await saveTicket(pool, ticket);
    return true;
}

async function removeMember(pool, ticket, user, channel) {
    if (!ticket.members.includes(user.id)) return false;
    await channel.permissionOverwrites.delete(user.id, `Αφαιρέθηκε από το ticket #${ticket.number}`);
    ticket.members = ticket.members.filter((id) => id !== user.id);
    await saveTicket(pool, ticket);
    return true;
}

// A ticket channel deleted by hand.
async function channelGone(pool, channelId) {
    const ticket = await ticketByChannel(pool, channelId);
    if (!ticket) return;
    ticket.status = "deleted";
    ticket.deletedAt = new Date();
    await saveTicket(pool, ticket);
}

// ---- Interactions ----

const ephemeral = (content, extra = {}) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, ...extra });

async function handle(interaction, pool, { deleteDelayMs = DELETE_DELAY_MS } = {}) {
    const [, action, arg] = interaction.customId.split(":");
    const client = interaction.client;

    if (action === "open" && interaction.isButton()) {
        const settings = await getSettings(pool);
        if (!settings.enabled) return interaction.reply(ephemeral("Τα tickets δεν είναι ενεργά αυτή τη στιγμή."));
        const open = await liveOpenTickets(pool, interaction.guild, interaction.user.id);
        if (open.length >= settings.maxOpen) return interaction.reply(ephemeral(`Έχεις ήδη ανοιχτό ticket: ${open.map((t) => (t.channelId ? `<#${t.channelId}>` : `#${t.number}`)).join(", ")}.`));
        if (settings.askReason) {
            const panel = await getPanel(pool);
            const type = panel.types.find((t) => t.key === arg) ?? panel.types[0];
            return interaction.showModal(new ModalBuilder().setCustomId(`${PREFIX}:reason:${type.key}`).setTitle(`Ticket: ${type.label || "Νέο"}`.slice(0, 45))
                .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("reason").setLabel(settings.reasonLabel.slice(0, 45))
                    .setStyle(TextInputStyle.Paragraph).setRequired(true).setMinLength(3).setMaxLength(1000))));
        }
        return opened(interaction, pool, arg, "");
    }
    if (action === "reason" && interaction.isModalSubmit()) {
        return opened(interaction, pool, arg, interaction.fields.getTextInputValue("reason").trim());
    }
    if (action === "cancel") return interaction.update({ content: "Εντάξει, το ticket μένει ανοιχτό.", components: [] });

    // Everything else happens inside a ticket channel, on that channel's ticket.
    const ticket = await getTicket(pool, arg);
    if (!ticket || ticket.channelId !== interaction.channelId || ticket.status === "deleted") return interaction.reply(ephemeral("Αυτό το κουμπί δεν ισχύει πια."));
    const settings = await getSettings(pool);
    const staff = isStaff(interaction.member, settings);
    const channel = interaction.channel;

    if (action === "close") {
        if (ticket.status !== "open") return interaction.reply(ephemeral("Το ticket είναι ήδη κλειστό."));
        if (!staff && !(settings.userCanClose && interaction.user.id === ticket.userId)) return interaction.reply(ephemeral("Μόνο η ομάδα μπορεί να κλείσει αυτό το ticket."));
        return interaction.reply(ephemeral("Σίγουρα θέλεις να κλείσεις το ticket;", {
            components: [new ActionRowBuilder().addComponents(button(`${PREFIX}:confirm:${ticket.id}`, "Κλείσιμο", ButtonStyle.Danger, "🔒"), button(`${PREFIX}:cancel:${ticket.id}`, "Άκυρο", ButtonStyle.Secondary))],
        }));
    }
    if (action === "confirm") {
        if (ticket.status !== "open") return interaction.update({ content: "Το ticket είναι ήδη κλειστό.", components: [] });
        if (!staff && !(settings.userCanClose && interaction.user.id === ticket.userId)) return interaction.update({ content: "Μόνο η ομάδα μπορεί να κλείσει αυτό το ticket.", components: [] });
        await interaction.update({ content: "Το ticket κλείνει…", components: [] });
        await closeTicket(client, pool, ticket, interaction.user, channel);
        return null;
    }
    if (!staff) return interaction.reply(ephemeral("Αυτό το κουμπί είναι μόνο για την ομάδα."));

    if (action === "claim") {
        if (ticket.claimedBy) return interaction.reply(ephemeral(`Το ticket το έχει ήδη αναλάβει <@${ticket.claimedBy}>.`));
        await claimTicket(pool, ticket, interaction.user);
        await interaction.update({ components: [openControls(ticket)] });
        await channel.send(note(colors.blue, `🙋 Το ticket το ανέλαβε <@${interaction.user.id}>.`));
        return null;
    }
    if (action === "transcript") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const file = await saveTranscript(pool, channel, ticket);
        return interaction.editReply({ content: `Transcript του ticket #${ticket.number} (${ticket.messageCount} μηνύματα). Υπάρχει και στο panel (Tickets).`, files: [file] });
    }
    if (action === "reopen") {
        if (ticket.status !== "closed") return interaction.reply(ephemeral("Το ticket είναι ήδη ανοιχτό."));
        await interaction.update({ components: [] });
        await reopenTicket(client, pool, ticket, interaction.user, channel);
        return null;
    }
    if (action === "delete") {
        await interaction.update({ components: [] });
        await channel.send(note(colors.red, `⛔ Το ticket θα διαγραφεί σε ${Math.round(deleteDelayMs / 1000)} δευτερόλεπτα.`));
        await deleteTicket(client, pool, ticket, interaction.user, channel, { delayMs: deleteDelayMs });
        return null;
    }
    return null;
}

async function opened(interaction, pool, typeKey, reason) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
        const { channel } = await openTicket(interaction.client, pool, { guild: interaction.guild, user: interaction.user, typeKey, reason });
        return interaction.editReply({ content: `Το ticket σου άνοιξε: <#${channel.id}>` });
    } catch (err) {
        if (err instanceof TicketError) return interaction.editReply({ content: err.message });
        throw err;
    }
}

module.exports = {
    PREFIX, STYLES, MAX_TYPES, DEFAULT_PANEL, DEFAULT_WELCOME, TicketError,
    ensureSchema, getState, setState, getSettings, saveSettings, getPanel, savePanel, parseEmoji, buildPanelMessage, publishPanel, unpublishPanel,
    getTicket, ticketByChannel, openTicketsOf, listTickets, countTickets, getTranscript, isStaff, setupProblems, channelName, welcomeMessage,
    buildTranscript, renderText, openTicket, closeTicket, reopenTicket, deleteTicket, claimTicket, addMember, removeMember, channelGone,
    handle,
};
