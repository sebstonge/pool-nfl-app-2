export default function OffseasonPage({season}){
 return <main className="page"><section className="header-card"><h1>Saison terminée 🏈</h1><p>Merci d’avoir participé au Pool NFL {season}.</p></section><section className="card"><p>La prochaine saison est en préparation.</p><a href="/?connexion=admin" className="button-secondary">Accès Admin</a></section></main>;
}
