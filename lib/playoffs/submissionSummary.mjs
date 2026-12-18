// Server-side projection only. A QB pick is the receipt for one atomic
// submission (QB + path + all remaining predictions). No predictions, user
// identifiers, ESPN IDs or other private data are needed in this response.
import { remainingGames } from './submissions.mjs';

export function submissionSummary({round, games, members, receipts, history}, now = Date.now()) {
  const previous = new Map();
  for (const row of history) {
    previous.set(row.user_id, Math.max(previous.get(row.user_id) || 0, row.round_order));
  }

  const selectable = remainingGames(games, now);
  const canSubmit = selectable.length > 0 && ['open', 'locked'].includes(round.status);
  const byUser = new Map(receipts.map(receipt => [receipt.user_id, receipt]));
  const submitted = [], pending = [];
  let late = 0;
  for (const member of members) {
    const last = previous.get(member.user_id);
    // A first entry remains possible. A gap in an existing path does not.
    if (last != null && last !== round.round_order - 1) continue;
    const name = member.users?.display_name?.trim() || member.users?.real_name?.trim() || 'Participant';
    const receipt = byUser.get(member.user_id);
    if (!receipt) {
      pending.push(name);
      continue;
    }
    const missed = receipt.missed_game_ids?.length || 0;
    if (missed) late++;
    submitted.push({name, missed, submittedAt: receipt.created_at || null});
  }

  const total = pending.length + submitted.length;
  return {
    total, completed: submitted.length, onTime: submitted.length - late, late,
    percentage: total ? Math.round(100 * submitted.length / total) : 0,
    submitted: submitted.sort((a,b) => a.name.localeCompare(b.name, 'fr-CA')),
    pending: pending.sort((a,b) => a.localeCompare(b, 'fr-CA')),
    remaining: canSubmit ? selectable.length : 0,
    nextKickoffInMs: canSubmit ? Math.min(...selectable.map(game => Date.parse(game.game_date))) - now : null,
  };
}

export async function loadSubmissionSummary(client, season, {current, games}, rounds) {
  const earlier = rounds.filter(r => r.round_order < current.round_order).map(r => r.id);
  const [members, receipts, history] = await Promise.all([
    client.from('season_participants').select('user_id,users(display_name,real_name)')
      .eq('season',season).eq('confirmed',true),
    client.from('playoff_qb_picks').select('user_id,created_at,missed_game_ids').eq('round_id',current.id),
    earlier.length ? client.from('playoff_round_results').select('user_id,round_order').in('round_id',earlier) : {data:[]},
  ]);
  if (members.error || receipts.error || history.error) throw new Error('Suivi des choix indisponible.');
  return submissionSummary({round:current, games, members:members.data, receipts:receipts.data, history:history.data});
}
