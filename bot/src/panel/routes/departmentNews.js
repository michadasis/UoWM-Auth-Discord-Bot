// The department's announcements from the cs.uowm.gr RSS feed, all of it from the panel: on/off,
// the channel, how often, the ping and the look of the embed; the latest announcements with what
// happened to each, sending one by hand and taking one down.

const pages = require("../pages");
const news = require("../../lib/departmentNews");
const { pingProblem } = require("../../lib/pings");
const { adminLog } = require("../../lib/adminLog");
const { renderDiscord } = require("../discordPreview");
const { guildOptions } = require("../settingsForm");
const { PermissionFlagsBits: Perm } = require("discord.js");
const { send, redirect } = require("../http");

const DONE = {
    settings: "Οι ρυθμίσεις αποθηκεύτηκαν.",
    enabled: "Ενεργοποιήθηκε. Όσες ανακοινώσεις υπάρχουν ήδη στο feed σημειώθηκαν ως διαβασμένες· από εδώ και πέρα κάθε νέα στέλνεται αυτόματα.",
    checked: "Ο έλεγχος ολοκληρώθηκε.",
    sent: "Η ανακοίνωση στάλθηκε.",
    removed: "Το μήνυμα διαγράφηκε από το Discord.",
};
const PING_FAILED = "Η ανακοίνωση στάλθηκε, αλλά το Discord δεν έκανε ping σε κανέναν. Δώστε στον ρόλο του bot το permission «Mention @everyone, @here, and All Roles» στο κανάλι.";

module.exports = function departmentNewsRoutes(ctx) {
    const { client, pool, guild, withUser, names, checkedForm, logChange, formatWhen } = ctx;
    const log = (embed) => adminLog(client, embed);

    async function render(res, who, { errors = [], warnings = [], done = null } = {}, status = 200) {
        const settings = await news.getSettings(pool);
        const items = await news.listItems(pool, 30);
        const g = await guild();
        await g.channels.fetch();
        await g.roles.fetch();
        const { channels, roles } = guildOptions(g);
        const n = await names();
        const checkedAt = await news.getState(pool, "checked_at");
        const latest = items[0] ?? null;
        let preview = null;
        if (latest) {
            const embed = news.buildEmbed(latest, settings).toJSON();
            preview = {
                ping: settings.ping, color: settings.color, title: embed.title, url: embed.url, iconUrl: settings.iconUrl, footer: embed.footer?.text ?? "",
                when: formatWhen(latest.publishedAt), descriptionHtml: renderDiscord(embed.description || "", n),
            };
        }
        return send(res, status, pages.departmentNewsPage({
            user: who.user, csrf: who.csrf, settings, channels, roles, errors, warnings, done, preview,
            items: items.map((i) => ({ ...i, when: formatWhen(i.publishedAt), postedWhen: formatWhen(i.postedAt), channelName: i.channelId ? n.channels.get(i.channelId) : null })),
            info: {
                checkedAt: checkedAt ? formatWhen(new Date(checkedAt)) : null, lastError: await news.getState(pool, "last_error"),
                guildId: g.id, maxAttempts: news.MAX_ATTEMPTS,
            },
        }));
    }

    // The channel the bot posts in, and why it could not post there (or ping), if it cannot.
    async function channelProblems(channelId, ping) {
        const g = await guild();
        await g.channels.fetch();
        const channel = channelId ? g.channels.cache.get(channelId) : null;
        if (!channel || !guildOptions(g).channels.some((c) => c.id === channel.id)) return { errors: ["Διαλέξτε κανάλι."] };
        const me = g.members.me ?? (await g.members.fetchMe?.().catch(() => null));
        if (me && !channel.permissionsFor(me)?.has([Perm.ViewChannel, Perm.SendMessages, Perm.EmbedLinks])) {
            return { channel, errors: [`Το bot χρειάζεται View Channel, Send Messages και Embed Links στο #${channel.name}.`] };
        }
        const problem = pingProblem(channel, me, ping);
        return { channel, errors: problem ? [problem] : [] };
    }

    return {
        "GET /department-news": async (req, res, ip, url) => withUser(req, res, (who) =>
            render(res, who, { done: DONE[url.searchParams.get("done")] ?? null })),

        "POST /department-news/settings": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/department-news");
            if (!form) return;
            const before = await news.getSettings(pool);
            const input = {
                enabled: form.get("enabled") === "1", channelId: String(form.get("channelId") || ""), feedUrl: form.get("feedUrl"),
                intervalMinutes: form.get("intervalMinutes"), ping: String(form.get("ping") || ""), color: form.get("color"), iconUrl: form.get("iconUrl"), edits: form.get("edits") === "1",
            };
            const g = await guild();
            await g.roles.fetch();
            if (input.ping && input.ping !== "everyone" && !guildOptions(g).roles.some((r) => r.id === input.ping)) return render(res, who, { errors: ["Ο ρόλος για το ping δεν υπάρχει."] }, 400);
            if (input.enabled) {
                const { errors } = await channelProblems(input.channelId, input.ping);
                if (errors.length) return render(res, who, { errors }, 400);
            }
            const errors = await news.saveSettings(pool, input);
            if (errors.length) return render(res, who, { errors }, 400);
            const after = await news.getSettings(pool);
            const changes = [
                before.enabled !== after.enabled && (after.enabled ? "ενεργοποιήθηκε" : "απενεργοποιήθηκε"),
                before.channelId !== after.channelId && `κανάλι ${after.channelId ? `<#${after.channelId}>` : "κανένα"}`,
                before.feedUrl !== after.feedUrl && `feed ${after.feedUrl}`,
                before.intervalMinutes !== after.intervalMinutes && `έλεγχος κάθε ${after.intervalMinutes} λεπτά`,
                before.ping !== after.ping && `ping σε ${after.ping === "everyone" ? "@everyone" : after.ping ? `<@&${after.ping}>` : "κανέναν"}`,
                before.color !== after.color && `χρώμα ${after.color}`,
                before.iconUrl !== after.iconUrl && `εικονίδιο ${after.iconUrl || "κανένα"}`,
                before.edits !== after.edits && `ενημέρωση αλλαγών ${after.edits ? "ενεργή" : "ανενεργή"}`,
            ].filter(Boolean);
            if (changes.length) await logChange(who, "Ανακοινώσεις τμήματος", `Ρυθμίσεις: ${changes.join(", ")}.`);
            // Turned on (or another feed): what is in the feed now is not sent again.
            if (after.enabled && (!before.enabled || before.feedUrl !== after.feedUrl)) {
                try {
                    await news.check(client, pool, { seed: true, log });
                } catch (err) {
                    return render(res, who, { warnings: [`Αποθηκεύτηκε, αλλά το feed δεν διαβάστηκε: ${err.message}`] });
                }
                return redirect(res, "/department-news?done=enabled");
            }
            return redirect(res, "/department-news?done=settings");
        }),

        "POST /department-news/check": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/department-news");
            if (!form) return;
            try {
                const result = await news.check(client, pool, { force: true, log });
                if (result.pingFailed) return render(res, who, { warnings: [PING_FAILED] });
                if (result.failed.length) return render(res, who, { errors: result.failed.map((i) => `«${i.title}»: ${i.lastError}`) });
            } catch (err) {
                return render(res, who, { errors: [`Ο έλεγχος απέτυχε: ${err.message}`] }, 502);
            }
            return redirect(res, "/department-news?done=checked");
        }),

        // One announcement: send it now (with or without the ping), or take its message down.
        "POST /department-news/item": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/department-news");
            if (!form) return;
            const item = await news.getItem(pool, String(form.get("guid") || ""));
            if (!item) return redirect(res, "/department-news");
            if (form.get("action") === "remove") {
                if (await news.unpost(client, pool, item.guid)) await logChange(who, "Ανακοινώσεις τμήματος", `Διαγράφηκε από το Discord: ${item.title}`);
                return redirect(res, "/department-news?done=removed");
            }
            if (item.messageId) return redirect(res, "/department-news");
            const settings = await news.getSettings(pool);
            const ping = form.get("ping") === "1" ? settings.ping : "";
            const { channel, errors } = await channelProblems(settings.channelId, ping);
            if (errors.length) return render(res, who, { errors }, 400);
            let pingFailed = false;
            try {
                ({ pingFailed } = await news.post(client, pool, item, settings, { channelId: channel.id, ping }));
            } catch (err) {
                return render(res, who, { errors: [`Η αποστολή απέτυχε: ${err.message}`] }, 502);
            }
            await logChange(who, "Ανακοινώσεις τμήματος", `Στάλθηκε στο <#${channel.id}>${ping ? " με ping" : ""}: ${item.title}`, `Στάλθηκε στο #${channel.name}${ping ? " με ping" : ""}: ${item.title}`);
            if (pingFailed) return render(res, who, { warnings: [PING_FAILED] });
            return redirect(res, "/department-news?done=sent");
        }),
    };
};
