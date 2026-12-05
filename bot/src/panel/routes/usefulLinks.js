// The #χρήσιμα-links message, all of it from the panel: where the bot posts it, the automatic
// check of the timetable (on/off, how often, the API), the teachers with their emails (corrections,
// picking among several directory matches, a check on demand) and the text around the list.

const pages = require("../pages");
const texts = require("../../lib/texts");
const links = require("../../lib/usefulLinks");
const { PLACEHOLDERS: ROLE_PLACEHOLDERS } = require("../../lib/verifyTemplate");
const { parseAddress } = require("../../lib/emailPolicy");
const { renderDiscord } = require("../discordPreview");
const { guildOptions } = require("../settingsForm");
const { PermissionFlagsBits: Perm } = require("discord.js");
const { SECURITY_HEADERS, send, redirect } = require("../http");

const DONE = {
    saved: "Αποθηκεύτηκε. Το μήνυμα ενημερώθηκε.",
    teacher: "Αποθηκεύτηκε. Το μήνυμα ενημερώθηκε.",
    auto: "Θα αναζητηθεί ξανά στο ds.uowm.gr στον επόμενο έλεγχο.",
    checked: "Ο έλεγχος ολοκληρώθηκε.",
    published: "Το bot δημοσίευσε το μήνυμα.",
    unpublished: "Το μήνυμα διαγράφηκε. Η λίστα συνεχίζει να ενημερώνεται για όταν δημοσιευτεί ξανά.",
    settings: "Οι ρυθμίσεις αποθηκεύτηκαν.",
};

module.exports = function usefulLinksRoutes(ctx) {
    const { client, pool, guild, withUser, names, checkedForm, logChange, formatWhen } = ctx;
    const domain = () => (process.env.EMAIL_DOMAIN || "uowm.gr").toLowerCase();

    async function render(res, who, { template = null, errors = [], done = null, previewed = false } = {}, status = 200) {
        const teachers = await links.listTeachers(pool);
        const docs = await links.documentLinks(pool);
        const current = template ?? links.currentTemplate();
        const text = links.renderText(current, teachers, docs);
        const n = await names();
        const where = await links.location(pool);
        const checkedAt = await links.getState(pool, "checked_at");
        const g = await guild();
        await g.channels.fetch();
        await g.roles.fetch();
        const placeholders = [
            ["καθηγητές", `η λίστα (${teachers.filter((t) => t.active && t.email).length} διδάσκοντες)`],
            ["πρόγραμμα", docs["πρόγραμμα"]], ["εξεταστική", docs["εξεταστική"]], ["ημερολόγιο", docs["ημερολόγιο"]],
            ...ROLE_PLACEHOLDERS.filter(([name]) => ["Admin", "Moderator"].includes(name)).map(([name, key]) => [name, process.env[key] ? `@${n.roles.get(process.env[key]) || name}` : "δεν έχει οριστεί"]),
        ];
        return send(res, status, pages.usefulLinksPage({
            user: who.user, csrf: who.csrf, teachers, template: current, previewHtml: renderDiscord(text, n), length: text.length,
            maxLength: 2000 * links.MAX_MESSAGES, fromPanel: texts.getText("useful_links") !== null, placeholders, errors, done, previewed,
            settings: await links.getSettings(pool), channels: guildOptions(g).channels, roles: guildOptions(g).roles,
            info: {
                channelId: where?.channelId ?? null,
                checkedAt: checkedAt ? formatWhen(new Date(checkedAt)) : null,
                timetableUrl: await links.getState(pool, "timetable_url"),
                where: where ? `#${n.channels.get(where.channelId) || where.channelId}` : null,
            },
        }));
    }

    // Why a message with ping cannot go out, or null.
    async function pingProblem() {
        const { ping } = await links.getSettings(pool);
        const g = await guild();
        if (ping === "everyone" && g.members.me && !g.members.me.permissions?.has(Perm.MentionEveryone)) return "Το bot χρειάζεται το permission Mention Everyone για ping σε όλους.";
        return null;
    }

    // Applies a change to the posted message; a failure is shown but does not undo the save.
    // ping: a new message that pings instead of an edit.
    async function syncMessage(ping = false) {
        try {
            await links.sync(client, pool, { ping });
            return null;
        } catch (err) {
            return `Αποθηκεύτηκε, αλλά το μήνυμα στο Discord δεν ενημερώθηκε: ${err.message}`;
        }
    }

    return {
        "GET /useful-links": async (req, res, ip, url) => withUser(req, res, (who) =>
            render(res, who, { done: DONE[url.searchParams.get("done")] ?? null })),

        "POST /useful-links/publish": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/useful-links");
            if (!form) return;
            if (form.get("action") === "unpublish") {
                if (await links.unpublish(client, pool)) await logChange(who, "Χρήσιμα links", "Το μήνυμα διαγράφηκε.");
                return redirect(res, "/useful-links?done=unpublished");
            }
            const g = await guild();
            await g.channels.fetch();
            const channel = g.channels.cache.get(String(form.get("channelId") || ""));
            if (!channel || !guildOptions(g).channels.some((c) => c.id === channel.id)) return render(res, who, { errors: ["Διαλέξτε κανάλι."] }, 400);
            if (g.members.me && !channel.permissionsFor(g.members.me)?.has([Perm.ViewChannel, Perm.SendMessages])) {
                return render(res, who, { errors: [`Το bot χρειάζεται View Channel και Send Messages στο #${channel.name}.`] }, 400);
            }
            const ping = form.get("ping") === "1";
            if (ping) {
                const problem = await pingProblem();
                if (problem) return render(res, who, { errors: [problem] }, 400);
            }
            try {
                await links.post(client, pool, channel, { ping });
            } catch (err) {
                return render(res, who, { errors: [`Η δημοσίευση απέτυχε: ${err.message}`] }, 502);
            }
            await logChange(who, "Χρήσιμα links", `Δημοσιεύτηκε στο <#${channel.id}>${ping ? " με ping" : ""}.`, `Δημοσιεύτηκε στο #${channel.name}${ping ? " με ping" : ""}.`);
            return redirect(res, "/useful-links?done=published");
        }),

        "POST /useful-links/settings": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/useful-links");
            if (!form) return;
            const before = await links.getSettings(pool);
            const role = String(form.get("ping") || "");
            if (role && role !== "everyone") {
                const g = await guild();
                await g.roles.fetch();
                if (!guildOptions(g).roles.some((r) => r.id === role)) return render(res, who, { errors: ["Ο ρόλος για το ping δεν υπάρχει."] }, 400);
            }
            const errors = await links.saveSettings(pool, {
                auto: form.get("auto") === "1", report: form.get("report") === "1",
                intervalHours: form.get("intervalHours"), apiBase: form.get("apiBase"), dept: form.get("dept"),
                ping: form.get("ping"), autoPing: form.get("autoPing") === "1",
            });
            if (errors.length) return render(res, who, { errors }, 400);
            const after = await links.getSettings(pool);
            const changes = [
                before.auto !== after.auto && `αυτόματη ενημέρωση ${after.auto ? "ενεργή" : "ανενεργή"}`,
                before.report !== after.report && `αναφορά ${after.report ? "ενεργή" : "ανενεργή"}`,
                before.intervalHours !== after.intervalHours && `έλεγχος κάθε ${after.intervalHours} ώρες`,
                before.dept !== after.dept && `τμήμα ${after.dept}`,
                before.apiBase !== after.apiBase && `API ${after.apiBase}`,
                before.ping !== after.ping && `ping σε ${after.ping === "everyone" ? "@everyone" : after.ping ? `<@&${after.ping}>` : "κανέναν"}`,
                before.autoPing !== after.autoPing && `ping σε νέο πρόγραμμα ${after.autoPing ? "ενεργό" : "ανενεργό"}`,
            ].filter(Boolean);
            // Another department or API is another timetable: compare from scratch at the next check.
            if (before.dept !== after.dept || before.apiBase !== after.apiBase) await links.setState(pool, "fingerprint", null);
            if (changes.length) await logChange(who, "Χρήσιμα links", `Ρυθμίσεις: ${changes.join(", ")}.`);
            return redirect(res, "/useful-links?done=settings");
        }),

        "POST /useful-links/check": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/useful-links");
            if (!form) return;
            try {
                const result = await links.check(client, pool, { ...(await links.liveOptions(client)), force: true });
                if (result.skipped) return render(res, who, { errors: [result.skipped] }, 200);
            } catch (err) {
                return render(res, who, { errors: [`Ο έλεγχος απέτυχε: ${err.message}`] }, 502);
            }
            return redirect(res, "/useful-links?done=checked");
        }),

        "POST /useful-links/teacher": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/useful-links");
            if (!form) return;
            const key = String(form.get("key") || "");
            const teacher = (await links.listTeachers(pool)).find((t) => t.key === key);
            if (!teacher) return redirect(res, "/useful-links");

            if (form.get("action") === "auto") {
                await links.setOverride(pool, key, null);
                await logChange(who, "Χρήσιμα links", `${teacher.label}: θα αναζητηθεί ξανά στο ds.uowm.gr.`);
                return redirect(res, "/useful-links?done=auto");
            }

            const pick = form.get("pick") ? teacher.candidates.find((c) => c.email === form.get("pick")) : null;
            const name = pick ? pick.name : String(form.get("name") || "").replace(/\s+/g, " ").trim().slice(0, 150);
            const input = pick ? pick.email : String(form.get("email") || "").trim();
            let email = null;
            if (input) {
                const local = parseAddress(input, domain());
                if (!local) return render(res, who, { errors: [`Το «${input.slice(0, 60)}» δεν είναι διεύθυνση @${domain()}.`] }, 400);
                email = `${local}@${domain()}`;
            }
            if (!name) return render(res, who, { errors: ["Το όνομα είναι κενό."] }, 400);
            await links.setOverride(pool, key, { name, email });
            await logChange(who, "Χρήσιμα links", `${teacher.label}: ${name} - ${email || "χωρίς email (δεν εμφανίζεται)"}`);
            const problem = await syncMessage();
            return problem ? render(res, who, { errors: [problem] }, 502) : redirect(res, "/useful-links?done=teacher");
        }),

        "POST /useful-links/text": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/useful-links");
            if (!form) return;
            const action = form.get("action");
            const ping = form.get("update") === "ping";
            if (ping && action !== "preview") {
                const problem = await pingProblem();
                if (problem) return render(res, who, { template: String(form.get("template") ?? ""), errors: [problem] }, 400);
            }
            if (action === "reset") {
                if (texts.getText("useful_links") !== null) {
                    await texts.setText(pool, "useful_links", null, who.user.id);
                    await logChange(who, "Χρήσιμα links", "Επαναφορά στο προεπιλεγμένο κείμενο.");
                }
                const problem = await syncMessage(ping);
                return problem ? render(res, who, { errors: [problem] }, 502) : redirect(res, "/useful-links?done=saved");
            }
            const template = String(form.get("template") ?? "").replace(/\r\n/g, "\n").replace(/\s+$/, "");
            if (action === "preview") return render(res, who, { template, previewed: true });
            const errors = links.checkTemplate(template, await links.listTeachers(pool), await links.documentLinks(pool));
            if (errors.length) return render(res, who, { template, errors }, 400);
            if (template !== links.currentTemplate()) {
                await texts.setText(pool, "useful_links", template, who.user.id);
                await logChange(who, "Χρήσιμα links", `Το κείμενο του μηνύματος άλλαξε (${ping ? "νέο μήνυμα με ping" : "επεξεργασία χωρίς ping"}).`);
            }
            const problem = await syncMessage(ping);
            return problem ? render(res, who, { errors: [problem] }, 502) : redirect(res, "/useful-links?done=saved");
        }),

        "POST /useful-links/preview": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/useful-links");
            if (!form) return;
            const text = links.renderText(String(form.get("template") ?? "").replace(/\r\n/g, "\n"), await links.listTeachers(pool), await links.documentLinks(pool));
            res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
            return res.end(JSON.stringify({ html: renderDiscord(text, await names()), length: text.length, maxLength: 2000 * links.MAX_MESSAGES }));
        }),
    };
};
