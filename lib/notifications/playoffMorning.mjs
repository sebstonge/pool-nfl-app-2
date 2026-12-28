import {dateOf,summaryMessage} from './resultMessage.mjs';
import { gameUpdate } from '../playoffs/roundEspn.mjs';
import { official } from '../playoffs/rounds.mjs';
import { adjustedPoints, applyQBRating, finalWinner } from '../playoffs/scoring.mjs';
import { competitionRanks } from '../playoffs/rankings.mjs';
import { resolveQB } from '../playoffs/qbResults.mjs';
import { finalRatingMessage } from './teamFrench.mjs';

// Read-only. Never call the Admin scoring or round-transition RPCs here.
async function completed(game,state,season,fetcher) {
  let summary;
  try {
    const patch=await gameUpdate(game,{season,seeds:state.seeds,teams:state.teams,
      fetcher:async (url,options)=>{
        const response=await fetcher(url,{...options,signal:AbortSignal.timeout(6000)});
        if (!response.ok) return response;
        summary=await response.json();
        return {ok:true,json:async()=>summary};
      }});
    const verified={...game,...patch};
    if (finalWinner(verified)) return {game:verified,summary};
  } catch { /* A previously confirmed final remains usable without a new rating. */ }
  return {game};
}

function verifiedQb(pick,finished,seeds) {
  const team=pick.selected_team;
  const row=finished.find(({game})=>[game.home_team,game.away_team].includes(team));
  if (!row?.summary || !pick.selected_espn_athlete_id) return null;
  try {
    // The legacy scorer coerces blank strings to zero. Check the raw value
    // before passing it to either version of the round scorer.
    const teamId=seeds.find(s=>s.team===team)?.espn_team_id;
    const boxes=row.summary.boxscore.players.filter(b=>String(b.team?.id)===teamId);
    if (boxes.length!==1) return null;
    const passing=boxes[0].statistics.filter(c=>c.name==='passing'||c.displayName==='Passing');
    if (passing.length!==1) return null;
    const index=passing[0].labels.findIndex(l=>['RTG','RAT','RATE'].includes(String(l).toUpperCase()));
    if (index<0) return null;
    const players=passing[0].athletes.map(r=>({id:r.athlete?.id,name:r.athlete?.displayName,rating:r.stats?.[index]}));
    if (!players.length || players.some(p=>!/^\d{1,18}$/.test(String(p.id))||!p.name?.trim()) ||
        new Set(players.map(p=>String(p.id))).size!==players.length) return null;
    const passer=players.find(p=>String(p.id)===String(pick.selected_espn_athlete_id))??players[0];
    if (!/^\d+(\.\d+)?$/.test(String(passer.rating).trim())) return null;
    const selected={id:pick.qb_id,name:pick.selected_qb_name,team,espn_athlete_id:pick.selected_espn_athlete_id};
    return resolveQB(selected,players,row.game);
  } catch { return null; }
}

function provisionalRows(state,round,finished) {
  const games=finished.map(f=>f.game);
  const rows=state.qbPicks.filter(p=>p.round_id===round.id).map(pick=>{
    const path=state.paths.find(p=>p.round_id===round.id && p.user_id===pick.user_id);
    const missed=new Set(pick.missed_game_ids??[]);
    const counted=games.filter(g=>!missed.has(g.id));
    const picks=state.picks.filter(p=>p.user_id===pick.user_id && counted.some(g=>g.id===p.game_id));
    if (!path || picks.length!==counted.length) throw Error('Soumission de ronde incomplète.');
    const pathGame=counted.find(g=>[g.home_team,g.away_team].includes(path.team));
    const prior=state.results.find(r=>r.user_id===pick.user_id && r.round_order===round.round_order-1);
    const multiplier=prior?.path_alive ? prior.path_games_played+1 : 1;
    const {subtotal}=adjustedPoints(counted,picks,{game:pathGame,multiplier});
    return {user_id:pick.user_id,missed:games.length-counted.length,subtotal,qb_result:verifiedQb(pick,finished,state.seeds)};
  });
  // Compare everyone on the same basis until all passers have a real rating.
  const beforeQb=rows.some(r=>!Number.isFinite(r.qb_result?.passer_rating));
  for (const r of rows) {
    r.final_score=beforeQb?r.subtotal:applyQBRating(r.subtotal,r.qb_result.passer_rating).final_score;
  }
  return {beforeQb,ranked:competitionRanks(rows,(a,b)=>b.final_score-a.final_score || a.missed-b.missed,'round_rank')};
}

export async function playoffNotices(state,season,day,fetcher=fetch) {
  const notices=[];
  for (const round of state.rounds) {
    if (round.season!==season || !['open','locked','scored','finalized'].includes(round.status)) continue;
    const games=state.games.filter(g=>g.round_id===round.id);
    if (!games.length || games.some(g=>!official(g)||!dateOf(g.game_date))) continue;
    const published=['scored','finalized'].includes(round.status) && !round.publication_pending &&
      state.runs.some(r=>r.round_id===round.id) && games.every(finalWinner);
    const recent=games.some(g=>dateOf(g.game_date)<=day && Date.parse(day)-Date.parse(dateOf(g.game_date))<=3*86400000);
    if (!recent) continue;
    let ranked,beforeQb=false,finished;
    if (published) {
      ranked=state.results.filter(r=>r.round_id===round.id);
      finished=games.map(game=>({game}));
    } else {
      finished=await Promise.all(games.filter(g=>dateOf(g.game_date)<=day).map(g=>completed(g,state,season,fetcher)));
      finished=finished.filter(f=>finalWinner(f.game));
      if (!finished.length) continue;
      ({ranked,beforeQb}=provisionalRows(state,round,finished));
    }
    const daily=finished.map(f=>f.game).filter(g=>dateOf(g.game_date)===day);
    for (const row of ranked) {
      const user=row.user_id;
      const suffix=`${season}-round-${round.id}-user-${user}`;
      const qb=row.qb_result;
      const game=finished.find(f=>f.game.id===qb?.game_id)?.game;
      if (game && qb.actual_qb_name?.trim() && [game.home_team,game.away_team].includes(qb.team) &&
          Number.isFinite(qb.passer_rating) && qb.passer_rating>=0 && qb.passer_rating<=158.3) {
        const opponent=game.home_team===qb.team?game.away_team:game.home_team;
        notices.push({user,type:'playoff_qb_final',key:'playoff-qb-'+suffix,title:'🏈 Passer Rating final',
          body:finalRatingMessage(qb.actual_qb_name,opponent,qb.passer_rating.toFixed(1)),url:'/series/qb-ratings'});
      }
      if (daily.length) notices.push({user,type:'playoff_ranking',key:`playoff-morning-${day}-${suffix}`,
        title:published?'🏆 Classement de la ronde':'🏆 Classement provisoire',
        body:summaryMessage(daily,row.round_rank,row.final_score,true)+(beforeQb?' Points avant le multiplicateur QB.':''),
        url:'/series/classements'});
    }
  }
  return notices;
}

// A unique insertion is the irreversible claim, including on ambiguous provider failures.
export async function playoffSummary(client,send,season,day,now,fetcher) {
  const {data,error}=await client.rpc('playoff_scoring_state',{p_season:season});
  if (error) throw error;
  const notices=await playoffNotices(data,season,day,fetcher);
  const report={sent:0,failed:0,noSubscription:0};
  if (!notices.length) return report;
  const existing=await client.from('push_notification_events').select('event_key').in('event_key',notices.map(n=>n.key));
  if (existing.error) throw existing.error;
  const attempted=new Set(existing.data.map(e=>e.event_key));
  for (const n of notices) {
    if (attempted.has(n.key)) continue;
    try {
      const reservation=await client.from('push_notification_events').insert({
        event_key:n.key,season,user_id:n.user,notification_type:n.type,status:'attempted',
        ...(n.type==='playoff_qb_final'?{qb_final_attempted_at:now().toISOString()}:{ranking_attempted_at:now().toISOString()}),
      }).select('id').single();
      if (reservation.error?.code==='23505') continue;
      if (reservation.error || !reservation.data) throw Error('Réservation impossible.');
      const delivery=await send({userId:n.user,season,lifecycleScope:'playoffs',
        notificationLog:{eventKey:n.key,type:n.type},title:n.title,body:n.body,url:n.url});
      const failed=delivery.results?.filter(d=>d.success===false).length??0;
      const status=delivery.sent?'sent':failed?'failed':'no_subscription';
      report.sent+=delivery.sent||0;
      report.failed+=failed;
      if (status==='no_subscription') report.noSubscription++;
      const saved=await client.from('push_notification_events').update({status,
        ...(delivery.sent?{sent_at:now().toISOString()}:{})}).eq('id',reservation.data.id);
      if (saved.error) throw saved.error;
    } catch { report.failed++; }
  }
  return report;
}
