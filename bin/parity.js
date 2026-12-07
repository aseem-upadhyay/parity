#!/usr/bin/env node
const major = Number(process.versions.node.split('.')[0]);
if (major < 20) {
  console.error(`parity needs Node 20 or newer (this is ${process.versions.node}). Run "nvm use" in this folder.`);
  process.exit(1);
}
const path = require('path');
const fs = require('fs');
const entry = path.join(__dirname, '..', 'dist', 'cli.js');
if (!fs.existsSync(entry)) {
  console.error('parity is not built yet. Run "npm install" (or "npm run build") in this folder first.');
  process.exit(1);
}
require(entry).main(process.argv.slice(2));
