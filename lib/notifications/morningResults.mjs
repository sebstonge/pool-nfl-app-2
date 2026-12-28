import { regularIsOpen } from '../lifecycle/context.mjs';
import { regularGameResult } from '../seasons/regularResults.mjs';
import { rankWeeklyScores } from '../seasons/rankings.mjs';
import { dailyRankingKey, deliverRankingEvents } from './rankingDelivery.mjs';
import { deliverQbFinalEvents } from './qbFinalDelivery.mjs';
import { playoffSummary } from './playoffMorning.mjs';

import {dateOf,summaryMessage} from './resultMessage.mjs';

const empty = () => ({sent:0, failed:0, noSubscription:0});
async function rows(query) {
  const {data,error}=await query;
  if (error) throw error;
  return data ?? [];
}

export function morningWindow(now) {
  // The daily Vercel schedule is 12:30 UTC. Allow a delayed run until Toronto noon.
  const start = new Date(now);
  start.setUTCHours(12,30,0,0);
  const hour=Number(new Intl.DateTimeFormat('en-CA',{
    timeZone:'America/Toronto',hour:'2-digit',hourCycle:'h23',
  }).format(now));
  if (now < start || hour >= 12) return null;
  const yesterday=new Date(start);
  yesterday.setUTCDate(yesterday.getUTCDate()-1);
  return {day:dateOf(yesterday), start:start.toISOString()};
}

async function regularSummary(client, send, context, window, now) {
  const {day,start}=window, season=context.current_season;
  // A Monday night may already belong to the previous pool week on Tuesday.
  const games=(await rows(client.from('games')
    .select('week,game_date,home_team,away_team,home_score,away_score,result_status')
    .eq('season',season).eq('season_type','regular').eq('is_pool_eligible',true)))
    .filter(game=>dateOf(game.game_date)===day);
  const week=games[0]?.week;
  if (!week || week>context.current_week || games.some(g=>g.week!==week || regularGameResult(g).status==='pending')) return empty();

  // Read the same published scores and stable order as the rankings page. A
  // game day still deserves a summary when the score vector did not change.
  const scores=await rows(client.from('weekly_scores').select('week,user_id,final_score')
    .eq('season',season).order('week',{ascending:true}));
  if (scores.some(s=>s.week===week && (s.final_score==null || !Number.isFinite(Number(s.final_score))))) return empty();
  const standings=rankWeeklyScores(scores,week);
  if (!standings.length) return empty();

  // During a release, an older cron may already have claimed a version this morning.
  const previous=await rows(client.from('push_notification_events').select('user_id,ranking_attempted_at,sent_at')
    .eq('season',season).eq('week',week).eq('notification_type','rankings_updated')
    .like('event_key',`regular-rankings-${season}-week-%`));
  const attempted=new Set(previous.filter(e=>Date.parse(e.ranking_attempted_at??e.sent_at)>=Date.parse(start)).map(e=>e.user_id));
  const candidates=standings.filter(row=>!attempted.has(row.userId)).map(({userId,rank,score})=>({
    event_key:dailyRankingKey(season,day,userId), user_id:userId, season, week,
    notification_type:'rankings_updated', scheduled_for:start, status:'pending',
    ranking_payload:{day,rank,score,title:'🏆 Classements mis à jour',
      body:summaryMessage(games,rank,score),url:'/classements'},
  }));
  // Ignore duplicates in PostgreSQL, never overwrite the payload or rearm an
  // attempted event. A second worker can resume only an unclaimed reservation.
  if (!candidates.length) return empty();
  await rows(client.from('push_notification_events').upsert(candidates,{onConflict:'event_key',ignoreDuplicates:true}));
  const report=await deliverRankingEvents(client,send,{season,week,day,now});
  return {sent:report.sent,failed:report.failed,noSubscription:report.noSubscription};
}

async function retireVersions(client, season, start) {
  // Old SQL publications are immutable evidence. Retain them, but close their
  // queue entries even on days with QB-only games. Never touch turn notices.
  await rows(client.from('push_notification_events').update({status:'superseded'})
    .eq('season',season).eq('notification_type','rankings_updated').eq('status','pending')
    .is('sent_at',null).is('ranking_attempted_at',null).lte('scheduled_for',start)
    .like('event_key',`regular-rankings-${season}-week-%`));
}

export async function morningResults(client, context, sendRegular, sendPlayoff, now=()=>new Date()) {
  const window=morningWindow(now());
  if (!window || context.regular_writes_paused) return empty();
  if (context.phase==='playoffs') return playoffSummary(client,sendPlayoff,context.current_season,window.day,now);
  if (!regularIsOpen(context)) return empty();

  // Isolate errors so that a missed QB dispatch cannot block the standings,
  // and neither operation can prevent the scheduled turn checks.
  const report=empty();
  const tasks=[
    ()=>deliverQbFinalEvents(client,sendRegular,{season:context.current_season,now}),
    ()=>regularSummary(client,sendRegular,context,window,now),
    ()=>retireVersions(client,context.current_season,window.start),
  ];
  for (const task of tasks) {
    try {
      const part=await task();
      report.sent+=part?.sent??0;
      report.failed+=(part?.failed??0)+(part?.unconfirmed??0);
      report.noSubscription+=part?.noSubscription??0;
    } catch (error) {
      console.error('[Bilan du matin]',error.code??'Échec de traitement');
      report.failed++;
    }
  }
  return report;
}
