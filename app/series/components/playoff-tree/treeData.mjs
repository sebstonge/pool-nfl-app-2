import { validatePlayoffSeason, assertPlayoffRounds } from '../../../../lib/playoffs/context.mjs';
export const ROUNDS = [
  { key: 'wild_card', title: 'Wild Card', short: 'WC' },
  { key: 'divisional', title: 'Divisional', short: 'DIV' },
  { key: 'conference', title: 'Finales de conférence', heading: 'Conférence', short: 'CONF' },
  { key: 'super_bowl', title: 'Super Bowl', short: 'SB' },
];

export function hasCompleteSubmission({ roundId, games, picks, paths, qbPicks, userId }) {
  const currentGames = games.filter(game => game.round_id === roundId);
  const qb = qbPicks.find(row => row.user_id === userId && row.round_id === roundId && row.qb_id);
  // Only a missed game explicitly recorded by the transaction counts as
  // complete without a pick. A partial or stale read must fail closed.
  const missed = new Set(qb?.missed_game_ids ?? []);
  return Boolean(userId && roundId && qb && missed.size < currentGames.length &&
    [...missed].every(id => currentGames.some(game => game.id === id)
      && !picks.some(pick => pick.user_id === userId && pick.game_id === id)) &&
    paths.some(row => row.user_id === userId && row.round_id === roundId && row.team) &&
    currentGames.every(game => missed.has(game.id) || picks.some(pick =>
      pick.user_id === userId && pick.game_id === game.id &&
      [game.away_team, game.home_team].includes(pick.picked_team) &&
      pick.predicted_spread !== null && pick.predicted_spread !== undefined
    )));
}

export function buildRounds({ rounds, games, picks, paths, qbPicks = [] }) {
  return ROUNDS.map(definition => {
    const round = rounds.find(row => row.round_key === definition.key);
    return {
      ...definition,
      id: round?.id,
      games: round ? games.filter(game => game.round_id === round.id).map(game => ({
        ...game,
        missed: qbPicks.some(row => row.round_id === round.id && row.missed_game_ids?.includes(game.id)),
        pick: picks.find(pick => pick.game_id === game.id) || null,
      })) : [],
      path: round ? paths.find(path => path.round_id === round.id) || null : null,
    };
  });
}

// Read-only loader. Games (including TEST-*) are never sent to ESPN.
export async function loadPersonalTree(client, { season, roundId, userId }) {
  validatePlayoffSeason(season);
  async function read(query) {
    const { data, error } = await query;
    if (error) throw error;
    return data || [];
  }
  const rounds = await read(client.from('playoff_rounds').select('*').eq('season', season).order('round_order'));
  assertPlayoffRounds(rounds, season);
  const roundIds = rounds.map(round => round.id);
  if (roundIds.length && !roundIds.includes(roundId)) throw new Error('Ronde hors de la saison demandée.');
  if (!roundIds.length) return { rounds: buildRounds({ rounds: [], games: [], picks: [], paths: [] }), complete: false };
  const [games, paths, qbPicks] = await Promise.all([
    read(client.from('playoff_games').select('*').in('round_id', roundIds).order('game_date')),
    read(client.from('playoff_team_paths').select('*').eq('user_id', userId).in('round_id', roundIds)),
    read(client.from('playoff_qb_picks').select('user_id, round_id, qb_id, missed_game_ids').eq('user_id', userId).in('round_id', roundIds)),
  ]);
  const picks = games.length ? await read(client.from('playoff_picks').select('*').eq('user_id', userId).in('game_id', games.map(game => game.id))) : [];
  return {
    complete: hasCompleteSubmission({ roundId, userId, games, picks, paths, qbPicks }),
    rounds: buildRounds({ rounds, games, picks, paths, qbPicks }),
  };
}
