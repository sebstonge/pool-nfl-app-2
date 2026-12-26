import { RoundError } from './rounds.mjs';
import { finalWinner } from './scoring.mjs';

const normalized = value => String(value ?? '').trim().toLowerCase();
function ratingNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()))) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 158.3 ? n : null;
}

// Keep an incomplete passer in order. Removing him would turn an ESPN delay
// into an apparent absence and credit another athlete.
export function summaryQuarterbacks(summary, teamName, teamId) {
  const boxes = (summary?.boxscore?.players ?? []).filter(({team}) =>
    teamId != null ? String(team?.id) === String(teamId) :
      [team?.shortDisplayName, team?.displayName, team?.name].some(name => normalized(name) === normalized(teamName)));
  if (boxes.length !== 1) throw new RoundError('Équipe absente ou ambiguë dans les statistiques ESPN.');
  const passing = boxes[0].statistics?.filter(c => c.name === 'passing' || c.displayName === 'Passing');
  const index = passing?.[0]?.labels?.findIndex(label => ['RTG','RAT','RATE'].includes(String(label).toUpperCase()));
  if (passing?.length !== 1 || !(index >= 0) || !Array.isArray(passing[0].athletes))
    throw new RoundError('Statistiques de passe incomplètes.');
  return passing[0].athletes.map(row => ({
    id: row.athlete?.id, name: row.athlete?.displayName, rating: ratingNumber(row.stats?.[index]),
  }));
}

export function selectRegularPasser(selected, players) {
  const ids = new Set();
  if (!players.length) throw new RoundError('Aucun rating de passeur disponible.');
  for (const {id, name} of players) {
    if (!/^\d{1,18}$/.test(String(id)) || !normalized(name) || ids.has(String(id)))
      throw new RoundError('Identité du passeur absente ou ambiguë.');
    ids.add(String(id));
  }
  const matches = players.filter(player => selected.espn_athlete_id
    ? String(player.id) === String(selected.espn_athlete_id)
    : normalized(selected.name) && normalized(player.name).includes(normalized(selected.name)));
  if (matches.length > 1) throw new RoundError('Plusieurs passeurs correspondent au choix.');
  const actual = matches[0] ?? players[0];
  const rating = ratingNumber(actual.rating);
  if (rating === null) throw new RoundError('Rating QB incomplet.');
  return {actual: {...actual, rating}, fallback: !matches.length};
}

export function resolveQB(selected, players, game) {
  if (!finalWinner(game)) throw new RoundError('Rating réservé aux matchs FINAL.');
  const {actual, fallback} = selectRegularPasser(selected, players);
  return {
    selected_qb_id: selected.id, selected_espn_athlete_id: selected.espn_athlete_id,
    selected_qb_name: selected.name, actual_espn_athlete_id: String(actual.id),
    actual_qb_name: actual.name, team: selected.team, passer_rating: actual.rating,
    consumed: !fallback, dnp: fallback, game_id: game.id,
    participation: fallback ? 'regular_passing_fallback' : 'regular_selected_passer',
  };
}
