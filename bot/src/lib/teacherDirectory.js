// Who teaches this semester and their university email: the teachers come from the timetable API
// of UoWM Companion ("Δ. Φωτιάδης"), the email from the university directory, ds.uowm.gr, whose
// search form answers a POST with an HTML table. Everything here is plain parsing and matching,
// apart from the two fetch calls.

const crypto = require("crypto");

const DEFAULT_TIMETABLE_URL = "https://uowm-companion-backend.vercel.app/api/timetable?dept=cs";
const DIRECTORY_URL = "https://ds.uowm.gr/?lang=el&action=search";
const DEPARTMENT = "Πληροφορικής"; // preferred when the directory has more than one match
const TIMEOUT_MS = 20 * 1000;

// Uppercase without accents, for comparing names: "Βέργαδος" and "ΒΕΡΓΑΔΟΣ" both give "ΒΕΡΓΑΔΟΣ".
const fold = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/\s+/g, " ").trim();

// "Δ. Βέργαδος – Χ.Χυτήρης" -> [{ initial: "Δ", surname: "Βέργαδος" }, { initial: "Χ", surname: "Χυτήρης" }]
function splitTeachers(value) {
    return String(value || "")
        .split(/\s*[–—,;/&+]\s*|\s+-\s+|\s+και\s+/)
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
            const m = part.match(/^([\p{L}]{1,3})\.\s*(\p{L}[\p{L}'’ -]*)$/u);
            return m ? { initial: m[1], surname: m[2].trim() } : { initial: "", surname: part };
        })
        .filter((t) => t.surname.length >= 3);
}

const teacherKey = (t) => `${fold(t.initial)}|${fold(t.surname)}`;
const teacherLabel = (t) => (t.initial ? `${t.initial}. ${t.surname}` : t.surname);

// The distinct teachers of the timetable's classes, with their courses.
function timetableTeachers(timetable) {
    const byKey = new Map();
    for (const c of timetable?.classes || []) {
        for (const t of splitTeachers(c.teacher)) {
            const key = teacherKey(t);
            if (!byKey.has(key)) byKey.set(key, { key, label: teacherLabel(t), initial: t.initial, surname: t.surname, courses: [] });
            const entry = byKey.get(key);
            if (c.course && !entry.courses.includes(c.course)) entry.courses.push(c.course);
        }
    }
    return [...byKey.values()].sort((a, b) => a.surname.localeCompare(b.surname, "el"));
}

// Changes when the timetable document or its teachers change.
function timetableFingerprint(timetable, teachers) {
    const text = [timetable?.document?.url || "", ...teachers.map((t) => t.key).sort()].join("\n");
    return crypto.createHash("sha1").update(text).digest("hex");
}

async function fetchWithTimeout(url, options = {}, fetchImpl = fetch) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        return await fetchImpl(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function fetchTimetable(url = DEFAULT_TIMETABLE_URL, fetchImpl = fetch) {
    const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, fetchImpl);
    if (!res.ok) throw new Error(`timetable API answered ${res.status}`);
    return res.json();
}

const decode = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
const stripTags = (s) => decode(String(s).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

// The results table of ds.uowm.gr -> [{ fullName, department, role, local }]. The page hides the
// address from scrapers with a decoy span (user@<span>uowm.</span><span>example.</span>gr), so
// only the part before @ is taken; the domain is always the university's.
function parseDirectoryHtml(html) {
    const body = (String(html).match(/<tbody>([\s\S]*?)<\/tbody>/i) || [])[1] || "";
    const people = [];
    for (const row of body.split(/<\/tr>/i)) {
        const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
        if (cells.length < 2) continue;
        const local = (stripTags(cells[1]).match(/([a-z0-9._-]+)\s*@/i) || [])[1];
        if (!local) continue;
        const parts = cells[0].split(/<br\s*\/?>/i);
        const fullName = stripTags(parts[0]).split(" / ")[0].trim();
        const role = stripTags((cells[0].match(/<small[^>]*>([\s\S]*?)<\/small>/i) || [])[1] || "");
        const department = parts.slice(1).map(stripTags).filter((p) => p && p !== role).join(", ");
        people.push({ fullName, department, role, local: local.toLowerCase() });
    }
    return people;
}

async function searchDirectory(surname, fetchImpl = fetch) {
    const res = await fetchWithTimeout(DIRECTORY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ s: surname }).toString(),
    }, fetchImpl);
    if (!res.ok) throw new Error(`ds.uowm.gr answered ${res.status}`);
    return parseDirectoryHtml(await res.text());
}

// The directory writes "ΒΑΣΙΛΕΙΟΣ-ΠΑΝΑΓΙΩΤΗΣ ΡΕΚΚΑΣ": first names, then the surname.
function splitFullName(fullName) {
    const words = String(fullName).trim().split(/\s+/);
    return { given: words.slice(0, -1).join(" "), surname: words[words.length - 1] || "" };
}

// The directory entries that can be this teacher: same surname and a first name starting with the
// initial.
function candidatesFor(teacher, people) {
    return people.filter((p) => {
        const { given, surname } = splitFullName(p.fullName);
        return fold(surname) === fold(teacher.surname) && (!teacher.initial || fold(given).startsWith(fold(teacher.initial)));
    });
}

// One email for the teacher, or why not. Among several matches, someone of the department wins,
// then an address we already had for them.
function pickCandidate(teacher, people, knownLocals = []) {
    const candidates = candidatesFor(teacher, people);
    if (!candidates.length) return { status: "missing", candidates: [] };
    if (candidates.length === 1) return { status: "ok", person: candidates[0], candidates };
    const inDepartment = candidates.filter((p) => p.department.includes(DEPARTMENT));
    if (inDepartment.length === 1) return { status: "ok", person: inDepartment[0], candidates };
    const known = candidates.filter((p) => knownLocals.includes(p.local));
    if (known.length === 1) return { status: "ok", person: known[0], candidates };
    return { status: "ambiguous", candidates };
}

// The directory has names in capitals without accents. Common first names get their accent back;
// anything else is only changed to title case. A wrong one can be corrected in the panel.
const GIVEN_NAMES = [
    "Αγγελική", "Αθανάσιος", "Αθηνά", "Αικατερίνη", "Αλέξανδρος", "Αλεξάνδρα", "Αναστάσιος", "Αναστασία", "Ανδρέας", "Άννα",
    "Αντώνιος", "Απόστολος", "Αργύριος", "Αριστοτέλης", "Αρχόντω", "Αχιλλέας", "Βασίλειος", "Βασιλική", "Βαΐα", "Γεώργιος", "Γεωργία",
    "Γρηγόριος", "Δέσποινα", "Δημήτριος", "Διονύσιος", "Ελένη", "Ελισάβετ", "Εμμανουήλ", "Ευάγγελος", "Ευαγγελία", "Ευστάθιος",
    "Ευτυχία", "Ζαχαρούλα", "Ζωή", "Ηλίας", "Ηρακλής", "Θεόδωρος", "Θεοδώρα", "Θεοφύλακτος", "Θωμάς", "Ιάκωβος", "Ιορδάνης",
    "Ιωάννης", "Ιωάννα", "Καλλιόπη", "Κυριάκος", "Κυριακή", "Κωνσταντίνος", "Κωνσταντίνα", "Λάζαρος", "Λεωνίδας", "Μάριος", "Μαρία",
    "Μάρκος", "Ματθαίος", "Μιλτιάδης", "Μιχαήλ", "Νικόλαος", "Νίκη", "Ολυμπία", "Παναγιώτης", "Παναγιώτα", "Παρασκευάς", "Παρασκευή",
    "Παύλος", "Πέτρος", "Ρόδη", "Σοφία", "Σπυρίδων", "Σταύρος", "Στέφανος", "Στυλιανός", "Σωτήριος", "Σωτηρία", "Φίλιππος", "Φώτιος",
    "Φωτεινή", "Χαράλαμπος", "Χρήστος", "Χριστίνα", "Χρυσάνθη",
];
const ACCENTED = new Map(GIVEN_NAMES.map((n) => [fold(n), n]));
const titleCase = (word) => word.toLocaleLowerCase("el").replace(/σ(?=$|[^\p{L}])/gu, "ς").replace(/^\p{L}/u, (c) => c.toLocaleUpperCase("el"));
const givenName = (word) => ACCENTED.get(fold(word)) || titleCase(word);

// "Φωτιάδης Δημήτριος": the surname as the timetable writes it (it has the accents), then the first
// name(s) from the directory.
function displayName(teacher, person) {
    if (!person) return teacher.label;
    const given = splitFullName(person.fullName).given.split(/([-\s])/).map((w) => (/^[-\s]$/.test(w) || !w ? w : givenName(w))).join("");
    return `${teacher.surname} ${given}`.trim();
}

module.exports = {
    DEFAULT_TIMETABLE_URL, DIRECTORY_URL, fold, splitTeachers, teacherKey, teacherLabel, timetableTeachers, timetableFingerprint,
    fetchTimetable, parseDirectoryHtml, searchDirectory, candidatesFor, pickCandidate, displayName, givenName,
};
