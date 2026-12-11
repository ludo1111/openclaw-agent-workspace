// text-owner.js — template for sending SMS via a local bridge.
//
// Usage:
//   node text-owner.js "your message here"
//   echo "multi line text" | node text-owner.js
//   ... --dry        print what would be sent, don't send
//
// Configure BRIDGE_URL and TOKEN for your environment.

const BRIDGE_URL = process.env.BRIDGE_URL || 'http://localhost:9007';
const TOKEN = process.env.PRIME_TOKEN || 'your-token-here';

import fs from 'fs';

let args = process.argv.slice(2);
const dry = args.includes('--dry');
args = args.filter(a => a !== '--dry');

let text = args.join(' ').trim();
if (!text) {
  try { text = fs.readFileSync(0, 'utf8').trim(); } catch (e) {}
}
if (!text) {
  console.error('text-owner: nothing to send');
  process.exit(2);
}

(async () => {
  if (dry) {
    console.log(JSON.stringify({ text }, null, 2));
    return 0;
  }
  try {
    const res = await fetch(BRIDGE_URL + '/sms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-prime-token': TOKEN },
      body: JSON.stringify({ text })
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.ok) {
      console.log('text sent (' + text.length + ' chars)');
      return 0;
    }
    console.error('text-owner: failed — ' + (body.error || 'HTTP ' + res.status));
    return 1;
  } catch (e) {
    console.error('text-owner: failed — ' + e.message);
    return 1;
  }
})().then(code => { process.exitCode = code; });