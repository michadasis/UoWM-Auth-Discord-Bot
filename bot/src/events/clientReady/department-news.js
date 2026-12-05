const pool = require("../../lib/database");
const { startChecking } = require("../../lib/departmentNews");
const { adminLog } = require("../../lib/adminLog");

// Reads the department's RSS feed every few minutes and posts the new announcements.
module.exports = async (c, client) => {
    startChecking(client, pool, async () => ({ log: (embed) => adminLog(client, embed) }));
};
