const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, MessageFlags } = require("discord.js");
const pool = require("../../lib/database");
const { post } = require("../../lib/usefulLinks");

module.exports = {
    data: new SlashCommandBuilder()
        .setName('post-useful-links')
        .setDescription('Δημοσίευση των χρήσιμων links και των email καθηγητών στο τρέχον κανάλι (διαχειριστές).')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
        .setContexts(InteractionContextType.Guild),

    run: async ({ interaction, client }) => {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            await post(client, pool, interaction.channel);
            await interaction.editReply({ content: 'Δημοσιεύτηκε. Η λίστα καθηγητών ενημερώνεται μόνη της όταν αλλάζει το πρόγραμμα μαθημάτων (επεξεργασία, χωρίς ping). Αν υπήρχε προηγούμενο, διαγράφηκε.' });
        } catch (err) {
            console.error('/post-useful-links failed:', err);
            await interaction.editReply({ content: 'Δεν ήταν δυνατή η δημοσίευση. Ελέγξτε ότι το bot μπορεί να στέλνει μηνύματα σε αυτό το κανάλι.' });
        }
    },

    options: { modOnly: true },
};
