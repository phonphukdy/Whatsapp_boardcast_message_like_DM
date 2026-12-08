const fs = require('node:fs');
const path = require('node:path');
const xlsx = require('xlsx');
const qrcode = require('qrcode-terminal');
const { Client, LocalAuth } = require('whatsapp-web.js');

const dryRun = process.argv.includes('--dry-run');
const workbookPath = path.join(__dirname, 'Contact info example.xlsx');
const messagePath = path.join(__dirname, 'message.txt');
const logPath = path.join(__dirname, 'log.csv');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function appendLog(name, phone, status) {
  const cell = value => `"${String(value).replaceAll('"', '""')}"`;
  if (!fs.existsSync(logPath)) fs.writeFileSync(logPath, 'name,phone,status,time\n');
  fs.appendFileSync(logPath, [name, phone, status, new Date().toISOString()].map(cell).join(',') + '\n');
}

async function main() {
  const message = fs.readFileSync(messagePath, 'utf8');
  if (!message.trim()) throw new Error('message.txt is empty');
  const workbook = xlsx.readFile(workbookPath);
  const sheet = xlsx.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { defval: '' });
  if (!sheet.length || !('Name' in sheet[0]) || !('Tel' in sheet[0])) throw new Error('Excel sheet must have Name and Tel columns');

  const contacts = sheet.map(row => ({ name: String(row.Name).trim(), phone: String(row.Tel).replace(/\D/g, '') }))
    .filter(row => row.phone).slice(0, 50);

  if (!contacts.length) {
    console.log('No contacts with a valid phone number.');
    return;
  }

  if (dryRun) {
    for (const { name, phone } of contacts) console.log(`\n${name || '(ไม่มีชื่อ)'} (${phone})\n${message.replaceAll('{name}', name)}`);
    console.log(`\nDry run: ${contacts.length} contact(s); no messages sent and log.csv unchanged.`);
    return;
  }

  const client = new Client({ authStrategy: new LocalAuth() });
  try {
    let fail;
    let disconnected = false;
    const ready = new Promise((resolve, reject) => {
      fail = reject;
      client.once('ready', resolve);
      client.on('disconnected', reason => {
        disconnected = true;
        fail(new Error(`WhatsApp disconnected: ${reason}. Stop this run and start again to reconnect.`));
      });
      client.once('qr', qr => {
        console.log('Scan this QR code with WhatsApp to link this device:');
        qrcode.generate(qr, { small: true });
      });
      client.once('auth_failure', message => reject(new Error(`WhatsApp authentication failed: ${message}`)));
    });
    console.log('Connecting to WhatsApp...');
    client.initialize().catch(fail);
    await ready;
    console.log(`WhatsApp connected. Processing ${contacts.length} contact(s).`);

    let consecutiveFailures = 0;
    for (let i = 0; i < contacts.length; i++) {
      if (disconnected) throw new Error('WhatsApp disconnected; stopping before the next contact.');
      const { name, phone } = contacts[i];
      try {
        const id = await client.getNumberId(phone);
        if (!id) {
          appendLog(name, phone, 'skipped');
          console.log(`Skipped (no WhatsApp): ${name} (${phone})`);
          continue;
        }
        await client.sendMessage(id._serialized, message.replaceAll('{name}', name));
        appendLog(name, phone, 'sent');
        console.log(`Sent: ${name} (${phone})`);
        consecutiveFailures = 0;
      } catch (error) {
        appendLog(name, phone, 'failed');
        console.error(`Failed: ${name} (${phone}): ${error.message}`);
        if (/Execution context was destroyed|Target closed|Session closed/i.test(error.message)) {
          throw new Error('WhatsApp Web disconnected during this contact; stopped to avoid more send attempts. Check this chat before rerunning.');
        }
        if (++consecutiveFailures >= 3) throw new Error('Three consecutive send failures; stopping.');
      }
      if (i < contacts.length - 1) await sleep(15000 + Math.floor(Math.random() * 25001));
    }
  } finally {
    await client.destroy().catch(error => console.error(`Could not close WhatsApp cleanly: ${error.message}`));
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
