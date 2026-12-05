const pool = require("../../lib/database");
const { channelGone } = require("../../lib/tickets");

// A ticket channel deleted by hand counts as a deleted ticket (its transcript stays, if it had one).
module.exports = async (channel) => {
    await channelGone(pool, channel.id).catch((err) => console.error(`Marking a deleted ticket channel failed: ${err.message}`));
};
