// Tickets, all of it from the panel: on/off, who the staff are, where tickets open and go when
// closed, the texts; the message with the buttons that open them; the tickets with their
// transcripts.

const { ChannelType, PermissionFlagsBits: Perm } = require("discord.js");
const pages = require("../pages");
const tickets = require("../../lib/tickets");
const { renderDiscord } = require("../discordPreview");
const { guildOptions } = require("../settingsForm");
const { send, redirect } = require("../http");

const DONE = {
    settings: "Οι ρυθμίσεις αποθηκεύτηκαν.",
    saved: "Το μήνυμα αποθηκεύτηκε. Πατήστε Δημοσίευση για να φανεί στο Discord.",
    published: "Το μήνυμα δημοσιεύτηκε στο Discord.",
    updated: "Το μήνυμα ενημερώθηκε στο Discord.",
    removed: "Το μήνυμα διαγράφηκε από το Discord.",
};

// The transcript is a page of its own: inline styles, no scripts, images from Discord.
const TRANSCRIPT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

module.exports = function ticketsRoutes(ctx) {
    const { client, pool, guild, withUser, names, checkedForm, logChange, formatWhen } = ctx;

    async function options() {
        const g = await guild();
        await g.channels.fetch();
        await g.roles.fetch();
        const { channels, roles } = guildOptions(g);
        const categories = [...g.channels.cache.values()].filter((c) => c.type === ChannelType.GuildCategory)
            .sort((a, b) => a.rawPosition - b.rawPosition).map((c) => ({ id: c.id, name: c.name }));
        return { g, channels, roles, categories };
    }

    async function render(res, who, { errors = [], done = null, panelDraft = null, settingsDraft = null } = {}, status = 200) {
        const { g, channels, roles, categories } = await options();
        const settings = settingsDraft ?? await tickets.getSettings(pool);
        const panel = panelDraft ?? await tickets.getPanel(pool);
        const n = await names();
        const list = await tickets.listTickets(pool, 50);
        const counts = await tickets.countTickets(pool);
        const sample = { id: 1, number: "0001", userId: who.user.id, typeLabel: panel.types[0]?.label || "", reason: "" };
        const welcome = tickets.welcomeMessage(sample, settings);
        const roleName = (id) => n.roles.get(id) || id;
        return send(res, status, pages.ticketsPage({
            user: who.user, csrf: who.csrf, settings, panel, channels, roles, categories, errors, done,
            problems: settings.enabled ? tickets.setupProblems(g, settings) : [],
            counts, guildId: g.id,
            panelChannelName: panel.channelId ? n.channels.get(panel.channelId) : null,
            preview: {
                panelHtml: renderDiscord(panel.description || "", n),
                welcomeTitle: welcome.embeds[0].toJSON().title,
                welcomeHtml: renderDiscord(welcome.embeds[0].toJSON().description || "", { ...n, users: new Map([[who.user.id, who.user.globalName || who.user.username]]) }),
                welcomeMentions: [`@${who.user.globalName || who.user.username}`, ...(settings.pingStaff ? settings.staffRoles.map((id) => `@${roleName(id)}`) : [])],
            },
            tickets: list.map((t) => ({
                ...t, opened: formatWhen(t.openedAt), closed: formatWhen(t.closedAt), deleted: formatWhen(t.deletedAt),
                channelName: t.channelId ? n.channels.get(t.channelId) : null,
            })),
        }));
    }

    function readSettings(form) {
        return {
            enabled: form.get("enabled") === "1", categoryId: String(form.get("categoryId") || ""), closedCategoryId: String(form.get("closedCategoryId") || ""),
            staffRoles: form.getAll("staffRoles").map(String), logChannelId: String(form.get("logChannelId") || ""), maxOpen: form.get("maxOpen"),
            nameFormat: form.get("nameFormat"), askReason: form.get("askReason") === "1", reasonLabel: form.get("reasonLabel"),
            pingStaff: form.get("pingStaff") === "1", userCanClose: form.get("userCanClose") === "1", dmTranscript: form.get("dmTranscript") === "1",
            welcome: form.get("welcome"), color: form.get("color"),
        };
    }

    // The message from the form, checked. Returns { panel, errors }.
    function readPanel(form, current) {
        const errors = [];
        const color = String(form.get("color") || "");
        const panel = {
            ...current,
            channelId: String(form.get("channelId") || "") || null,
            title: String(form.get("title") || "").trim().slice(0, 256),
            description: String(form.get("description") || "").replace(/\r\n/g, "\n").trim().slice(0, 4000),
            color: /^#[0-9a-f]{6}$/i.test(color) ? color.toUpperCase() : "#F4A11C",
            footer: String(form.get("footer") || "").trim().slice(0, 2048),
            types: [],
        };
        if (!panel.title && !panel.description) errors.push("Γράψτε τίτλο ή κείμενο για το μήνυμα.");
        const keys = form.getAll("type_key");
        const labels = form.getAll("type_label");
        const emojis = form.getAll("type_emoji");
        const styles = form.getAll("type_style");
        labels.forEach((raw, i) => {
            const label = String(raw || "").trim();
            if (!label) return;
            if (label.length > 80) errors.push(`Το κουμπί «${label.slice(0, 20)}…» είναι πάνω από 80 χαρακτήρες.`);
            const emoji = String(emojis[i] || "").trim();
            if (emoji && !/^<a?:[\w~]{1,32}:\d{17,20}>$/.test(emoji) && [...emoji].length > 8) errors.push(`Το emoji του κουμπιού «${label}» δεν είναι έγκυρο.`);
            const key = /^[a-z0-9]{1,20}$/.test(keys[i] || "") && !panel.types.some((t) => t.key === keys[i]) ? keys[i] : `t${Date.now().toString(36)}${i}`;
            panel.types.push({ key, label: label.slice(0, 80), emoji, style: Object.keys(tickets.STYLES).includes(styles[i]) ? styles[i] : "primary" });
        });
        if (!panel.types.length) errors.push("Χρειάζεται τουλάχιστον ένα κουμπί.");
        if (panel.types.length > tickets.MAX_TYPES) errors.push(`Έως ${tickets.MAX_TYPES} κουμπιά.`);
        return { panel, errors };
    }

    return {
        "GET /tickets": async (req, res, ip, url) => withUser(req, res, (who) =>
            render(res, who, { done: DONE[url.searchParams.get("done")] ?? null })),

        "POST /tickets/settings": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/tickets", 64 * 1024);
            if (!form) return;
            const input = readSettings(form);
            const { g, roles, categories, channels } = await options();
            const errors = [];
            if (input.staffRoles.some((id) => !roles.some((r) => r.id === id))) errors.push("Ένας ρόλος της ομάδας δεν υπάρχει.");
            for (const key of ["categoryId", "closedCategoryId"]) if (input[key] && !categories.some((c) => c.id === input[key])) errors.push("Η κατηγορία δεν υπάρχει.");
            if (input.categoryId && input.categoryId === input.closedCategoryId) errors.push("Τα κλειστά tickets θέλουν άλλη κατηγορία από τα ανοιχτά (ή καμία).");
            if (input.logChannelId && !channels.some((c) => c.id === input.logChannelId)) errors.push("Το κανάλι καταγραφής δεν υπάρχει.");
            const draft = () => ({ ...input, maxOpen: Number(input.maxOpen) || 1, categoryId: input.categoryId || null, closedCategoryId: input.closedCategoryId || null, logChannelId: input.logChannelId || null });
            if (!errors.length && input.enabled) errors.push(...tickets.setupProblems(g, draft()));
            if (!errors.length) errors.push(...await tickets.saveSettings(pool, input));
            if (errors.length) return render(res, who, { errors, settingsDraft: draft() }, 400);
            await logChange(who, "Tickets", `Ρυθμίσεις: ${input.enabled ? "ενεργά" : "ανενεργά"}, ομάδα ${input.staffRoles.map((id) => `<@&${id}>`).join(" ") || "καμία"}.`,
                `Ρυθμίσεις: ${input.enabled ? "ενεργά" : "ανενεργά"}, ομάδα ${input.staffRoles.map((id) => `@${roles.find((r) => r.id === id)?.name ?? id}`).join(" ") || "καμία"}.`);
            return redirect(res, "/tickets?done=settings");
        }),

        "POST /tickets/panel": async (req, res) => withUser(req, res, async (who) => {
            const form = await checkedForm(req, res, who, "/tickets", 64 * 1024);
            if (!form) return;
            const current = await tickets.getPanel(pool);
            const action = form.get("action");
            if (action === "unpublish") {
                await tickets.unpublishPanel(client, pool);
                await logChange(who, "Tickets", "Το μήνυμα για άνοιγμα tickets διαγράφηκε από το Discord.");
                return redirect(res, "/tickets?done=removed");
            }
            const { panel, errors } = readPanel(form, current);
            const { g, channels } = await options();
            if (action === "publish") {
                const channel = panel.channelId ? g.channels.cache.get(panel.channelId) : null;
                if (!channel || !channels.some((c) => c.id === channel.id)) errors.push("Διαλέξτε το κανάλι όπου θα δημοσιευτεί.");
                else if (g.members.me && !channel.permissionsFor(g.members.me)?.has([Perm.ViewChannel, Perm.SendMessages, Perm.EmbedLinks])) {
                    errors.push(`Το bot χρειάζεται View Channel, Send Messages και Embed Links στο #${channel.name}.`);
                }
            }
            if (errors.length) return render(res, who, { errors, panelDraft: panel }, 400);
            if (action !== "publish") {
                // Moved to another channel: the old message goes, the next publish posts a new one.
                if (current.messageId && current.channelId !== panel.channelId) await tickets.unpublishPanel(client, pool);
                await tickets.savePanel(pool, { ...panel, messageId: current.channelId === panel.channelId ? current.messageId : null });
                await logChange(who, "Tickets", "Το μήνυμα για άνοιγμα tickets αποθηκεύτηκε.");
                return redirect(res, "/tickets?done=saved");
            }
            // Saved where the message is now: publishing edits it there, or moves it.
            await tickets.savePanel(pool, { ...panel, channelId: current.channelId, messageId: current.messageId });
            let result;
            try {
                result = await tickets.publishPanel(client, pool, panel.channelId);
            } catch (err) {
                return render(res, who, { errors: [`Αποθηκεύτηκε, αλλά η δημοσίευση απέτυχε: ${err.message}`] }, 502);
            }
            await logChange(who, "Tickets", `Το μήνυμα για άνοιγμα tickets ${result.edited ? "ενημερώθηκε" : "δημοσιεύτηκε"} στο <#${panel.channelId}>.`,
                `Το μήνυμα για άνοιγμα tickets ${result.edited ? "ενημερώθηκε" : "δημοσιεύτηκε"} στο #${g.channels.cache.get(panel.channelId)?.name ?? panel.channelId}.`);
            return redirect(res, `/tickets?done=${result.edited ? "updated" : "published"}`);
        }),

        "GET /tickets/transcript": async (req, res, ip, url) => withUser(req, res, async () => {
            const html = await tickets.getTranscript(pool, Number(url.searchParams.get("id")) || 0);
            if (!html) return send(res, 404, pages.messagePage("Δεν βρέθηκε", "Αυτό το ticket δεν έχει transcript.", '<a class="button ghost" href="/tickets">Πίσω</a>'));
            return send(res, 200, html, { "Content-Security-Policy": TRANSCRIPT_CSP });
        }),
    };
};
