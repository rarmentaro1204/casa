import { getSchedules, runScene } from './lib/core.mjs';
import { applyHeating, planSmart, romeNow } from './lib/heating.mjs';
import { checkEmptyAtSlotStart } from './lib/away.mjs';

// Ogni minuto: 1) accensione intelligente (decide l'anticipo delle fasce che partono a breve),
// 2) applica gli orari dei termosifoni della modalità attiva, 3) lancia le scene programmate.
export default async () => {
  await planSmart().catch((e) => console.error('smart', e.message));
  await applyHeating().catch((e) => console.error('heating', e.message));
  await checkEmptyAtSlotStart().catch((e) => console.error('empty-house', e.message));
  const { hhmm, day } = romeNow();
  for (const s of await getSchedules()) {
    if (s.enabled && s.time === hhmm && (!s.days?.length || s.days.includes(day))) await runScene(s.scene);
  }
};
export const config = { schedule: '* * * * *' };
