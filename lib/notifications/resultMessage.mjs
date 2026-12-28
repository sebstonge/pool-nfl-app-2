const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
});
export const dateOf = value => value && Number.isFinite(Date.parse(value)) ? dateFormat.format(new Date(value)) : null;

export function summaryMessage(games,rank,score,playoffs=false) {
  if (!games.length || !Number.isInteger(rank) || rank<1 || !Number.isFinite(score)) throw Error('Bilan incomplet.');
  const intro=games.length===1
    ? `Après le match ${games[0].away_team} @ ${games[0].home_team}`
    : 'Après les derniers matchs';
  return `${intro}, tu es ${rank===1?'1er':rank+'e'} ${playoffs?'cette ronde':'cette semaine'} avec ${score.toFixed(3)} pts.`;
}
