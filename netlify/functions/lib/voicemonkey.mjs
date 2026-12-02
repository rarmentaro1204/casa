// Dispositivi comandati tramite routine Alexa (es. presa Tapo «Alberino").
// Tapo non ha un'API cloud utilizzabile da Netlify: l'app attiva un "Routine Trigger" di Voice Monkey,
// e la routine Alexa collegata accende o spegne la presa.
// Env: VOICEMONKEY_TOKEN (console Voice Monkey → API). Piano gratuito: 200 comandi al mese.
// In devices.json: "driver": "voicemonkey", "on": "<ID trigger accendi>", "off": "<ID trigger spegni>".
// Lo stato mostrato è l'ultimo comando inviato dall'app: se accendi da Alexa o dall'app Tapo, l'app non lo sa.

async function trigger(device) {
  const token = process.env.VOICEMONKEY_TOKEN;
  if (!token) throw new Error('Manca VOICEMONKEY_TOKEN su Netlify');
  if (!device || /^ID_/.test(device)) throw new Error('Voice Monkey: ID del trigger non impostato in devices.json');
  const r = await fetch('https://api-v3.voicemonkey.io/trigger', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, device }),
  });
  if (r.status === 429) throw new Error('Voice Monkey: limite di comandi raggiunto');
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(`Voice Monkey: ${e.error || r.status}`);
  }
}

// cmd: { on: true } accende, { on: false } spegne.
export async function light(dev, cmd) {
  await trigger(cmd.on ? dev.on : dev.off);
}
