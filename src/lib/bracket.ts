import type { Conf, PlayoffGame, Round, SeedTeam } from './postseason';

// NFL bracket rules: picks, re-seeding, and scoring.

export const CONFS: Conf[] = ['AFC', 'NFC'];
export const POINTS: Record<Round, number> = { wc: 2, div: 4, conf: 8, sb: 16 };
export const UPSET_BONUS = 2;
export const WC_PAIRS: [number, number][] = [[2, 7], [3, 6], [4, 5]];

export type Seeds = Record<Conf, SeedTeam[]>;
export interface ConfPicks { wc: (string | null)[]; div: (string | null)[]; conf: string | null }
export interface Picks { AFC: ConfPicks; NFC: ConfPicks; sb: string | null }
export interface Entry { season: number; player_id: string; picks: Picks; sb_total: number | null }

export const emptyConf = (): ConfPicks => ({ wc: [null, null, null], div: [null, null], conf: null });
export const emptyPicks = (): Picks => ({ AFC: emptyConf(), NFC: emptyConf(), sb: null });
export const normPicks = (p: any): Picks => ({
  AFC: { ...emptyConf(), ...(p?.AFC ?? {}) },
  NFC: { ...emptyConf(), ...(p?.NFC ?? {}) },
  sb: p?.sb ?? null,
});

/** Divisional matchups from someone's Wild Card picks: #1 hosts the lowest seed left. */
export function divMatchups(seeds: SeedTeam[], wc: (string | null)[]): [string | null, string | null][] {
  const one = seeds[0]?.id ?? null;
  if (wc.some(x => !x)) return [[one, null], [null, null]];
  const seedOf = (id: string) => seeds.find(s => s.id === id)?.seed ?? 99;
  const rest = (wc as string[]).slice().sort((a, b) => seedOf(a) - seedOf(b));
  return [[one, rest[2]], [rest[0], rest[1]]];
}

/** Drop picks that no longer fit after an earlier pick changed. */
export function clean(seeds: Seeds, p: Picks): Picks {
  const out = normPicks(p);
  for (const c of CONFS) {
    const m = divMatchups(seeds[c], out[c].wc);
    out[c].div = out[c].div.map((w, i) => (w && m[i].includes(w) ? w : null));
    if (out[c].conf && !out[c].div.includes(out[c].conf)) out[c].conf = null;
  }
  if (out.sb && out.sb !== out.AFC.conf && out.sb !== out.NFC.conf) out.sb = null;
  return out;
}

export const complete = (p: Picks) => CONFS.every(c => p[c].wc.every(Boolean) && p[c].div.every(Boolean) && p[c].conf) && !!p.sb;

/** Results: who won each round, who's out, and how to score a pick. */
export function results(games: PlayoffGame[], seedOf: (id: string) => number) {
  const won = new Map<Round, Map<string, PlayoffGame>>();
  const out = new Set<string>();
  for (const g of games) {
    if (!g.winnerId) continue;
    if (!won.has(g.round)) won.set(g.round, new Map());
    won.get(g.round)!.set(g.winnerId, g);
    const loser = g.winnerId === g.homeId ? g.awayId : g.homeId;
    if (loser) out.add(loser);
  }
  const status = (round: Round, team: string | null): 'win' | 'loss' | 'pending' => {
    if (!team) return 'pending';
    if (won.get(round)?.has(team)) return 'win';
    return out.has(team) ? 'loss' : 'pending';
  };
  const pointsFor = (round: Round, team: string | null) => {
    if (status(round, team) !== 'win') return 0;
    const g = won.get(round)!.get(team!)!;
    const loser = g.winnerId === g.homeId ? g.awayId : g.homeId;
    const upset = loser != null && seedOf(team!) > seedOf(loser);
    return POINTS[round] + (upset ? UPSET_BONUS : 0);
  };
  return { status, pointsFor, out };
}

export function scoreEntry(p: Picks, r: ReturnType<typeof results>) {
  let pts = 0, max = 0;
  const add = (round: Round, team: string | null) => {
    pts += r.pointsFor(round, team);
    if (team && r.status(round, team) !== 'loss') max += r.status(round, team) === 'win' ? r.pointsFor(round, team) : POINTS[round];
  };
  for (const c of CONFS) {
    p[c].wc.forEach(t => add('wc', t));
    p[c].div.forEach(t => add('div', t));
    add('conf', p[c].conf);
  }
  add('sb', p.sb);
  return { pts, max };
}

