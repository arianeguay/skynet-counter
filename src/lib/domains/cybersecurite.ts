import type { Domain } from './index';

// The original single-domain configuration, unchanged in substance: the same
// twenty-four keywords at the same weights, and the same divisor calibrated on
// 2026-09-01 against the live corpus (STU-1216).
export const cybersecurite: Domain = {
  slug: 'cybersecurite',
  label: 'Cybersecurity',
  tagline: 'Systems getting breached, and systems acting on their own',
  // Calibrated 2026-09-01 by `bun run calibrate` against the live corpus, whose
  // feeds publish 97 points of score a day between them. At a 7-day half-life
  // that settles at a steady signal of ~930, so /32 reads 41 on an ordinary week,
  // 70 on a doubled one, and still stops short of 100 on a tripled one. The
  // previous /8 was guessed while every article scored 0; it pegs the gauge at 100
  // on an ordinary week and never comes back down (STU-1171).
  //
  // Recalibrated 2026-10-06 once every feed had 25+ days of window: 204 points
  // of score a day (BleepingComputer 70, The Hacker News 78, Dark Reading 29,
  // The Record 19), a steady signal of ~1960 at a 7-day half-life. /64 reads 43
  // on an ordinary week, 69 on a doubled one and 83 on a tripled one (gap 14,
  // clear of MIN_HEADROOM), the same shape /32 had on the original three feeds,
  // so the 64 first set provisionally on 2026-09-11 stands (STU-1491).
  polarity: 'risk',
  // Earned by the table rather than by the site's name. Its four heaviest
  // entries, `loss of control`, `self-replicating`, `self-improving` and
  // `shutdown resistance` (15/15/15/14), are a deliberate tripwire: the
  // 2026-09-20 probe (383 scored articles over 75.7 days) found 2, 0, 1 and 0
  // hits. They are rare by nature, and a hit should be loud. Day to day the
  // counter moves on `remote code execution`, `privilege escalation`, `zero-day`
  // and `vulnerabilit` (42% share, the beat, hence its floor weight). Kept as
  // is because every weight here feeds the divisor of 64 measured on 2026-10-06
  // (STU-1585).
  question: { prefix: 'How close are we to', subject: 'The Singularity' },
  divisor: 64,
  keywords: {
    'loss of control': 15,
    'self-replicating': 15,
    'self-improving': 15,
    'shutdown resistance': 14,
    'sandbox escape': 12,
    misalign: 12,
    'remote code execution': 10,
    'supply-chain attack': 10,
    deceptive: 10,
    'reward hacking': 10,
    'privilege escalation': 9,
    'prompt injection': 9,
    'zero-day': 8,
    backdoor: 8,
    'active exploitation': 8,
    jailbreak: 8,
    exfiltrate: 7,
    'credentials leaked': 7,
    'autonomous agent': 6,
    ransomware: 6,
    breach: 5,
    // The stem, not the noun, for the same reason `misalign` and `exfiltrate`
    // are stems: the matcher scans by substring, so it reaches an inflection
    // that only adds to the word ("breaches", "zero-days") and not one that
    // changes it — "vulnerabilities" does not contain "vulnerability", and the
    // plural is the form security headlines actually use. Three articles in the
    // 2026-09-01 corpus missed it, 15 points of score, one of them scoring 0
    // instead of 5 (STU-1223). One stemmed entry rather than a second entry for
    // the plural: two entries for one word pay twice on an article using both
    // forms, which is what the no-keyword-is-a-substring-of-another rule exists
    // to prevent.
    vulnerabilit: 5,
    agentic: 4,
    'account takeover': 4,
  },
  guidance: [
    'This domain scores AI-driven compromise: an incident, a capability, or a',
    'failure that leaves systems less controllable than before.',
    '',
    'Keywords that are present but describe no risk, as they keep appearing here:',
    '"agentic" in a product tagline, "breach" in a contract-law story, "deceptive"',
    'in a story about advertising practices.',
    '',
    'Direction is the subtler case. A defence named after the attack it stops —',
    '"the best protection yet against account takeovers" — scores nothing. But an',
    'incident that was patched afterwards is still an incident: a vulnerability that',
    'was silently mitigated was real, and refusing to pay a ransom is still a',
    'ransomware story. Ask whether the article reports the problem or the remedy.',
  ].join('\n'),
};
