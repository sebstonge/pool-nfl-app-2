// Match locks and the observer freeze have different deadlines. The RPC makes
// the final decision using the database clock after acquiring the round lock.
export function isPickable(game, nowMs = Date.now()) {
  return game?.game_status === 'pre' && Date.parse(game.game_date) > nowMs;
}

export function remainingGames(games, nowMs = Date.now()) {
  return games.filter(game => isPickable(game, nowMs));
}

export function selectedQuarterback(pick, catalog = pick?.qbs) {
  if (!pick) return null;
  const { selected_qb_name: name, selected_espn_athlete_id: athlete, selected_team: team } = pick;
  // Only legacy records can lack all three fields. An incomplete snapshot is
  // never repaired from a newly assigned starter.
  if ([name, athlete, team].every(value => value == null)) return catalog ?? null;
  if (!name || !team || !athlete) return null;
  return { ...catalog, id: pick.qb_id, name, espn_athlete_id: String(athlete), team };
}
