const { SlashCommandBuilder, InteractionContextType, MessageFlags } = require("discord.js");
const pool = require("../../lib/database");
const tickets = require("../../lib/tickets");

// Inside a ticket channel, for the staff: add or remove a member, close the ticket.
module.exports = {
    data: new SlashCommandBuilder()
        .setName('ticket')
        .setDescription('Διαχείριση του ticket σε αυτό το κανάλι (ομάδα).')
        .addSubcommand((s) => s.setName('add').setDescription('Προσθήκη μέλους στο ticket.')
            .addUserOption((o) => o.setName('user').setDescription('Το μέλος').setRequired(true)))
        .addSubcommand((s) => s.setName('remove').setDescription('Αφαίρεση μέλους από το ticket.')
            .addUserOption((o) => o.setName('user').setDescription('Το μέλος').setRequired(true)))
        .addSubcommand((s) => s.setName('close').setDescription('Κλείσιμο του ticket.'))
        .setContexts(InteractionContextType.Guild),

    run: async ({ interaction, client }) => {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const ticket = await tickets.ticketByChannel(pool, interaction.channelId);
            if (!ticket) return interaction.editReply({ content: 'Αυτό το κανάλι δεν είναι ticket.' });
            const settings = await tickets.getSettings(pool);
            if (!tickets.isStaff(interaction.member, settings)) return interaction.editReply({ content: 'Αυτή η εντολή είναι μόνο για την ομάδα.' });
            const sub = interaction.options.getSubcommand();
            if (sub === 'close') {
                if (ticket.status !== 'open') return interaction.editReply({ content: 'Το ticket είναι ήδη κλειστό.' });
                await tickets.closeTicket(client, pool, ticket, interaction.user, interaction.channel);
                return interaction.editReply({ content: 'Το ticket έκλεισε.' });
            }
            const user = interaction.options.getUser('user', true);
            if (user.bot) return interaction.editReply({ content: 'Δεν μπαίνουν bots σε ticket.' });
            if (sub === 'add') {
                if (!(await tickets.addMember(pool, ticket, user, interaction.channel))) return interaction.editReply({ content: `Ο/Η <@${user.id}> βλέπει ήδη το ticket.` });
                await interaction.channel.send({ content: `➕ <@${interaction.user.id}> πρόσθεσε τον/την <@${user.id}> στο ticket.`, allowedMentions: { users: [user.id] } });
                return interaction.editReply({ content: 'Προστέθηκε.' });
            }
            if (!(await tickets.removeMember(pool, ticket, user, interaction.channel))) return interaction.editReply({ content: `Ο/Η <@${user.id}> δεν είχε προστεθεί με /ticket add.` });
            await interaction.channel.send({ content: `➖ <@${interaction.user.id}> αφαίρεσε τον/την <@${user.id}> από το ticket.`, allowedMentions: { parse: [] } });
            return interaction.editReply({ content: 'Αφαιρέθηκε.' });
        } catch (err) {
            console.error('/ticket failed:', err);
            return interaction.editReply({ content: 'Δεν ήταν δυνατό. Ελέγξτε ότι το bot έχει Manage Channels και Manage Roles.' });
        }
    },
};
