const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "useful-links-"));
process.env.FACULTY_EMAILS_FILE = path.join(tmp, "faculty-emails.txt");
process.env.EMAIL_DOMAIN = "uowm.gr";
process.env.ADMIN_ROLE_ID = "r-admin";
process.env.MODERATOR_ROLE_ID = "r-mod";
fs.writeFileSync(process.env.FACULTY_EMAILS_FILE, "ddimitriadis@uowm.gr # Δημητριάδης Δημήτριος\n");

const dir = require("../src/lib/teacherDirectory");
const links = require("../src/lib/usefulLinks");
const texts = require("../src/lib/texts");

// A results table as ds.uowm.gr sends it: rows without an opening <tr>, and a decoy span in the address.
const row = (name, local, dept = "", role = "Μέλος ΔΕΠ") =>
    `<td>${name}<br/><a href=''>${dept}</a><br/><small>${role}</small></td><td><div class='email2'>${local}@<span>uowm.</span><span>example.</span>gr</div></td><td></td><td><a href=''></a></td></tr>`;
const page = (...rows) => `<html><table><thead><tr><th></th></tr></thead><tbody>${rows.join("")}</tbody></table></html>`;

const DIRECTORY = {
    "Βέργαδος": page(row("ΔΗΜΗΤΡΙΟΣ ΒΕΡΓΑΔΟΣ", "aff00248", "", "Εξωτερικός συνεργάτης"), row("ΔΗΜΗΤΡΙΟΣ ΒΕΡΓΑΔΟΣ / DIMITRIOS VERGADOS", "dvergados", "Τμήμα Πληροφορικής")),
    "Χυτήρης": page(row("ΧΡΗΣΤΟΣ ΧΥΤΗΡΗΣ", "chchytiris", "Τμήμα Πληροφορικής")),
    "Δημητριάδης": page(row("ΔΗΜΗΤΡΙΟΣ ΔΗΜΗΤΡΙΑΔΗΣ", "aff02692"), row("ΔΗΜΗΤΡΙΟΣ ΔΗΜΗΤΡΙΑΔΗΣ", "ddimitriadis"), row("ΓΕΩΡΓΙΟΣ ΔΗΜΗΤΡΙΑΔΗΣ", "gdimitriadis")),
    "Αθανασιάδης": page(row("ΑΘΑΝΑΣΙΟΣ ΑΘΑΝΑΣΙΑΔΗΣ", "aff00856"), row("ΑΝΑΣΤΑΣΙΟΣ ΑΘΑΝΑΣΙΑΔΗΣ", "aff01723")),
    "Νικολάου": page(row("ΑΝΑΣΤΑΣΙΟΣ ΠΑΠΑΝΙΚΟΛΑΟΥ", "apapanikolaou"), row("ΣΠΥΡΙΔΩΝ ΝΙΚΟΛΑΟΥ", "snikolaou", "Τμήμα Πληροφορικής")),
    "Πέλλας": page(row("ΝΙΚΟΛΑΟΣ ΠΕΛΛΑΣ", "aff00192"), row("ΣΠΥΡΙΔΩΝ ΜΠΕΛΛΑΣ", "aff00258")),
    "Κατσικάς": page(),
    "Φωτιάδης": page(row("ΔΗΜΗΤΡΙΟΣ ΦΩΤΙΑΔΗΣ", "dfotiadis", "Τμήμα Πληροφορικής")),
};

let timetable;
const classes = (...teachers) => teachers.map((teacher, i) => ({ course: `Μάθημα ${i}`, teacher }));
const searches = [];
const fakeFetch = async (url, options = {}) => {
    if (String(url).startsWith(dir.DIRECTORY_URL)) {
        const s = new URLSearchParams(options.body).get("s");
        searches.push(s);
        return { ok: true, status: 200, text: async () => DIRECTORY[s] ?? page() };
    }
    if (String(url).includes("/timetable")) return { ok: true, status: 200, json: async () => timetable };
    if (String(url).includes("/exams")) return { ok: true, status: 200, json: async () => ({ document: null }) };
    if (String(url).includes("/calendar")) return { ok: true, status: 200, json: async () => ({ source: { url: "https://cs.uowm.gr/docs/calendar.pdf", label: "Ακαδημαϊκό ημερολόγιο" } }) };
    throw new Error(`unexpected fetch ${url}`);
};

// In-memory tables.
const teachersTable = new Map();
const state = new Map();
const textsTable = new Map();
const pool = {
    query: async (sql, p = []) => {
        if (sql.startsWith("CREATE TABLE")) return [];
        if (sql.startsWith("SELECT * FROM link_teachers")) return [...teachersTable.values()].map((r) => ({ ...r }));
        if (sql.startsWith("INSERT INTO link_teachers")) {
            const cols = ["teacher_key", "label", "name", "email", "status", "candidates", "courses", "manual", "active"];
            teachersTable.set(p[0], Object.fromEntries(cols.map((c, i) => [c, p[i]])));
            return [];
        }
        if (sql.startsWith("SELECT state_value")) return state.has(p[0]) ? [{ state_value: state.get(p[0]) }] : [];
        if (sql.startsWith("INSERT INTO link_state")) { state.set(p[0], p[1]); return []; }
        if (sql.startsWith("DELETE FROM link_state")) { state.delete(p[0]); return []; }
        if (sql.startsWith("SELECT text_key")) return [...textsTable].map(([k, v]) => ({ text_key: k, content: v }));
        if (sql.startsWith("INSERT INTO texts")) { textsTable.set(p[0], p[1]); return []; }
        if (sql.startsWith("DELETE FROM texts")) { textsTable.delete(p[0]); return []; }
        return [];
    },
};

// A Discord channel that keeps its messages.
const messages = new Map();
const sentMentions = [];
let nextId = 1;
const channel = {
    id: "c-links", name: "χρήσιμα-links", type: 0, rawPosition: 1, parent: null, permissionsFor: () => ({ has: () => true }),
    send: async ({ content, allowedMentions }) => { const id = `m${nextId++}`; messages.set(id, content); sentMentions.push(allowedMentions); return { id }; },
    messages: { fetch: async (id) => {
        if (!messages.has(id)) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        return { id, content: messages.get(id), edit: async ({ content }) => messages.set(id, content), delete: async () => messages.delete(id) };
    } },
};
const client = { channels: { fetch: async () => channel } };

const options = (extra = {}) => ({ fetchImpl: fakeFetch, domain: "uowm.gr", knownLocals: ["ddimitriadis"], ...extra });

test("teachers are split, deduplicated and keyed without accents", () => {
    assert.deepEqual(dir.splitTeachers("Δ. Βέργαδος – Χ.Χυτήρης"), [{ initial: "Δ", surname: "Βέργαδος" }, { initial: "Χ", surname: "Χυτήρης" }]);
    assert.deepEqual(dir.splitTeachers("Α. Παπαδόπουλος, Β. Γεωργίου"), [{ initial: "Α", surname: "Παπαδόπουλος" }, { initial: "Β", surname: "Γεωργίου" }]);
    const list = dir.timetableTeachers({ classes: classes("Δ. Βέργαδος", "Δ. Βέργαδος – Χ.Χυτήρης", "", "Ν. Πέλλας") });
    assert.deepEqual(list.map((t) => t.label), ["Δ. Βέργαδος", "Ν. Πέλλας", "Χ. Χυτήρης"]);
    assert.equal(list[0].key, "Δ|ΒΕΡΓΑΔΟΣ");
    assert.deepEqual(list[0].courses, ["Μάθημα 0", "Μάθημα 1"]);
});

test("the directory table is parsed and the decoy in the address is ignored", () => {
    const people = dir.parseDirectoryHtml(DIRECTORY["Βέργαδος"]);
    assert.deepEqual(people[1], { fullName: "ΔΗΜΗΤΡΙΟΣ ΒΕΡΓΑΔΟΣ", department: "Τμήμα Πληροφορικής", role: "Μέλος ΔΕΠ", local: "dvergados" });
    assert.deepEqual(dir.parseDirectoryHtml(page()), []);
});

test("matching: surname exactly, the initial, then the department, then known addresses", () => {
    const pick = (label, surname, known) => dir.pickCandidate({ initial: label, surname }, dir.parseDirectoryHtml(DIRECTORY[surname]), known);
    assert.equal(pick("Δ", "Βέργαδος").person.local, "dvergados"); // the department wins
    assert.equal(pick("Σ", "Νικολάου").person.local, "snikolaou"); // Παπανικολάου is not Νικολάου
    assert.equal(pick("Ν", "Πέλλας").person.local, "aff00192"); // Μπέλλας is not Πέλλας
    assert.equal(pick("Δ", "Δημητριάδης").status, "ambiguous");
    assert.equal(pick("Δ", "Δημητριάδης", ["ddimitriadis"]).person.local, "ddimitriadis");
    assert.equal(pick("Α", "Αθανασιάδης").status, "ambiguous");
    assert.equal(pick("Α", "Κατσικάς").status, "missing");
});

test("names: the timetable's surname with the directory's first name, accented", () => {
    assert.equal(dir.displayName({ surname: "Πέλλας" }, { fullName: "ΝΙΚΟΛΑΟΣ ΠΕΛΛΑΣ" }), "Πέλλας Νικόλαος");
    assert.equal(dir.displayName({ surname: "Ρέκκας" }, { fullName: "ΒΑΣΙΛΕΙΟΣ-ΠΑΝΑΓΙΩΤΗΣ ΡΕΚΚΑΣ" }), "Ρέκκας Βασίλειος-Παναγιώτης");
    assert.equal(dir.givenName("ΚΛΕΟΜΕΝΗΣ"), "Κλεομενης"); // unknown name: title case only
});

test("long text is split into messages at blank lines", () => {
    const parts = links.splitMessages(`${"α".repeat(1500)}\n\n${"β".repeat(1000)}\n\n${"γ".repeat(100)}`);
    assert.equal(parts.length, 2);
    assert.ok(parts.every((p) => p.length <= 2000));
    assert.equal(parts[1], `${"β".repeat(1000)}\n\n${"γ".repeat(100)}`);
});

before(async () => { await texts.loadTexts(pool); });

test("a new timetable adds the new teachers, keeps the rest and removes the ones gone", async () => {
    timetable = { available: true, document: { url: "https://cs.uowm.gr/docs/t1.pdf" }, classes: classes("Δ. Βέργαδος – Χ.Χυτήρης", "Δ. Δημητριάδης", "Σ. Νικολάου", "Α. Αθανασιάδης", "Α. Κατσικάς", "Δ. Φωτιάδης") };
    const reports = [];
    const first = await links.check(null, pool, options({ log: async (e) => reports.push(e) }));
    assert.equal(first.added.length, 7);
    assert.equal(reports.length, 1);
    const fields = reports[0].toJSON().fields.map((f) => f.name);
    assert.ok(fields.some((n) => n.startsWith("Θέλουν έλεγχο")));

    await links.post(client, pool, channel);
    const text = [...messages.values()].join("\n\n");
    assert.match(text, /Βέργαδος Δημήτριος - dvergados@uowm\.gr\n\nΔημητριάδης Δημήτριος - ddimitriadis@uowm\.gr/);
    assert.doesNotMatch(text, /Αθανασιάδης|Κατσικάς/); // no email yet: not shown
    assert.match(text, /<@&r-admin>/);
    assert.match(text, /\(<https:\/\/cs\.uowm\.gr\/docs\/t1\.pdf>\)/);
    assert.match(text, /\(<https:\/\/cs\.uowm\.gr\/docs\/calendar\.pdf>\)/);
    assert.match(text, /\(<https:\/\/cs\.uowm\.gr\/el\/>\) \(Ανανεώνεται λίγο/); // no exam schedule yet

    // Nothing changed: no lookups, no report.
    searches.length = 0;
    const same = await links.check(client, pool, options({ log: async (e) => reports.push(e) }));
    assert.equal(same.changed, false);
    assert.equal(searches.length, 0);
    assert.equal(reports.length, 1);

    // An admin picks the right Αθανασιάδης; it stays picked.
    await links.setOverride(pool, "Α|ΑΘΑΝΑΣΙΑΔΗΣ", { name: "Αθανασιάδης Αναστάσιος", email: "aff01723@uowm.gr" });

    // Next semester: Φωτιάδης and Νικολάου leave, Πέλλας comes.
    timetable = { available: true, document: { url: "https://cs.uowm.gr/docs/t2.pdf" }, classes: classes("Δ. Βέργαδος – Χ.Χυτήρης", "Δ. Δημητριάδης", "Α. Αθανασιάδης", "Α. Κατσικάς", "Ν. Πέλλας") };
    searches.length = 0;
    const next = await links.check(client, pool, options({ log: async (e) => reports.push(e) }));
    assert.deepEqual(next.added.map((t) => t.label), ["Ν. Πέλλας"]);
    assert.deepEqual(next.removed.map((t) => t.label).sort(), ["Δ. Φωτιάδης", "Σ. Νικολάου"]);
    assert.equal(next.kept.length, 5);
    assert.deepEqual(searches.sort(), ["Κατσικάς", "Πέλλας"]); // only the new and the still unknown
    assert.equal(next.messageUpdated, true);

    const after = [...messages.values()].join("\n\n");
    assert.match(after, /Αθανασιάδης Αναστάσιος - aff01723@uowm\.gr/);
    assert.match(after, /Πέλλας Νικόλαος - aff00192@uowm\.gr/);
    assert.doesNotMatch(after, /Φωτιάδης|snikolaou/);
    assert.match(after, /docs\/t2\.pdf/);
});

test("an empty or broken timetable leaves the list alone", async () => {
    const before = [...teachersTable.values()].filter((r) => r.active).length;
    timetable = { available: true, document: null, classes: classes("Α. Κάποιος") };
    const result = await links.check(client, pool, options());
    assert.ok(result.skipped);
    assert.equal([...teachersTable.values()].filter((r) => r.active).length, before);
});

test("template checks: the list placeholder is required, unknown ones are refused", () => {
    assert.deepEqual(links.checkTemplate("Λίστα:\n{καθηγητές}\n[Πρόγραμμα](<{πρόγραμμα}>) {Admin}"), []);
    assert.match(links.checkTemplate("χωρίς λίστα").join(" "), /\{καθηγητές\}/);
    assert.match(links.checkTemplate("{καθηγητές} {κάτι}").join(" "), /Άγνωστο πεδίο \{κάτι\}/);
    assert.match(links.checkTemplate(`{καθηγητές}\n\n${"x".repeat(1990)}\n\n${"y".repeat(1990)}\n\n${"z".repeat(1990)}\n\n${"w".repeat(1990)}`).join(" "), /μηνύματα/);
});

test("a deleted message stops the updates instead of failing every time", async () => {
    messages.clear();
    timetable = { available: true, document: { url: "https://cs.uowm.gr/docs/t3.pdf" }, classes: classes("Δ. Βέργαδος – Χ.Χυτήρης", "Δ. Δημητριάδης", "Α. Αθανασιάδης", "Α. Κατσικάς", "Ν. Πέλλας") };
    const result = await links.check(client, pool, options());
    assert.equal(result.messageUpdated, false);
    assert.equal(await links.location(pool), null);
});

// The panel page.
const { createHandler } = require("../src/panel/server");
const session = require("../src/panel/session");

const STUDENTS = "123456789012345678";
const roles = new Map([["r-admin", { id: "r-admin", name: "Admin" }], ["r-mod", { id: "r-mod", name: "Moderator" }], [STUDENTS, { id: STUDENTS, name: "Φοιτητής" }]]);
const channels = new Map([["c-links", channel]]);
const ADMIN = "111111111111111111";
const guild = {
    id: "g", ownerId: "0",
    roles: { cache: roles, fetch: async () => roles },
    channels: { cache: channels, fetch: async () => channels },
    members: { fetch: async () => ({ id: ADMIN, guild: { ownerId: "0" }, permissions: { has: () => false }, roles: { cache: new Set(["r-admin"]) }, user: { id: ADMIN, username: "a", globalName: "A", avatar: null, tag: "a" } }) },
};
const panelClient = { guilds: { fetch: async () => guild }, channels: { fetch: async (id) => { if (id === "c-links") return channel; throw new Error("no log"); } } };
const config = { baseUrl: "https://panel.example.com", clientId: "1", clientSecret: "s", sessionSecret: "z".repeat(40), guildId: "g" };
const cookie = `${session.SESSION_COOKIE}=${session.sign(config.sessionSecret, { uid: ADMIN, csrf: "tok", exp: Date.now() + 3600e3 })}`;
let server;
let base;
const panelReady = new Promise((resolve) => {
    server = http.createServer(createHandler({ client: panelClient, pool, config }));
    server.listen(0, "127.0.0.1", () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); });
});
after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
const postForm = (pathname, fields) => fetch(base + pathname, {
    method: "POST", redirect: "manual",
    headers: { cookie, origin: config.baseUrl, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: "tok", ...fields }),
});

test("panel: the list, picking a match, fixing an email and the text", async () => {
    await panelReady;
    await links.post(client, pool, channel);
    const html = await (await fetch(`${base}/useful-links`, { headers: { cookie } })).text();
    assert.match(html, /Χρήσιμα links/);
    assert.match(html, /Βέργαδος Δημήτριος/);
    assert.match(html, /#χρήσιμα-links/);
    assert.match(html, /δεν βρέθηκε/); // Κατσικάς

    // Κατσικάς: email typed by hand.
    let res = await postForm("/useful-links/teacher", { key: "Α|ΚΑΤΣΙΚΑΣ", action: "save", name: "Κατσικάς Α.", email: "akatsikas" });
    assert.equal(res.status, 303);
    assert.match([...messages.values()].join("\n"), /Κατσικάς Α\. - akatsikas@uowm\.gr/);

    res = await postForm("/useful-links/teacher", { key: "Α|ΚΑΤΣΙΚΑΣ", action: "save", name: "Κ", email: "someone@gmail.com" });
    assert.equal(res.status, 400);

    // The text: a bad one is refused, a good one is saved and posted.
    res = await postForm("/useful-links/text", { action: "save", template: "χωρίς λίστα" });
    assert.equal(res.status, 400);
    res = await postForm("/useful-links/text", { action: "save", template: "**Email καθηγητών**\n\n{καθηγητές}" });
    assert.equal(res.status, 303);
    assert.match([...messages.values()][0], /^\*\*Email καθηγητών\*\*\n\nΑθανασιάδης Αναστάσιος/);

    const preview = await (await postForm("/useful-links/preview", { template: "{καθηγητές}" })).json();
    assert.match(preview.html, /dvergados@uowm\.gr/);
});

test("settings: checked, stored, and they decide when a check is due", async () => {
    assert.match((await links.saveSettings(pool, { auto: true, report: true, intervalHours: "0", apiBase: "http://x", dept: "c s" })).join(" "), /ώρες.*https.*λατινικά/);
    assert.deepEqual(await links.saveSettings(pool, { auto: true, report: false, intervalHours: "6", apiBase: "https://api.example.com/api/", dept: "cs" }), []);
    const s = await links.getSettings(pool);
    assert.deepEqual(s, { auto: true, report: false, intervalHours: 6, apiBase: "https://api.example.com/api", dept: "cs", ping: "", autoPing: false });
    state.set("checked_at", new Date(Date.now() - 5 * 3600e3).toISOString());
    assert.equal(await links.checkDue(pool), false);
    assert.equal(await links.checkDue(pool, Date.now() + 2 * 3600e3), true);
    await links.saveSettings(pool, { auto: false, report: true, intervalHours: "6", apiBase: "https://api.example.com/api", dept: "cs" });
    assert.equal(await links.checkDue(pool, Date.now() + 99 * 3600e3), false);
});

test("panel: the bot posts the message in the chosen channel, moves it and takes it down", async () => {
    await panelReady;
    await links.unpublish(client, pool);
    messages.clear();
    let res = await postForm("/useful-links/publish", { action: "publish", channelId: "nope" });
    assert.equal(res.status, 400);
    res = await postForm("/useful-links/publish", { action: "publish", channelId: "c-links" });
    assert.equal(res.status, 303);
    assert.equal(messages.size, 1);
    assert.deepEqual((await links.location(pool)).channelId, "c-links");
    const html = await (await fetch(`${base}/useful-links`, { headers: { cookie } })).text();
    assert.match(html, /Δημοσιευμένο στο #χρήσιμα-links/);
    assert.match(html, /<option value="c-links" selected>/);

    res = await postForm("/useful-links/publish", { action: "unpublish" });
    assert.equal(res.status, 303);
    assert.equal(messages.size, 0);
    assert.equal(await links.location(pool), null);

    res = await postForm("/useful-links/settings", { auto: "1", intervalHours: "12", apiBase: "https://uowm-companion-backend.vercel.app/api", dept: "cs" });
    assert.equal(res.status, 303);
    assert.deepEqual(await links.getSettings(pool), { auto: true, report: false, intervalHours: 12, apiBase: "https://uowm-companion-backend.vercel.app/api", dept: "cs", ping: "", autoPing: false });
    res = await postForm("/useful-links/settings", { intervalHours: "500", apiBase: "x", dept: "cs" });
    assert.equal(res.status, 400);
});

test("ping: only on a new message, only the chosen target, and the mention stays through edits", async () => {
    await panelReady;
    await links.unpublish(client, pool);
    messages.clear();
    sentMentions.length = 0;
    await links.saveSettings(pool, { auto: true, report: true, intervalHours: "3", apiBase: "https://uowm-companion-backend.vercel.app/api", dept: "cs", ping: STUDENTS, autoPing: true });

    // Posted without ping: no mention, nobody notified (the {Admin} in the text never pings).
    await links.post(client, pool, channel);
    assert.doesNotMatch([...messages.values()][0], /123456789012345678/);
    assert.ok(sentMentions.every((m) => JSON.stringify(m) === JSON.stringify({ parse: [] })));

    // With ping: a new message mentions the role, the old one is gone.
    sentMentions.length = 0;
    assert.equal(await links.sync(client, pool, { ping: true }), true);
    const first = [...messages.values()][0];
    assert.match(first, /^<@&123456789012345678>\n\n\*\*Email/);
    assert.deepEqual(sentMentions[0], { roles: [STUDENTS] });
    assert.equal((await links.location(pool)).ping, STUDENTS);

    // A later edit keeps the mention in the text and notifies no one.
    const before = messages.size;
    await links.setOverride(pool, "Α|ΚΑΤΣΙΚΑΣ", { name: "Κατσικάς Αθανάσιος", email: "akatsikas@uowm.gr" });
    sentMentions.length = 0;
    await links.sync(client, pool);
    assert.equal(messages.size, before);
    assert.equal(sentMentions.length, 0);
    assert.match([...messages.values()][0], /^<@&123456789012345678>[\s\S]*Κατσικάς Αθανάσιος/);

    // A new timetable that changes the list pings (setting on); the same timetable again does not.
    timetable = { available: true, document: { url: "https://cs.uowm.gr/docs/t4.pdf" }, classes: classes("Δ. Βέργαδος – Χ.Χυτήρης", "Δ. Δημητριάδης", "Α. Αθανασιάδης", "Α. Κατσικάς", "Ν. Πέλλας", "Δ. Φωτιάδης") };
    sentMentions.length = 0;
    await links.check(client, pool, options());
    assert.deepEqual(sentMentions[0], { roles: [STUDENTS] });
    sentMentions.length = 0;
    await links.check(client, pool, options());
    assert.equal(sentMentions.length, 0);
});

test("panel: ping target and the edit-or-ping choice when saving the text", async () => {
    await panelReady;
    let res = await postForm("/useful-links/settings", { auto: "1", report: "1", intervalHours: "3", apiBase: "https://uowm-companion-backend.vercel.app/api", dept: "cs", ping: "999999999999999999" });
    assert.equal(res.status, 400); // no such role
    res = await postForm("/useful-links/settings", { auto: "1", report: "1", intervalHours: "3", apiBase: "https://uowm-companion-backend.vercel.app/api", dept: "cs", ping: STUDENTS, autoPing: "1" });
    assert.equal(res.status, 303);
    const html = await (await fetch(`${base}/useful-links`, { headers: { cookie } })).text();
    assert.match(html, /Νέο μήνυμα με ping σε @Φοιτητής/);
    assert.match(html, /Με ping σε @Φοιτητής/);

    const ids = (await links.location(pool)).messageIds;
    sentMentions.length = 0;
    res = await postForm("/useful-links/text", { action: "save", update: "edit", template: "**Email**\n\n{καθηγητές}\n\nτέλος" });
    assert.equal(res.status, 303);
    assert.equal(sentMentions.length, 0); // edited in place
    res = await postForm("/useful-links/text", { action: "save", update: "ping", template: "**Email**\n\n{καθηγητές}\n\nτέλος" });
    assert.equal(res.status, 303);
    assert.deepEqual(sentMentions[0], { roles: [STUDENTS] });
    assert.notDeepEqual((await links.location(pool)).messageIds, ids);
});
