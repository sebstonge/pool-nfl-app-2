import {selectRegularPasser, summaryQuarterbacks} from '../../../lib/playoffs/qbResults.mjs';
import {remainingGames} from '../../../lib/playoffs/submissions.mjs';
import {hasCompleteSubmission} from '../components/playoff-tree/treeData.mjs';
import {processedPlayoffResults} from '../components/public-pages/processedResults.mjs';

export function pendingPlayoffPlayers(players, submission) {
  return players.filter(player=>!hasCompleteSubmission({...submission,userId:player.id}))
    .sort((a,b)=>(a.real_name||a.display_name||'').localeCompare(b.real_name||b.display_name||'','fr'));
}
export async function loadRoundSubmissions(client,roundId,games) {
  async function read(query){const {data,error}=await query;if(error)throw error;return data||[];}
  const gameIds=games.filter(g=>g.round_id===roundId).map(g=>g.id);
  const [picks,qbPicks,paths]=await Promise.all([
    gameIds.length?read(client.from('playoff_picks').select('user_id,game_id,picked_team,predicted_spread').in('game_id',gameIds)):[],
    read(client.from('playoff_qb_picks').select('user_id,round_id,qb_id,missed_game_ids').eq('round_id',roundId)),
    read(client.from('playoff_team_paths').select('user_id,round_id,team').eq('round_id',roundId)),
  ]);
  return {roundId,games,picks,qbPicks,paths};
}
export function playoffQbAverages(data) {
  return Object.fromEntries(processedPlayoffResults(data).qbRows
    .filter(row=>row.qb.espn_athlete_id!=null)
    .map(row=>[String(row.qb.espn_athlete_id),row.average]));
}

export function usedQuarterbacks(history) {
  const used = new Map();
  for (const row of history) {
    const result = row.qb_result;
    if (!row.qb_consumed || !result?.actual_espn_athlete_id) continue;
    const id = String(result.actual_espn_athlete_id);
    used.set(id, {id, name:result.actual_qb_name, team:result.team});
  }
  return [...used.values()];
}

export function futureGames(games, clock, live, now) {
  if (!clock?.eligible_game_ids) return [];
  return remainingGames(games, now).filter(game =>
    clock.eligible_game_ids.includes(game.id) &&
    !['in', 'post'].includes(live[game.id]?.status?.state));
}

export function pathOptions(remaining, byes, survivor) {
  if (survivor) return [survivor];
  return [...new Set([...remaining.flatMap(g => [g.away_team, g.home_team]), ...byes])]
    .filter(Boolean).sort((a,b) => a.localeCompare(b, 'fr'));
}

export function selectionStillValid(quarterback, roster) {
  return !!quarterback?.espn_athlete_id && roster.some(q =>
    q.id === quarterback.id && q.team === quarterback.team &&
    String(q.espn_athlete_id) === String(quarterback.espn_athlete_id));
}


// The same passer rules as the official publication. A provider delay leaves
// the row pending instead of manufacturing a replacement or a zero rating.
export function liveRoundPasser(game, selected, summary) {
  if (!selected || ![game.away_team, game.home_team].includes(selected.team)) return null;
  try {
    const {actual} = selectRegularPasser(selected, summaryQuarterbacks(summary, selected.team));
    return {athleteId:String(actual.id), name:actual.name, rating:actual.rating};
  } catch {
    return null;
  }
}

export function validStarter(row) {
  return Boolean(row.name?.trim() && /^[0-9]{1,18}$/.test(String(row.espn_athlete_id)));
}
