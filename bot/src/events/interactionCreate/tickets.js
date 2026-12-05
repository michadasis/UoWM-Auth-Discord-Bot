const pool = require("../../lib/database");
const { PREFIX, handle } = require("../../lib/tickets");

// The ticket buttons and the form for a new ticket (panel: Tickets).
module.exports = async (interaction) => {
    if (!(interaction.isButton() || interaction.isModalSubmit()) || !interaction.customId.startsWith(`${PREFIX}:`)) return;
    try {
        await handle(interaction, pool);
    } catch (err) {
        console.error(`Ticket button failed: ${err.message}`);
        const reply = { content: "Κάτι πήγε στραβά. Δοκίμασε ξανά σε λίγο." };
        await (interaction.deferred || interaction.replied ? interaction.editReply(reply) : interaction.reply({ ...reply, ephemeral: true })).catch(() => {});
    }
};
