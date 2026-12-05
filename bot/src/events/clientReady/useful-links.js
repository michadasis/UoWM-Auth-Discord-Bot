const pool = require("../../lib/database");
const { startChecking, liveOptions } = require("../../lib/usefulLinks");

// Checks the timetable every few hours and keeps the /post-useful-links message up to date.
module.exports = async (c, client) => {
    startChecking(client, pool, () => liveOptions(client));
};
