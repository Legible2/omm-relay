// Makes the two files that a hosted relay uses in place of config.json.
const fs = require('node:fs');
const path = require('node:path');
const { hashPassword, hashAdmin } = require('./server.js');
const config = require('./config.json');

fs.writeFileSync(path.join(__dirname, 'password-hash.txt'), hashPassword(config.password) + '\n');
fs.writeFileSync(path.join(__dirname, 'admin-hash.txt'), hashAdmin(config.admin) + '\n');
