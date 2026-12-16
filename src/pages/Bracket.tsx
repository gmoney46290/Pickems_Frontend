import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Avatar } from '../components/Avatar';
import { useToast } from '../components/Toast';
import { fireParty, firePick } from '../components/fun';
import { useLeague } from '../lib/league';
import { CONFS, complete, divMatchups, clean, emptyPicks, normPicks, POINTS, results, scoreEntry, UPSET_BONUS, WC_PAIRS, type Entry, type Picks, type Seeds } from '../lib/bracket';
import { fetchNflPlayoffs, fetchNflSeeds, type Conf, type PlayoffGame, type Round } from '../lib/postseason';
import { supabase } from '../lib/supabase';

/**
 * NFL playoff bracket (separate side game). 7 seeds per conference; #1 gets a bye; the NFL
 * re-seeds after the Wild Card round, so Divisional matchups come from each person's own picks.
 * Scoring: a pick scores when that team wins its game in that round (whoever it beat).
 */

const SEASON = new Date().getMonth() < 6 ? new Date().getFullYear() - 1 : new Date().getFullYear();
export function BracketPage() {
  const { me, players } = useLeague();
  const toast = useToast();
  const [season, setSeason] = useState<{ seeds: Seeds; locks_at: string } | null | undefined>(undefined);
  const [projected, setProjected] = useState<Seeds | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [games, setGames] = useState<PlayoffGame[]>([]);
  const [draft, setDraft] = useState<Picks>(emptyPicks());
  const [sbTotal, setSbTotal] = useState('');
  const [viewing, setViewing] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const s = await supabase.from('bracket_seasons').select('*').eq('season', SEASON).maybeSingle();
    if (s.error) return setErr(s.error.message);
    setSeason(s.data ? { seeds: s.data.seeds, locks_at: s.data.locks_at } : null);
    const e = await supabase.from('bracket_entries').select('*').eq('season', SEASON);
    setEntries(((e.data as Entry[]) ?? []).map(x => ({ ...x, picks: normPicks(x.picks) })));
  }, []);

  useEffect(() => {
    load();
    fetchNflSeeds(SEASON).then(setProjected).catch(() => {});
    const refresh = () => fetchNflPlayoffs(SEASON).then(setGames).catch(() => {});
    refresh();
    const ch = supabase.channel('bracket').on('postgres_changes', { event: '*', schema: 'public', table: 'bracket_entries' }, () => load()).subscribe();
    const t = setInterval(refresh, 120_000);
    return () => { supabase.removeChannel(ch); clearInterval(t); };
  }, [load]);

  const mine = entries.find(e => e.player_id === me?.id);
  useEffect(() => {
    if (mine) {
      setDraft(mine.picks);
      setSbTotal(mine.sb_total?.toString() ?? '');
    }
  }, [mine?.player_id, season?.locks_at]); // eslint-disable-line

  const seeds = season?.seeds ?? projected;
  const practice = season === null; // seeds not locked in yet
  const locked = !!season && Date.parse(season.locks_at) <= Date.now();
  const teamById = useMemo(() => new Map(CONFS.flatMap(c => (seeds?.[c] ?? []).map(t => [t.id, t] as const))), [seeds]);
  const seedOf = (id: string) => teamById.get(id)?.seed ?? 99;
  const res = useMemo(() => results(games, seedOf), [games, teamById]); // eslint-disable-line

  const shown = viewing ? entries.find(e => e.player_id === viewing)?.picks ?? emptyPicks() : draft;
  const editable = !viewing && !locked && !!seeds;

  const pick = (mutate: (p: Picks) => void, el?: HTMLElement) => {
    if (!editable || !seeds) return;
    const next = normPicks(JSON.parse(JSON.stringify(draft)));
    mutate(next);
    setDraft(clean(seeds, next));
    if (el) firePick(el);
  };

  const save = async () => {
    if (!me) return toast('Log in first', true);
    if (practice) return toast('Practice mode: saving opens once seeds are locked after Week 18', true);
    const total = sbTotal === '' ? null : Number(sbTotal);
    const { error } = await supabase.from('bracket_entries').upsert({ season: SEASON, player_id: me.id, picks: draft, sb_total: total, updated_at: new Date().toISOString() });
    if (error) return toast(error.message.includes('row-level') ? 'Brackets are locked 🔒' : error.message, true);
    toast(complete(draft) ? '🏆 Bracket saved!' : 'Saved (not finished yet)');
    if (complete(draft)) fireParty();
    load();
  };

  const lockSeeds = async () => {
    setBusy(true);
    try {
      const [s, pg] = await Promise.all([fetchNflSeeds(SEASON), fetchNflPlayoffs(SEASON)]);
      if (s.AFC.length < 7 || s.NFC.length < 7) return toast('ESPN does not have 7 seeds per conference yet', true);
      const unclinched = CONFS.flatMap(c => s[c].filter(t => !t.clinched)).length;
      if (unclinched && !confirm(`${unclinched} seeds haven't clinched yet. Lock these in anyway?`)) return;
      const firstWc = pg.filter(g => g.round === 'wc').map(g => g.kickoff).sort()[0];
      if (!firstWc) return toast("Couldn't find the Wild Card schedule", true);
      const { error } = await supabase.from('bracket_seasons').upsert({ season: SEASON, seeds: s, locks_at: firstWc });
      if (error) throw error;
      toast(`🏈 Seeds locked. Brackets close ${new Date(firstWc).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`);
      load();
    } catch (e: any) {
      toast(e.message ?? String(e), true);
    } finally {
      setBusy(false);
    }
  };

  const board = useMemo(
    () =>
      entries
        .map(e => {
          const pl = players.find(p => p.id === e.player_id);
          const sbGame = games.find(g => g.round === 'sb' && g.live.state === 'post');
          const tiebreak = sbGame && e.sb_total != null ? Math.abs(e.sb_total - (sbGame.live.away + sbGame.live.home)) : null;
          return pl ? { pl, e, ...scoreEntry(e.picks, res), tiebreak, done: complete(e.picks) } : null;
        })
        .filter((x): x is NonNullable<typeof x> => !!x)
        .sort((a, b) => b.pts - a.pts || (a.tiebreak ?? 999) - (b.tiebreak ?? 999) || b.max - a.max),
    [entries, players, res, games],
  );

  if (err) return <div className="card panel" style={{ background: 'var(--loss-bg)' }}>💥 The bracket isn't set up yet ({err}). The commish needs to run the setup SQL.</div>;
  if (season === undefined || !seeds) return <div className="empty" style={{ color: 'white' }}><div className="spinner">🏆</div></div>;

  const TeamBtn = ({ id, round, onPick, opp }: { id: string | null; round: Round | null; onPick?: (el: HTMLElement) => void; opp?: boolean }) => {
    const t = id ? teamById.get(id) : null;
    if (!t) return <div className="br-team empty">{opp ? 'TBD' : '—'}</div>;
    const st = round ? res.status(round, id) : 'pending';
    return (
      <button className={`br-team ${st}`} disabled={!onPick} onClick={e => onPick?.(e.currentTarget)} title={`${t.name} (${t.record})`}>
        <span className="br-seed">{t.seed}</span>
        {t.logo && <img src={t.logo} alt="" />}
        <span className="br-abbr">{t.abbr}</span>
      </button>
    );
  };

  /** One matchup: two teams, the picked winner highlighted. */
  const Matchup = ({ a, b, winner, round, onPick, label }: { a: string | null; b: string | null; winner: string | null; round: Round; onPick: (id: string, el: HTMLElement) => void; label?: string }) => (
    <div className="br-match">
      {label && <div className="br-label">{label}</div>}
      {[a, b].map((id, i) => (
        <div key={i} className={`br-slot ${winner && id === winner ? 'picked' : ''} ${winner && id && id !== winner ? 'faded' : ''}`}>
          <TeamBtn id={id} round={winner === id ? round : null} opp onPick={id && editable ? el => onPick(id, el) : undefined} />
          {winner && id === winner && round && (
            <span className={`br-mark ${res.status(round, id)}`}>{res.status(round, id) === 'win' ? `+${res.pointsFor(round, id)}` : res.status(round, id) === 'loss' ? '✗' : '→'}</span>
          )}
        </div>
      ))}
    </div>
  );

  const confCol = (c: Conf) => {
    const s = seeds[c];
    const p = shown[c];
    const dm = divMatchups(s, p.wc);
    return (
      <div key={c} className="card panel br-conf">
        <div className="sticker" style={{ background: c === 'AFC' ? '#d50a0a' : '#013369', color: 'white', fontSize: 18 }}>{c}</div>
        <div className="br-round">
          <div className="br-round-title">Wild Card <span className="muted">· {POINTS.wc} pts</span></div>
          <div className="br-bye">🛌 #1 {s[0]?.abbr} gets the bye</div>
          {WC_PAIRS.map(([hi, lo], i) => (
            <Matchup key={i} a={s[hi - 1]?.id ?? null} b={s[lo - 1]?.id ?? null} winner={p.wc[i]} round="wc" onPick={(id, el) => pick(n => { n[c].wc[i] = n[c].wc[i] === id ? null : id; }, el)} />
          ))}
        </div>
        <div className="br-round">
          <div className="br-round-title">Divisional <span className="muted">· {POINTS.div} pts</span></div>
          {dm.map(([a, b], i) => (
            <Matchup key={i} a={a} b={b} winner={p.div[i]} round="div" onPick={(id, el) => pick(n => { n[c].div[i] = n[c].div[i] === id ? null : id; }, el)} />
          ))}
        </div>
        <div className="br-round">
          <div className="br-round-title">{c} Championship <span className="muted">· {POINTS.conf} pts</span></div>
          <Matchup a={p.div[0]} b={p.div[1]} winner={p.conf} round="conf" onPick={(id, el) => pick(n => { n[c].conf = n[c].conf === id ? null : id; }, el)} />
        </div>
      </div>
    );
  };

  const viewingEntry = viewing ? entries.find(e => e.player_id === viewing) : null;

  return (
    <div className="bracket">
      <div className="card panel side-hero">
        <div>
          <div className="sticker" style={{ background: 'var(--ink)', color: 'var(--yellow)', fontSize: 24 }}>🏆 Playoff Bracket</div>
          <p style={{ margin: '10px 0 0', fontWeight: 500 }}>
            Pick every NFL playoff game. Points double each round: Wild Card {POINTS.wc}, Divisional {POINTS.div}, Conference {POINTS.conf}, Super Bowl champ {POINTS.sb}.
            A pick scores when your team wins that round, whoever it beats. 🐶 <b>+{UPSET_BONUS} upset bonus</b> every time you call a lower seed winning.
            Tiebreaker: Super Bowl total points.
          </p>
          <p style={{ margin: '6px 0 0', fontSize: 13 }} className="muted">
            {practice
              ? '🧪 Practice mode: these are projected seeds. Brackets open for real once seeds are set after Week 18.'
              : locked
                ? '🔒 Brackets are locked. Scores update live as games finish.'
                : `⏰ Brackets lock ${new Date(season!.locks_at).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} (first Wild Card kickoff).`}
            {!me && <> <Link to="/login">Log in</Link> to make yours.</>}
          </p>
        </div>
        {me?.is_admin && !locked && (
          <button className="btn yellow" disabled={busy} onClick={lockSeeds} title="Save ESPN's current seeds and open brackets until the first Wild Card kickoff">
            🔒 {busy ? 'Locking…' : practice ? 'Lock in seeds' : 'Re-pull seeds'}
          </button>
        )}
      </div>

      {(entries.length > 0 || locked) && (
        <div className="card panel">
          <div className="row wrap" style={{ marginBottom: 8 }}>
            <b className="display">📊 Bracket standings</b>
            {!locked && <span className="muted" style={{ fontSize: 13, fontWeight: 700 }}>Brackets stay hidden until lock. Here's who's in:</span>}
          </div>
          <div className="row wrap" style={{ gap: 8 }}>
            {board.map((r, i) => {
              const champ = r.e.picks.sb ? teamById.get(r.e.picks.sb) : null;
              return (
                <button key={r.pl.id} className={`chip ${viewing === r.pl.id ? 'pink' : i === 0 && r.pts > 0 ? 'yellow' : ''}`} style={{ fontSize: 14, padding: '4px 10px', cursor: locked ? 'pointer' : 'default' }} onClick={() => locked && setViewing(viewing === r.pl.id ? null : r.pl.id)} title={locked ? 'View bracket' : undefined}>
                  <Avatar p={r.pl} size="sm" /> {r.pl.name}
                  {locked ? <> <b>{r.pts}</b><span className="muted"> (max {r.max})</span></> : r.done ? ' ✅' : ' ✏️'}
                  {locked && champ?.logo && <img src={champ.logo} alt="" style={{ width: 18, height: 18 }} title={`Champion: ${champ.abbr}`} />}
                </button>
              );
            })}
          </div>
          {viewingEntry && <div className="muted" style={{ marginTop: 6, fontSize: 13, fontWeight: 700 }}>Viewing {players.find(p => p.id === viewing)?.name}'s bracket · SB total guess: {viewingEntry.sb_total ?? '—'} · <a href="#" onClick={e => { e.preventDefault(); setViewing(null); }}>back to mine</a></div>}
        </div>
      )}

      <div className="br-grid">
        {confCol('AFC')}
        {confCol('NFC')}
      </div>

      <div className="card panel br-sb">
        <div className="br-round-title" style={{ fontSize: 20 }}>🏈 Super Bowl <span className="muted">· {POINTS.sb} pts</span></div>
        <Matchup a={shown.AFC.conf} b={shown.NFC.conf} winner={shown.sb} round="sb" onPick={(id, el) => pick(n => { n.sb = n.sb === id ? null : id; }, el)} />
        {!viewing && (
          <div className="row wrap" style={{ justifyContent: 'center', gap: 10 }}>
            <label className="row" style={{ fontWeight: 700 }}>
              Tiebreaker: total points in the Super Bowl
              <input className="input" style={{ width: 80 }} inputMode="numeric" value={sbTotal} disabled={!editable} onChange={e => setSbTotal(e.target.value.replace(/\D/g, ''))} />
            </label>
            {editable && (
              <button className="btn primary" onClick={save} disabled={!me}>
                {practice ? '🧪 Practice (saving opens after Week 18)' : complete(draft) ? '💾 Save bracket' : `💾 Save (${CONFS.reduce((n, c) => n + draft[c].wc.filter(Boolean).length + draft[c].div.filter(Boolean).length + (draft[c].conf ? 1 : 0), 0) + (draft.sb ? 1 : 0)}/13 picked)`}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
