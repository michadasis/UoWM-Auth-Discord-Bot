// Pings in messages the bot posts: who a ping target ("everyone" or a role id) notifies, whether
// Discord really notified them, and why it would not.

const { PermissionFlagsBits: Perm } = require("discord.js");

// The mention for a ping target and who it may notify.
function pingMention(target) {
    if (target === "everyone") return { text: "@everyone", allowedMentions: { parse: ["everyone"] } };
    if (/^\d{17,20}$/.test(target || "")) return { text: `<@&${target}>`, allowedMentions: { roles: [target] } };
    return null;
}

// Whether Discord really notified the target. Without the Mention Everyone permission in the
// channel (or a role that allows anyone to mention it) Discord shows the mention as plain text and
// notifies no one, without an error; the sent message says what it actually pinged.
function pinged(message, target) {
    if (target === "everyone") return Boolean(message?.mentions?.everyone);
    return Boolean(message?.mentions?.roles?.has?.(target));
}

// Why a ping to target in channel would not notify anyone, or null. member: the bot in the guild.
function pingProblem(channel, member, target) {
    if (!target || !channel || !member || typeof channel.permissionsFor !== "function") return null;
    if (channel.permissionsFor(member)?.has(Perm.MentionEveryone)) return null;
    if (target === "everyone") return `Το bot δεν έχει το permission «Mention @everyone, @here, and All Roles» στο #${channel.name}, οπότε το Discord δεν κάνει ping. Δώστε το στον ρόλο του bot (στον server ή στο κανάλι).`;
    const role = channel.guild?.roles?.cache?.get(target);
    if (role && !role.mentionable) return `Ο @${role.name} δεν επιτρέπει mention και το bot δεν έχει το permission «Mention @everyone, @here, and All Roles» στο #${channel.name}, οπότε το Discord δεν κάνει ping.`;
    return null;
}

module.exports = { pingMention, pinged, pingProblem };
