import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Avatar } from '../components/Avatar';
import { KeyPlayers } from '../components/KeyPlayers';
import { TeamForm } from '../components/TeamForm';
import { VegasChip } from '../components/VegasChip';
import { useToast } from '../components/Toast';
import { defaultWeek, weekTitle, WeekTabs } from '../components/WeekTabs';
import { fireDD, fireScore } from '../components/fun';
import { useLeague } from '../lib/league';
import { fmtSpread, isLocked, weekLocked } from '../lib/scoring';
import type { Game, Pick, Player, Team } from '../lib/types';

/**
 * Bulk entry: an admin fills in everybody's picks (e.g. the group huddled in Josh's office).
 * Any logged-in player can watch and edit their own row. Grid view for the whole week, or one game at a time for going around the room.
 */
export function PickPartyPage() {
  const { me, ready, weeks, games, picks, players, teams, savePick, allDD } = useLeague();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [weekId, setWeekId] = useState<number | null>(() => Number(params.get('week')) || null);
  const [view, setView] = useState<'room' | 'grid'>(() => (params.get('view') === 'grid' ? 'grid' : 'room'));
  const [idx, setIdx] = useState(0);
  const [override, setOverride] = useState(false);
  const [scoreEdit, setScoreEdit] = useState<{ gid: number; pid: string; a: string; h: string } | null>(null);

  const partyWeeks = weeks.filter(w => w.status !== 'final');
  useEffect(() => {
    if (weekId == null || !weeks.some(w => w.id === weekId)) setWeekId(defaultWeek(partyWeeks.length ? partyWeeks : weeks, games));
  }, [weeks.length, games.length]); // eslint-disable-line

  const week = weeks.find(w => w.id === weekId);
  const weekGames = useMemo(
    () => games.filter(g => g.week_id === weekId).sort((a, b) => (a.league === b.league ? a.sort - b.sort || a.kickoff.localeCompare(b.kickoff) : a.league === 'cfb' ? -1 : 1)),
    [games, weekId],
  );
  const pickMap = useMemo(() => new Map(picks.map(p => [`${p.game_id}:${p.player_id}`, p])), [picks]);
  const pickOf = (gid: number, pid: string) => pickMap.get(`${gid}:${pid}`);

  // Deep link from a game card / the Board: /party?week=4&game=123 opens that game.
  const appliedGame = useRef<number | null>(null);
  useEffect(() => {
    const gid = Number(params.get('game'));
    if (!gid || appliedGame.current === gid) return;
    const i = weekGames.findIndex(g => g.id === gid);
    if (i >= 0) {
      appliedGame.current = gid;
      setIdx(i);
      setView('room');
      window.scrollTo({ top: 0 });
    }
  }, [params, weekGames]);

  const game = weekGames[Math.min(idx, weekGames.length - 1)];

  useEffect(() => {
    if (view !== 'room') return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === 'INPUT') return;
      if (e.key === 'ArrowRight') setIdx(i => Math.min(i + 1, weekGames.length - 1));
      if (e.key === 'ArrowLeft') setIdx(i => Math.max(i - 1, 0));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view, weekGames.length]);

  if (!week) return <div className="card empty"><div className="big">🎉</div><p>No weeks to party on yet.</p></div>;

  const editable = (g: Game) => (override && !!me?.is_admin) || !isLocked(g, Date.now(), week);
  // Everyone can watch the party; admins can fill in anyone, players only themselves.
  const canEditPlayer = (p: Player) => !!me && (me.is_admin || me.id === p.id);
  const guard = (p: Player) => {
    if (canEditPlayer(p)) return true;
    toast(`Only ${p.name} (or an admin) can change ${p.name}'s picks`, true);
    return false;
  };

  const save = async (g: Game, pid: string, patch: Partial<Pick>) => {
    try {
      await savePick(g.id, patch, pid);
      return true;
    } catch (e: any) {
      toast(e.message, true);
      return false;
    }
  };

  const setTeam = (g: Game, p: Player, teamId: string) => {
    if (!guard(p)) return;
    if (!editable(g)) return toast('Locked 🔒 (flip on "edit locked games" to fix it)', true);
    const cur = pickOf(g.id, p.id);
    // click the same team again to clear it
    if (cur?.pick_team_id === teamId) return save(g, p.id, { pick_team_id: null, is_dd: false });
    save(g, p.id, { pick_team_id: teamId });
  };

  const toggleDD = async (g: Game, p: Player, el: HTMLElement) => {
    if (!guard(p)) return;
    if (!editable(g)) return toast('Locked 🔒', true);
    const cur = pickOf(g.id, p.id);
    if (cur?.is_dd) return save(g, p.id, { is_dd: false });
    if (!cur?.pick_team_id) return toast(`${p.name} needs a side before doubling down`, true);
    // out of double downs for this league: move one off a game that hasn't locked
    const others = weekGames.filter(x => x.id !== g.id && x.league === g.league && pickOf(x.id, p.id)?.is_dd);
    if (others.length >= (week.dd_per_league ?? 1)) {
      const other = others.find(x => editable(x));
      if (!other) return toast(`${p.name}'s ${g.league === 'nfl' ? 'pro' : 'college'} double downs are already locked in`, true);
      if (!(await save(other, p.id, { is_dd: false }))) return;
    }
    if (await save(g, p.id, { is_dd: true })) fireDD(el);
  };

  const openScore = (g: Game, p: Player) => {
    if (!guard(p)) return;
    if (!editable(g)) return toast('Locked 🔒', true);
    const cur = pickOf(g.id, p.id);
    const used = weekGames.filter(x => x.id !== g.id && pickOf(x.id, p.id)?.score_away != null).length;
    if (cur?.score_away == null && used >= week.score_picks) return toast(`${p.name} is out of score calls (${week.score_picks})`, true);
    setScoreEdit({ gid: g.id, pid: p.id, a: cur?.score_away?.toString() ?? '', h: cur?.score_home?.toString() ?? '' });
  };

  const commitScore = async (g: Game, clear = false) => {
    if (!scoreEdit) return;
    const { pid, a, h } = scoreEdit;
    if (clear) {
      setScoreEdit(null);
      return save(g, pid, { score_away: null, score_home: null });
    }
    const na = parseInt(a), nh = parseInt(h);
    if (isNaN(na) || isNaN(nh)) return toast('Two numbers please', true);
    setScoreEdit(null);
    if (await save(g, pid, { score_away: na, score_home: nh })) fireScore();
  };

  const progress = (p: Player) => {
    const ps = weekGames.map(g => pickOf(g.id, p.id));
    return {
      picked: ps.filter(x => x?.pick_team_id).length,
      cfbDD: weekGames.filter(g => g.league === 'cfb' && pickOf(g.id, p.id)?.is_dd).length,
      nflDD: weekGames.filter(g => g.league === 'nfl' && pickOf(g.id, p.id)?.is_dd).length,
      calls: ps.filter(x => x?.score_away != null).length,
    };
  };
  const hasCfb = weekGames.some(g => g.league === 'cfb'), hasNfl = weekGames.some(g => g.league === 'nfl');

  const scoreEditor = (g: Game, away: Team, home: Team, big = false) =>
    scoreEdit && scoreEdit.gid === g.id ? (
      <span className="row" style={{ gap: 4 }}>
        <input className="input" style={{ width: big ? 56 : 44, padding: 3, textAlign: 'center' }} placeholder={away.abbr} inputMode="numeric" autoFocus value={scoreEdit.a} onChange={e => setScoreEdit({ ...scoreEdit, a: e.target.value.replace(/\D/g, '') })} />
        <input className="input" style={{ width: big ? 56 : 44, padding: 3, textAlign: 'center' }} placeholder={home.abbr} inputMode="numeric" value={scoreEdit.h} onChange={e => setScoreEdit({ ...scoreEdit, h: e.target.value.replace(/\D/g, '') })} onKeyDown={e => { if (e.key === 'Enter') commitScore(g); if (e.key === 'Escape') setScoreEdit(null); }} />
        <button className="btn small primary" onClick={() => commitScore(g)}>✓</button>
        <button className="btn small" onClick={() => commitScore(g, true)} title="remove">✕</button>
      </span>
    ) : null;

  const teamPickBtn = (g: Game, p: Player, t: Team, big: boolean) => {
    const on = pickOf(g.id, p.id)?.pick_team_id === t.id;
    return (
      <button
        className={`party-team ${on ? 'on' : ''} ${big ? 'big' : ''}`}
        style={on ? ({ ['--team' as any]: t.color ?? '#ffd23f' }) : undefined}
        onClick={() => setTeam(g, p, t.id)}
        title={`${p.name}: ${t.name}`}
      >
        {t.logo ? <img src={t.logo} alt="" /> : null}
        <span>{t.abbr}</span>
        <span className="pt-spread">{fmtSpread(t.id === g.home_team_id ? Number(g.home_spread) : -Number(g.home_spread))}</span>
      </button>
    );
  };

  const extras = (g: Game, p: Player, away: Team, home: Team, big: boolean) => {
    const pk = pickOf(g.id, p.id);
    const editingThis = scoreEdit?.gid === g.id && scoreEdit.pid === p.id;
    return (
      <>
        {allDD(g.week_id, p.id) ? (
          <span className="party-icon on" title="All-DD week: every pick is a double down">🔥</span>
        ) : (
          <button className={`party-icon ${pk?.is_dd ? 'on' : ''}`} onClick={e => toggleDD(g, p, e.currentTarget)} title="double down">🔥</button>
        )}
        {editingThis ? (
          scoreEditor(g, away, home, big)
        ) : (
          <button className={`party-icon ${pk?.score_away != null ? 'on-score' : ''}`} onClick={() => openScore(g, p)} title="score call (away-home)">
            🎯{pk?.score_away != null && <small>{pk.score_away}-{pk.score_home}</small>}
          </button>
        )}
      </>
    );
  };

  const header = (
    <>
      <WeekTabs weeks={weeks} games={games} value={weekId} onChange={id => { setWeekId(id); setIdx(0); setParams({ week: String(id) }); }} />
      <div className="card panel row wrap" style={{ marginBottom: 12 }}>
        <div className="sticker" style={{ background: 'var(--pink)', color: 'white', fontSize: 20 }}>🎉 Pick Party · {weekTitle(week)}</div>
        <div className="grow" />
        <button className={`btn small ${view === 'room' ? 'primary' : ''}`} onClick={() => setView('room')}>🎤 One game at a time</button>
        <button className={`btn small ${view === 'grid' ? 'primary' : ''}`} onClick={() => setView('grid')}>🧮 Whole grid</button>
        {me?.is_admin && (
          <label className="row" style={{ fontWeight: 700, fontSize: 13 }}>
            <input type="checkbox" checked={override} onChange={e => setOverride(e.target.checked)} /> 🔓 edit locked games
          </label>
        )}
      </div>
      {week.status === 'draft' && <p className="chip yellow">✏️ This week is still a draft. Open it in Admin when you're done.</p>}
      {weekLocked(week) && <p className="chip dark">🔒 Picks are locked for this week{me?.is_admin ? ' — tick "edit locked games" to fix something' : ''}.</p>}
      <div className="party-progress">
        {players.map(p => {
          const pr = progress(p);
          const ddMax = week.dd_per_league ?? 1;
          const done = pr.picked === weekGames.length && (!hasCfb || pr.cfbDD >= ddMax) && (!hasNfl || pr.nflDD >= ddMax);
          return (
            <div key={p.id} className={`card party-prog ${done ? 'done' : ''}`}>
              <div className="row"><Avatar p={p} size="sm" /> <b>{p.name}</b>{done && ' ✅'}</div>
              <div className="muted" style={{ fontSize: 12, fontWeight: 700 }}>
                {pr.picked}/{weekGames.length} · {hasCfb && `🎓🔥${ddMax > 1 ? `${pr.cfbDD}/${ddMax}` : pr.cfbDD ? '✓' : '–'} `}{hasNfl && `🏟️🔥${ddMax > 1 ? `${pr.nflDD}/${ddMax}` : pr.nflDD ? '✓' : '–'} `}· 🎯{pr.calls}/{week.score_picks}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );

  if (!weekGames.length) return <>{header}<div className="card empty"><p>No games in this week yet.</p></div></>;

  if (view === 'room' && game) {
    const away = teams.get(game.away_team_id)!, home = teams.get(game.home_team_id)!;
    const nAway = players.filter(p => pickOf(game.id, p.id)?.pick_team_id === away.id).length;
    const nHome = players.filter(p => pickOf(game.id, p.id)?.pick_team_id === home.id).length;
    const locked = isLocked(game, Date.now(), week);
    return (
      <>
        {header}
        <div className="game-strip">
          {weekGames.map((g, i) => {
            const all = players.every(p => pickOf(g.id, p.id)?.pick_team_id);
            return (
              <button key={g.id} className={`strip-pill ${i === idx ? 'active' : ''} ${all ? 'done' : ''}`} onClick={() => setIdx(i)}>
                {teams.get(g.away_team_id)?.abbr}@{teams.get(g.home_team_id)?.abbr}{all ? ' ✓' : ''}
              </button>
            );
          })}
        </div>
        <div className="card panel room">
          <div className="room-head">
            <button className="btn" disabled={idx === 0} onClick={() => setIdx(i => i - 1)}>←<span className="hide-sm"> Prev</span></button>
            <div className="room-matchup">
              {[away, home].map((t, i) => {
                const isHome = i === 1;
                const rank = isHome ? game.home_rank : game.away_rank;
                const record = isHome ? game.home_record : game.away_record;
                return (
                  <div key={t.id} className="room-team" style={{ order: isHome ? 2 : 0 }}>
                    {t.logo && <img src={t.logo} alt="" />}
                    <b>{rank ? <span className="team-rank">#{rank}</span> : null}{t.short_name}</b>
                    {record && <span className="team-record">{record}</span>}
                    <span className="room-spread">{fmtSpread(isHome ? Number(game.home_spread) : -Number(game.home_spread))}</span>
                  </div>
                );
              })}
              <div className="display muted" style={{ order: 1 }}>@</div>
            </div>
            <button className="btn" disabled={idx >= weekGames.length - 1} onClick={() => setIdx(i => i + 1)}><span className="hide-sm">Next </span>→</button>
          </div>
          <div className="center"><VegasChip game={game} away={away} home={home} /></div>
          <div className="room-form">
            <TeamForm team={away} game={game} season={week.season} />
            <TeamForm team={home} game={game} season={week.season} />
          </div>
          <KeyPlayers game={game} away={away} home={home} season={week.season} />
          <div className="center muted" style={{ fontWeight: 700 }}>
            {game.league === 'nfl' ? '🏟️ Pro' : '🎓 College'} · game {idx + 1} of {weekGames.length} · {new Date(game.kickoff).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}
            {game.broadcast && <> · <span className="tv-chip">📺 {game.broadcast}</span></>}
            {locked ? ' · 🔒 locked' : ''}
          </div>
          <div className="split-bar" style={{ width: '100%', height: 12, margin: '6px 0 4px' }}>
            <div style={{ flex: nAway || 0.0001, background: away.color ?? '#888' }} />
            <div style={{ flex: nHome || 0.0001, background: home.color ?? '#ccc' }} />
          </div>
          <div className="row" style={{ justifyContent: 'space-between', fontWeight: 700, fontSize: 13 }}>
            <span>{away.abbr}: {nAway}</span><span>{home.abbr}: {nHome}</span>
          </div>
          <div className="room-rows">
            {players.map(p => (
              <div key={p.id} className="room-row">
                <div className="row rr-who" style={{ minWidth: 120 }}><Avatar p={p} /> <b>{p.name}</b></div>
                <div className="row rr-teams" style={{ gap: 8 }}>
                  {teamPickBtn(game, p, away, true)}
                  {teamPickBtn(game, p, home, true)}
                </div>
                <div className="row rr-extras" style={{ gap: 6 }}>{extras(game, p, away, home, true)}</div>
              </div>
            ))}
          </div>
          <p className="muted center" style={{ fontSize: 12, marginBottom: 0 }}>Tip: ← / → keys flip games. Click a team again to clear it.</p>
        </div>
      </>
    );
  }

  return (
    <>
      {header}
      <div className="board-wrap">
        <table className="board party-grid">
          <thead>
            <tr>
              <th className="game-col">Game</th>
              {players.map(p => <th key={p.id}><div className="row" style={{ justifyContent: 'center', gap: 4 }}><Avatar p={p} size="sm" /> {p.name}</div></th>)}
            </tr>
          </thead>
          <tbody>
            {weekGames.map(g => {
              const away = teams.get(g.away_team_id)!, home = teams.get(g.home_team_id)!;
              return (
                <tr key={g.id} style={!editable(g) ? { opacity: 0.55 } : undefined}>
                  <td className="game-col">
                    <div style={{ fontWeight: 700 }}>
                      {g.away_rank ? <span className="team-rank">#{g.away_rank}</span> : null}{away.abbr} @ {g.home_rank ? <span className="team-rank">#{g.home_rank}</span> : null}{home.abbr}
                      {isLocked(g, Date.now(), week) && ' 🔒'}
                    </div>
                    <div className="grid-line">{Number(g.home_spread) <= 0 ? home.abbr : away.abbr} {fmtSpread(-Math.abs(Number(g.home_spread)))}</div>
                    {(g.away_record || g.home_record) && <div className="muted" style={{ fontSize: 11, fontWeight: 700 }}>{g.away_record ?? '–'} · {g.home_record ?? '–'}</div>}
                    {g.broadcast && <div className="muted" style={{ fontSize: 11, fontWeight: 700 }}>📺 {g.broadcast}</div>}
                    <VegasChip game={g} away={away} home={home} />
                  </td>
                  {players.map(p => (
                    <td key={p.id} style={!canEditPlayer(p) ? { opacity: 0.8 } : undefined}>
                      <div className="party-cell">
                        {teamPickBtn(g, p, away, false)}
                        {teamPickBtn(g, p, home, false)}
                        {extras(g, p, away, home, false)}
                      </div>
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
