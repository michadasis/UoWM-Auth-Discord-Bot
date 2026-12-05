// The #χρήσιμα-links message: the teachers of this semester with their emails, then the useful
// links. Every few hours (set in the admin panel) the bot reads the timetable API. When the
// timetable's teachers change it works out who is new, who stays and who is gone: the new ones are
// looked up in the university directory (ds.uowm.gr), the ones no longer teaching leave the list,
// and the admin log gets a report, with anyone it could not match for sure. The bot posts the
// message in the channel chosen in the panel (or with /post-useful-links) and then edits it in
// place, without pings, unless a new message with a ping is chosen (in the panel on each change, or
// as a setting for list changes from a new timetable): Discord never notifies for edits, so a ping
// needs a new message. Corrections made in the panel are kept across checks.

const { EmbedBuilder } = require("discord.js");
const directory = require("./teacherDirectory");
const texts = require("./texts");
const { renderTemplate, PLACEHOLDERS: ROLE_PLACEHOLDERS } = require("./verifyTemplate");
const DEFAULT_TEMPLATE = require("./usefulLinksTemplate");
const colors = require("./colors");

const TICK_MS = 5 * 60 * 1000; // how often to see whether a check is due
const MAX_LENGTH = 2000; // Discord's limit per message
const MAX_MESSAGES = 3;
const MIN_TEACHERS = 5; // fewer means the timetable is empty or broken: keep the list as it is
const HOME_PAGE = "https://cs.uowm.gr/el/";
const API_BASE = "https://uowm-companion-backend.vercel.app/api";
const UNKNOWN_MESSAGE = 10008;
const UNKNOWN_CHANNEL = 10003;

const LINK_PLACEHOLDERS = ["καθηγητές", "πρόγραμμα", "εξεταστική", "ημερολόγιο"];

let ready = null;
function ensureSchema(pool) {
    ready ??= (async () => {
        await pool.query(`CREATE TABLE IF NOT EXISTS link_teachers (
            teacher_key VARCHAR(100) NOT NULL,
            label VARCHAR(100) NOT NULL,
            name VARCHAR(150) NOT NULL DEFAULT '',
            email VARCHAR(120) NULL,
            status VARCHAR(12) NOT NULL,
            candidates TEXT NULL,
            courses TEXT NULL,
            manual TINYINT NOT NULL DEFAULT 0,
            active TINYINT NOT NULL DEFAULT 1,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (teacher_key)
        )`);
        await pool.query(`CREATE TABLE IF NOT EXISTS link_state (
            state_key VARCHAR(50) NOT NULL,
            state_value TEXT NOT NULL,
            PRIMARY KEY (state_key)
        )`);
    })().catch((err) => { ready = null; throw err; });
    return ready;
}

async function getState(pool, key) {
    const rows = await pool.query("SELECT state_value FROM link_state WHERE state_key = ?", [key]);
    return rows[0]?.state_value ?? null;
}

async function setState(pool, key, value) {
    if (value === null) return pool.query("DELETE FROM link_state WHERE state_key = ?", [key]);
    return pool.query("INSERT INTO link_state (state_key, state_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)", [key, String(value)]);
}

const parseJson = (value, fallback) => { try { return value ? JSON.parse(value) : fallback; } catch { return fallback; } };

function toTeacher(r) {
    return {
        key: r.teacher_key, label: r.label, name: r.name || r.label, email: r.email || null, status: r.status,
        candidates: parseJson(r.candidates, []), courses: parseJson(r.courses, []), manual: Boolean(Number(r.manual)), active: Boolean(Number(r.active)),
    };
}

async function listTeachers(pool) {
    await ensureSchema(pool);
    return (await pool.query("SELECT * FROM link_teachers")).map(toTeacher).sort((a, b) => a.name.localeCompare(b.name, "el"));
}

async function saveTeacher(pool, t) {
    await pool.query(
        `INSERT INTO link_teachers (teacher_key, label, name, email, status, candidates, courses, manual, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE label = VALUES(label), name = VALUES(name), email = VALUES(email), status = VALUES(status),
         candidates = VALUES(candidates), courses = VALUES(courses), manual = VALUES(manual), active = VALUES(active)`,
        [t.key, t.label, t.name, t.email, t.status, JSON.stringify(t.candidates || []), JSON.stringify(t.courses || []), t.manual ? 1 : 0, t.active ? 1 : 0],
    );
}

const emailOf = (local, domain) => `${local}@${domain}`;

// Brings the stored list in line with the timetable's teachers. Returns what changed. Nobody is
// looked up twice: a teacher already matched (or corrected in the panel) keeps their entry, also
// after a semester away. knownLocals: addresses we trust (e.g. the faculty list), to choose among
// several directory matches.
async function reconcile(pool, teachers, { search, knownLocals = [], domain = "uowm.gr" }) {
    const stored = new Map((await listTeachers(pool)).map((t) => [t.key, t]));
    const trusted = [...new Set([...knownLocals, ...[...stored.values()].map((t) => t.email?.split("@")[0]).filter(Boolean)])];
    const inTimetable = new Set(teachers.map((t) => t.key));
    const added = [];
    const kept = [];
    const removed = [];

    for (const t of teachers) {
        const before = stored.get(t.key);
        let entry;
        if (before && (before.manual || before.status === "ok")) {
            entry = { ...before, label: t.label, courses: t.courses, active: true };
        } else {
            const pick = directory.pickCandidate(t, await search(t.surname), trusted);
            entry = {
                key: t.key, label: t.label, courses: t.courses, active: true, manual: false, status: pick.status,
                name: directory.displayName(t, pick.person), email: pick.person ? emailOf(pick.person.local, domain) : null,
                candidates: pick.candidates.map((p) => ({ name: directory.displayName(t, p), email: emailOf(p.local, domain), department: p.department, role: p.role })),
            };
        }
        (before?.active ? kept : added).push(entry);
        await saveTeacher(pool, entry);
    }
    for (const t of stored.values()) {
        if (t.active && !inTimetable.has(t.key)) {
            removed.push(t);
            await saveTeacher(pool, { ...t, active: false });
        }
    }
    return { added, kept, removed };
}

// "Βάββα Μαρία - mvavva@uowm.gr" lines, alphabetical, a blank line between initials.
function teacherLines(teachers) {
    const shown = teachers.filter((t) => t.active && t.email).sort((a, b) => a.name.localeCompare(b.name, "el"));
    const lines = [];
    let letter = null;
    for (const t of shown) {
        const first = directory.fold(t.name)[0];
        if (letter !== null && first !== letter) lines.push("");
        letter = first;
        lines.push(`${t.name} - ${t.email}`);
    }
    return lines.join("\n");
}

const currentTemplate = () => texts.getText("useful_links") ?? DEFAULT_TEMPLATE;

async function documentLinks(pool) {
    return {
        "πρόγραμμα": (await getState(pool, "timetable_url")) || HOME_PAGE,
        "εξεταστική": (await getState(pool, "exams_url")) || HOME_PAGE,
        "ημερολόγιο": (await getState(pool, "calendar_url")) || HOME_PAGE,
    };
}

function renderText(template, teachers, links, env = process.env) {
    let text = renderTemplate(template, env);
    const values = { "καθηγητές": teacherLines(teachers), ...links };
    for (const [name, value] of Object.entries(values)) text = text.split(`{${name}}`).join(value);
    return text.replace(/\r\n/g, "\n").trim();
}

// Splits the text into messages of at most 2000 characters, at blank lines where possible.
function splitMessages(text, max = MAX_LENGTH) {
    const chunks = [];
    let current = "";
    const push = (piece, sep) => {
        if (!current) current = piece;
        else if (current.length + sep.length + piece.length <= max) current += sep + piece;
        else { chunks.push(current); current = piece; }
    };
    for (const paragraph of text.split(/\n{2,}/)) {
        if (paragraph.length <= max) { push(paragraph, "\n\n"); continue; }
        for (const line of paragraph.split("\n")) {
            for (let i = 0; i < line.length; i += max) push(line.slice(i, i + max), i ? "" : "\n");
        }
    }
    if (current) chunks.push(current);
    return chunks;
}

// Problems that should block saving a template from the panel.
function checkTemplate(template, teachers = [], links = {}) {
    const errors = [];
    if (!template.trim()) errors.push("Το μήνυμα είναι κενό.");
    if (!template.includes("{καθηγητές}")) errors.push("Λείπει το {καθηγητές}: εκεί μπαίνει η λίστα των διδασκόντων.");
    const known = new Set([...ROLE_PLACEHOLDERS.map(([name]) => name), ...LINK_PLACEHOLDERS]);
    for (const [, name] of template.matchAll(/\{([^{}\n]{1,40})\}/g)) {
        if (!known.has(name)) errors.push(`Άγνωστο πεδίο {${name}}. Διαθέσιμα: ${[...known].map((n) => `{${n}}`).join(", ")}.`);
    }
    const count = splitMessages(renderText(template, teachers, { "πρόγραμμα": HOME_PAGE, "εξεταστική": HOME_PAGE, "ημερολόγιο": HOME_PAGE, ...links })).length;
    if (count > MAX_MESSAGES) errors.push(`Το κείμενο χρειάζεται ${count} μηνύματα, το όριο είναι ${MAX_MESSAGES}.`);
    return errors;
}

// The mention for a ping target ("everyone" or a role id) and who it may notify.
function pingMention(target) {
    if (target === "everyone") return { text: "@everyone", allowedMentions: { parse: ["everyone"] } };
    if (/^\d{17,20}$/.test(target || "")) return { text: `<@&${target}>`, allowedMentions: { roles: [target] } };
    return null;
}

// The messages to post. ping: the target mentioned at the top, as when the message was posted with
// a ping; later edits keep the mention (an edit notifies no one).
async function currentMessages(pool, ping = "") {
    const text = renderText(currentTemplate(), await listTeachers(pool), await documentLinks(pool));
    const mention = pingMention(ping);
    return splitMessages(mention ? `${mention.text}\n\n${text}` : text);
}

// Where the message is: "channel:id1,id2" plus ":target" when it was posted with a ping.
async function location(pool) {
    await ensureSchema(pool);
    const value = await getState(pool, "message");
    if (!value) return null;
    const [channelId, ids, ping = ""] = value.split(":");
    return { channelId, messageIds: ids ? ids.split(",") : [], ping };
}

// Posts the message in the channel, remembers it and deletes the previous one. With ping, it
// mentions the ping target chosen in the panel (if there is one); only that target is notified,
// never the roles written in the text.
async function post(client, pool, channel, { ping = false } = {}) {
    const previous = await location(pool);
    const target = ping ? (await getSettings(pool)).ping : "";
    const mention = pingMention(target);
    const ids = [];
    for (const [i, content] of (await currentMessages(pool, mention ? target : "")).entries()) {
        const allowedMentions = i === 0 && mention ? mention.allowedMentions : { parse: [] };
        ids.push((await channel.send({ content, allowedMentions })).id);
    }
    await setState(pool, "message", `${channel.id}:${ids.join(",")}${mention ? `:${target}` : ""}`);
    if (previous) await deleteMessages(client, previous);
    return ids;
}

async function deleteMessages(client, where) {
    try {
        const channel = await client.channels.fetch(where.channelId);
        for (const id of where.messageIds) await (await channel.messages.fetch(id)).delete().catch(() => {});
    } catch {
        // Already gone.
    }
}

// Brings the posted message up to date: edits it (no ping), or with ping posts it again with the
// ping in the same channel and deletes the old one. If the number of messages changed, it is posted
// again too. Returns true when something changed.
async function sync(client, pool, { ping = false } = {}) {
    const where = await location(pool);
    if (!where) return false;
    try {
        const channel = await client.channels.fetch(where.channelId);
        if (ping && (await getSettings(pool)).ping) {
            await post(client, pool, channel, { ping: true });
            return true;
        }
        const wanted = await currentMessages(pool, where.ping);
        if (wanted.length !== where.messageIds.length) {
            await post(client, pool, channel); // posted again silently, without the mention
            return true;
        }
        let changed = false;
        for (let i = 0; i < wanted.length; i++) {
            const message = await channel.messages.fetch(where.messageIds[i]);
            if (message.content !== wanted[i]) {
                await message.edit({ content: wanted[i], allowedMentions: { parse: [] } });
                changed = true;
            }
        }
        return changed;
    } catch (err) {
        if (err.code === UNKNOWN_MESSAGE || err.code === UNKNOWN_CHANNEL) {
            console.log("Useful links message was deleted, no longer updating it.");
            await setState(pool, "message", null);
            return false;
        }
        throw err;
    }
}

const bullet = (list, fmt) => list.map((t) => `• ${fmt(t)}`).join("\n").slice(0, 1000);
const needsAttention = (t) => t.active && !t.manual && t.status !== "ok";

// The admin log report of a timetable change.
function reportEmbed({ added, kept, removed }, timetableUrl) {
    const embed = new EmbedBuilder().setColor(colors.blue).setTitle("Νέο πρόγραμμα μαθημάτων: λίστα καθηγητών")
        .setDescription(`${timetableUrl ? `[Πρόγραμμα](${timetableUrl}) · ` : ""}Παραμένουν ${kept.length}, νέοι ${added.length}, αφαιρέθηκαν ${removed.length}.`);
    if (added.length) embed.addFields({ name: "Νέοι", value: bullet(added, (t) => `${t.name} - ${t.email || "⚠️ χωρίς email"}`) });
    if (removed.length) embed.addFields({ name: "Αφαιρέθηκαν", value: bullet(removed, (t) => `${t.name}${t.email ? ` - ${t.email}` : ""}`) });
    const attention = [...added, ...kept].filter(needsAttention);
    if (attention.length) {
        embed.setColor(colors.orange).addFields({
            name: "Θέλουν έλεγχο (πίνακας > Χρήσιμα links)",
            value: bullet(attention, (t) => `${t.label}: ${t.status === "ambiguous" ? `${t.candidates.length} πιθανοί στο ds.uowm.gr` : "δεν βρέθηκε στο ds.uowm.gr"}`),
        });
    }
    return embed;
}

async function fetchJson(url, fetchImpl) {
    const res = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    return res.json();
}

// Settings from the panel, kept in link_state.
const SETTINGS = {
    auto: { default: "1" }, // check the timetable and update the list on its own
    report: { default: "1" }, // write what changed to the admin log
    interval_hours: { default: "3", min: 1, max: 168 },
    api_base: { default: API_BASE },
    dept: { default: "cs" },
    ping: { default: "" }, // who a message with ping notifies: "", "everyone" or a role id
    auto_ping: { default: "0" }, // a list change from a new timetable posts a new message with the ping
};

async function getSettings(pool) {
    await ensureSchema(pool);
    const s = {};
    for (const [key, def] of Object.entries(SETTINGS)) s[key] = (await getState(pool, `setting_${key}`)) ?? def.default;
    return {
        auto: s.auto === "1", report: s.report === "1", intervalHours: Number(s.interval_hours) || 3, apiBase: s.api_base.replace(/\/+$/, ""), dept: s.dept,
        ping: pingMention(s.ping) ? s.ping : "", autoPing: s.auto_ping === "1",
    };
}

// Checks and stores the settings from the panel form. Returns the errors, if any.
async function saveSettings(pool, input) {
    const errors = [];
    const hours = Number(input.intervalHours);
    if (!Number.isInteger(hours) || hours < SETTINGS.interval_hours.min || hours > SETTINGS.interval_hours.max) errors.push(`Ο έλεγχος γίνεται κάθε 1 έως ${SETTINGS.interval_hours.max} ώρες.`);
    const apiBase = String(input.apiBase || "").trim().replace(/\/+$/, "");
    if (!/^https:\/\/[^\s/]+(\/\S*)?$/.test(apiBase) || apiBase.length > 300) errors.push("Η διεύθυνση του API πρέπει να είναι https://...");
    const dept = String(input.dept || "").trim();
    if (!/^[a-z0-9_-]{1,20}$/i.test(dept)) errors.push("Ο κωδικός τμήματος έχει μόνο λατινικά γράμματα και αριθμούς (π.χ. cs).");
    const ping = String(input.ping || "");
    if (ping && !pingMention(ping)) errors.push("Άγνωστος ρόλος για το ping.");
    if (errors.length) return errors;
    await ensureSchema(pool);
    await setState(pool, "setting_auto", input.auto ? "1" : "0");
    await setState(pool, "setting_report", input.report ? "1" : "0");
    await setState(pool, "setting_interval_hours", String(hours));
    await setState(pool, "setting_api_base", apiBase);
    await setState(pool, "setting_dept", dept);
    await setState(pool, "setting_ping", ping);
    await setState(pool, "setting_auto_ping", input.autoPing ? "1" : "0");
    return [];
}

// One check: reads the timetable (and the exam and calendar documents), updates the teachers when
// the timetable changed (or always with force), and updates the message. deps are for tests.
async function check(client, pool, { force = false, log = null, fetchImpl = fetch, knownLocals = [], domain = process.env.EMAIL_DOMAIN || "uowm.gr" } = {}) {
    await ensureSchema(pool);
    const settings = await getSettings(pool);
    const api = (kind) => `${settings.apiBase}/${kind}?dept=${encodeURIComponent(settings.dept)}`;
    const timetable = await directory.fetchTimetable(api("timetable"), fetchImpl);
    const teachers = directory.timetableTeachers(timetable);
    await setState(pool, "checked_at", new Date().toISOString());
    if (!settings.report) log = null;

    // The exam schedule and the calendar are optional: when they fail, the last known links stay.
    const exams = await fetchJson(api("exams"), fetchImpl).catch(() => null);
    const calendar = await fetchJson(api("calendar"), fetchImpl).catch(() => null);
    const docs = [
        ["timetable_url", timetable?.document?.url],
        ["exams_url", exams?.document?.url],
        ["calendar_url", calendar?.source?.url],
    ];
    for (const [key, url] of docs) if (typeof url === "string" && /^https:\/\//.test(url)) await setState(pool, key, url);

    let result = { changed: false, teachers: teachers.length };
    let ping = false;
    if (timetable?.available === false || teachers.length < MIN_TEACHERS) {
        result.skipped = `Το πρόγραμμα έχει ${teachers.length} διδάσκοντες, η λίστα μένει όπως είναι.`;
    } else {
        const fingerprint = directory.timetableFingerprint(timetable, teachers);
        if (force || fingerprint !== (await getState(pool, "fingerprint"))) {
            const diff = await reconcile(pool, teachers, { search: (s) => directory.searchDirectory(s, fetchImpl), knownLocals, domain });
            await setState(pool, "fingerprint", fingerprint);
            result = { ...result, changed: true, ...diff };
            // Only a real change of the list pings, never a check that found the same teachers.
            ping = settings.autoPing && Boolean(diff.added.some((t) => t.email) || diff.removed.some((t) => t.email));
            if (log && (diff.added.length || diff.removed.length || [...diff.added, ...diff.kept].some(needsAttention))) {
                await log(reportEmbed(diff, timetable?.document?.url));
            }
        }
    }
    if (client) result.messageUpdated = await sync(client, pool, { ping });
    return result;
}

// A correction from the panel: name and/or email, kept from now on. Clearing it (null) looks the
// teacher up again at the next check.
async function setOverride(pool, key, override) {
    const t = (await listTeachers(pool)).find((x) => x.key === key);
    if (!t) return null;
    const updated = override
        ? { ...t, name: override.name || t.name, email: override.email, manual: true, status: override.email ? "ok" : t.status }
        : { ...t, manual: false, status: "pending" };
    await saveTeacher(pool, updated);
    if (!override) await setState(pool, "fingerprint", null); // look up again at the next check
    return updated;
}

// The options of a real check: reports go to the admin log, and the addresses on the faculty list
// (data/faculty-emails.txt) help choose among several directory matches.
async function liveOptions(client) {
    const path = require("path");
    const { readFacultyFile, parseFacultyEntries } = require("../panel/facultyFile");
    const domain = (process.env.EMAIL_DOMAIN || "uowm.gr").toLowerCase();
    const file = path.resolve(process.env.FACULTY_EMAILS_FILE || "data/faculty-emails.txt");
    const knownLocals = parseFacultyEntries(await readFacultyFile(file).catch(() => ""), domain).map((e) => e.local);
    const { adminLog } = require("./adminLog");
    return { domain, knownLocals, log: (embed) => adminLog(client, embed) };
}

// True when automatic checks are on and the last one is older than the interval.
async function checkDue(pool, now = Date.now()) {
    const settings = await getSettings(pool);
    if (!settings.auto) return false;
    const last = Date.parse((await getState(pool, "checked_at")) || "") || 0;
    return now - last >= settings.intervalHours * 60 * 60 * 1000;
}

// Every few minutes, runs a check when one is due (the interval is set in the panel).
// options: an async function giving check()'s options, read again before every check.
function startChecking(client, pool, options = async () => ({})) {
    let running = false;
    const run = async () => {
        if (running) return;
        running = true;
        try {
            if (!(await checkDue(pool))) return;
            const result = await check(client, pool, await options());
            if (result.changed) console.log(`Useful links: ${result.added.length} new, ${result.removed.length} removed, ${result.kept.length} kept.`);
            if (result.skipped) console.log(`Useful links: ${result.skipped}`);
        } catch (err) {
            console.error(`Useful links check failed: ${err.message}`);
        } finally {
            running = false;
        }
    };
    run();
    const timer = setInterval(run, TICK_MS);
    timer.unref?.();
    return timer;
}

// Takes the message down; the list keeps being kept up to date for when it is posted again.
async function unpublish(client, pool) {
    const where = await location(pool);
    if (!where) return false;
    await deleteMessages(client, where);
    await setState(pool, "message", null);
    return true;
}

module.exports = {
    ensureSchema, getState, setState, listTeachers, saveTeacher, reconcile, teacherLines, renderText, splitMessages, checkTemplate,
    currentTemplate, currentMessages, documentLinks, location, post, unpublish, sync, check, checkDue, getSettings, saveSettings,
    setOverride, startChecking, liveOptions, reportEmbed,
    pingMention, DEFAULT_TEMPLATE, LINK_PLACEHOLDERS, MAX_MESSAGES,
};
