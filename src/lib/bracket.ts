import type { CfpGame, CfpRound, SeedTeam } from './postseason';

// College Football Playoff bracket rules: 12 teams, fixed bracket (no re-seeding).

export const POINTS: Record<CfpRound, number> = { fr: 2, qf: 4, sf: 8, final: 16 };
export const UPSET_BONUS = 2;

/** Bracket quarters, top to bottom: [bye seed, first-round home seed, first-round away seed]. */
export const QUADS: [number, number, number][] = [
  [1, 8, 9],
  [4, 5, 12],
  [2, 7, 10],
  [3, 6, 11],
];
// Semifinal i = winners of quarters 2i and 2i+1 (1/8/9 v 4/5/12, 2/7/10 v 3/6/11).

export interface Picks { fr: (string | null)[]; qf: (string | null)[]; sf: (string | null)[]; champ: string | null }
export interface Entry { season: number; player_id: string; picks: Picks; sb_total: number | null }

export const emptyPicks = (): Picks => ({ fr: [null, null, null, null], qf: [null, null, null, null], sf: [null, null], champ: null });
export const normPicks = (p: any): Picks => {
  const e = emptyPicks();
  return { fr: p?.fr ?? e.fr, qf: p?.qf ?? e.qf, sf: p?.sf ?? e.sf, champ: p?.champ ?? null };
};

export const bySeed = (seeds: SeedTeam[], n: number) => seeds.find(s => s.seed === n)?.id ?? null;

/** The two teams in each quarterfinal, given someone's first-round picks. */
export const qfTeams = (seeds: SeedTeam[], p: Picks, i: number): [string | null, string | null] => [bySeed(seeds, QUADS[i][0]), p.fr[i]];

/** Drop picks that no longer fit after an earlier pick changed. */
export function clean(seeds: SeedTeam[], p: Picks): Picks {
  const out = normPicks(JSON.parse(JSON.stringify(p)));
  out.qf = out.qf.map((w, i) => (w && qfTeams(seeds, out, i).includes(w) ? w : null));
  out.sf = out.sf.map((w, i) => (w && [out.qf[2 * i], out.qf[2 * i + 1]].includes(w) ? w : null));
  if (out.champ && !out.sf.includes(out.champ)) out.champ = null;
  return out;
}

export const pickedCount = (p: Picks) => [...p.fr, ...p.qf, ...p.sf, p.champ].filter(Boolean).length; // of 11
export const complete = (p: Picks) => pickedCount(p) === 11;

/** Who won each round, who's out, and how a pick scores (it scores when that team wins that round). */
export function results(games: CfpGame[], seedOf: (id: string) => number) {
  const won = new Map<CfpRound, Map<string, CfpGame>>();
  const out = new Set<string>();
  for (const g of games) {
    if (!g.winnerId) continue;
    if (!won.has(g.round)) won.set(g.round, new Map());
    won.get(g.round)!.set(g.winnerId, g);
    const loser = g.winnerId === g.homeId ? g.awayId : g.homeId;
    if (loser) out.add(loser);
  }
  const status = (round: CfpRound, team: string | null): 'win' | 'loss' | 'pending' => {
    if (!team) return 'pending';
    if (won.get(round)?.has(team)) return 'win';
    return out.has(team) ? 'loss' : 'pending';
  };
  const pointsFor = (round: CfpRound, team: string | null) => {
    if (status(round, team) !== 'win') return 0;
    const g = won.get(round)!.get(team!)!;
    const loser = g.winnerId === g.homeId ? g.awayId : g.homeId;
    return POINTS[round] + (loser != null && seedOf(team!) > seedOf(loser) ? UPSET_BONUS : 0);
  };
  return { status, pointsFor };
}

export function scoreEntry(p: Picks, r: ReturnType<typeof results>) {
  let pts = 0, max = 0;
  const add = (round: CfpRound, team: string | null) => {
    pts += r.pointsFor(round, team);
    const st = r.status(round, team);
    if (team && st !== 'loss') max += st === 'win' ? r.pointsFor(round, team) : POINTS[round];
  };
  p.fr.forEach(t => add('fr', t));
  p.qf.forEach(t => add('qf', t));
  p.sf.forEach(t => add('sf', t));
  add('final', p.champ);
  return { pts, max };
}
