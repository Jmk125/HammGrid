// One-time setup: tells the VR server which HammGrid account to use.
//   node setup-hammgrid.js
// Writes hammgrid.local.json next to this file (gitignored). The password is typed
// here, hidden, and goes nowhere except that file and HammGrid's own login.
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const FILE = path.join(__dirname, 'hammgrid.local.json');

function ask(question, hidden) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(s); };
    }
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer); });
  });
}

(async () => {
  const url = (await ask('HammGrid address [https://localhost:3010]: ')) || 'https://localhost:3010';
  const username = await ask('HammGrid username: ');
  const password = await ask('HammGrid password (hidden): ', true);
  if (!username || !password) { console.error('Username and password are both needed. Nothing saved.'); process.exit(1); }
  fs.writeFileSync(FILE, JSON.stringify({ url: url.replace(/\/+$/, ''), username, password }, null, 2));
  console.log(`Saved to ${FILE}. Restart the VR server to use it.`);
})();
