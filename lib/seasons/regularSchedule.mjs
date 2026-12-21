// Both queries use regularClient, which pins the current season.
export async function loadWeekIndex(client, activeWeek, history) {
  let query = client.from('games').select('week,is_pool_eligible').eq('season_type', 'regular');
  if (!history) query = query.gt('week', activeWeek);
  const { data, error } = await query;
  if (error) throw error;
  const weeks = new Set([activeWeek]);
  for (const row of data || []) {
    const week = Number(row.week);
    if (!Number.isInteger(week) || week < 1 || week > 18) continue;
    // A future week may still be waiting for the NFL to assign kickoff times.
    if (week > activeWeek || (history && row.is_pool_eligible === true)) weeks.add(week);
  }
  return [...weeks].sort((a, b) => a - b);
}

const date = new Intl.DateTimeFormat('fr-CA', {
  timeZone: 'America/Toronto', weekday: 'long', day: 'numeric', month: 'long',
});
const time = new Intl.DateTimeFormat('fr-CA', {
  timeZone: 'America/Toronto', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function kickoff(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  const instant = new Date(value);
  const parts = time.formatToParts(instant);
  // The season import uses midnight in Toronto as a placeholder.
  if (parts.every(p => p.type === 'literal' || p.value === '00')) return null;
  return { day: date.format(instant), time: time.format(instant) };
}

export async function loadFutureSchedule(client, activeWeek, week) {
  if (!Number.isInteger(activeWeek) || !Number.isInteger(week) || week <= activeWeek || week > 18) {
    throw new Error('Semaine à venir invalide.');
  }
  const { data, error } = await client.from('games')
    .select('id,away_team,home_team,game_date,is_pool_eligible')
    .eq('season_type', 'regular').eq('week', week).order('game_date', { ascending: true });
  if (error) throw error;
  const games = [];
  let provisional = false;
  for (const row of data || []) {
    const slot = kickoff(row.game_date);
    if (!slot) provisional = true;
    if (row.is_pool_eligible === true) games.push({ ...row, slot });
  }
  return { games, provisional };
}
