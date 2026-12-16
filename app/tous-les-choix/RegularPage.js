"use client";
import {regularGameResult,regularPickResult,REGULAR_TIE_NOTE} from "../../lib/seasons/regularResults.mjs";
import {confirmLegacyRegularResults} from "../../lib/seasons/regularResultEvidence.mjs";
import {regularClient} from "../../lib/seasons/regularClient.mjs";
import { regularQbResult, selectionSnapshot } from "../../lib/seasons/qbSnapshot.mjs";
import {createLiveFinalSignal,isFinalEspnCompetition} from "../../lib/regular-admin/liveFinalSignal.mjs";
const supabase=regularClient(rawSupabase);

import { useEffect, useState } from "react";
import { supabase as rawSupabase } from "../../lib/supabase";
import BottomNav from "../components/BottomNav";
import { SubmittedQbName, useQbUncertainty } from "../matchs/QbUncertainty";
import useSeasonalTheme from "../components/seasonal/useSeasonalTheme";

/* =========================================================
   IDENTITÉ JOUEUR
   ========================================================= */

function displayName(user) {
  if (user?.display_name) return user.display_name;
  if (user?.email) return user.email.split("@")[0];
  return "Joueur";
}

function realName(user) {
  return user?.real_name || "";
}

function PlayerIdentity({
  player,
  compact = false,
  align = "left",
}) {
  return (
    <div
      style={{
        minWidth: 0,
        textAlign: align,
      }}
    >
      <strong
        style={{
          display: "block",
          color: "#f8fafc",
          fontSize: compact ? 13 : 15,
          fontWeight: 900,
          lineHeight: 1.15,
          overflowWrap: "anywhere",
        }}
      >
        {displayName(player)}
      </strong>

      {realName(player) && (
        <span
          style={{
            display: "block",
            marginTop: 2,
            color: "#94a3b8",
            fontSize: compact ? 10 : 11,
            fontWeight: 500,
            lineHeight: 1.15,
            overflowWrap: "anywhere",
          }}
        >
          {realName(player)}
        </span>
      )}
    </div>
  );
}

/* =========================================================
   QB
   ========================================================= */

function getQbHeadshot(qb) {
  if (!qb?.espn_athlete_id) return null;

  return `https://a.espncdn.com/i/headshots/nfl/players/full/${qb.espn_athlete_id}.png`;
}

function QBPhoto({
  qb,
  size = 58,
}) {
  const [error, setError] = useState(false);

  const src = getQbHeadshot(qb);

  if (!src || error) {
    return (
      <div
        style={{
          width: size,
          height: size,
          borderRadius: 14,
          background: "rgba(148,163,184,0.12)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "#f8fafc",
          fontWeight: 900,
          flexShrink: 0,
        }}
      >
        QB
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={qb?.name || "QB"}
      onError={() => setError(true)}
      style={{
        width: size,
        height: size,
        objectFit: "contain",
        display: "block",
        flexShrink: 0,
      }}
    />
  );
}

/* =========================================================
   LOGOS ÉQUIPES
   ========================================================= */

function TeamLogo({
  logo,
  name,
  size = 60,
}) {
  const [error, setError] = useState(false);

  if (!logo || error) {
    return (
      <div
        style={{
          width: size,
          height: size,
          borderRadius: 14,
          background: "rgba(148,163,184,0.12)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "#f8fafc",
          fontWeight: 900,
          flexShrink: 0,
        }}
      >
        {name?.slice(0, 2)}
      </div>
    );
  }

  return (
    <img
      src={logo}
      alt={name}
      onError={() => setError(true)}
      style={{
        width: size,
        height: size,
        objectFit: "contain",
        display: "block",
        flexShrink: 0,
      }}
    />
  );
}

/* =========================================================
   RATINGS
   ========================================================= */

function ratingColor(rating) {
  const value = Number(rating);

  if (value >= 100) return "#22c55e";
  if (value >= 90) return "#f8fafc";
  if (value >= 70) return "#f97316";

  return "#ef4444";
}

/* =========================================================
   RÉSULTAT PICK
   ========================================================= */

function getPickResult(game, pick) {
  const result = regularPickResult(game, pick);
  const pendingLabel = game.home_score != null && game.away_score != null ? "À confirmer" : "À jouer";
  return {
    badge: result.points === null ? "⚪" : result.points === 0 ? "🔴" : result.points === 2 ? "🟢" : "🟡",
    points: result.points,
    label: result.points === null ? pendingLabel : result.status === "tie" ? "Égalité · 1 pt" : `${result.points} ${result.points > 1 ? "pts" : "pt"}`,
  };
}

/* =========================================================
   DATE MATCH
   ========================================================= */

function formatGameDate(dateString) {
  if (!dateString) return "";

  const date = new Date(dateString);

  const days = [
    "DIMANCHE",
    "LUNDI",
    "MARDI",
    "MERCREDI",
    "JEUDI",
    "VENDREDI",
    "SAMEDI",
  ];

  const day = days[date.getDay()];

  const time = date.toLocaleTimeString(
    "fr-CA",
    {
      hour: "2-digit",
      minute: "2-digit",
    }
  );

  return `${day} · ${time}`;
}

function GameTimeBar({
  gameDate,
  isLive,
  isEspnFinal,
  hasOfficialScore,
}) {
  const fullDate =
    formatGameDate(gameDate);

  const dayOnly =
    fullDate.split(" · ")[0];

  let content;

  // Match officiellement mis à jour dans Supabase
  if (hasOfficialScore) {
    content = (
      <>
        <span>🗓️</span>
        <span>{dayOnly}</span>
      </>
    );
  }

  // Match terminé chez ESPN,
  // mais pas encore mis à jour officiellement
  else if (isEspnFinal) {
    content = (
      <span>TERMINÉ</span>
    );
  }

  // Match actuellement en cours
  else if (isLive) {
    content = (
      <span
        style={{
          color: "#f87171",
        }}
      >
        ● EN DIRECT
      </span>
    );
  }

  // Match à venir
  else {
    content = (
      <>
        <span>🗓️</span>
        <span>{fullDate}</span>
      </>
    );
  }

  return (
    <div
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 7,
        color: "#4ade80",
        fontSize: 12,
        fontWeight: 900,
        letterSpacing: "0.25px",
      }}
    >
      {content}
    </div>
  );
}

/* =========================================================
   HELPERS ESPN LIVE / POST
   ========================================================= */

function getLiveGameStatus(summary) {
  const competition =
    summary?.header?.competitions?.[0];

  const status =
    competition?.status || null;

  return {
    state:
      status?.type?.state || "",

    completed:
      status?.type?.completed === true,

    period:
      Number(status?.period || 0),

    clock:
      status?.displayClock || "",

    detail:
      status?.type?.shortDetail ||
      status?.type?.detail ||
      "",
  };
}

function getLiveScore(summary) {
  const competition =
    summary?.header?.competitions?.[0];

  const competitors =
    competition?.competitors || [];

  const away =
    competitors.find(
      (team) =>
        team.homeAway === "away"
    );

  const home =
    competitors.find(
      (team) =>
        team.homeAway === "home"
    );

  if (!away || !home) {
    return null;
  }

  const awayScore =
    Number(away.score);

  const homeScore =
    Number(home.score);

  if (
    Number.isNaN(awayScore) ||
    Number.isNaN(homeScore)
  ) {
    return null;
  }

  return {
    awayScore,
    homeScore,
  };
}

function getQuarterLabel(period) {
  if (period === 1) return "1er";
  if (period === 2) return "2e";
  if (period === 3) return "3e";
  if (period === 4) return "4e";
  if (period > 4) return "PROL.";

  return "";
}

function getLivePassers(summary) {
  const passers = [];

  const boxscoreTeams =
    summary?.boxscore?.players || [];

  boxscoreTeams.forEach(
    (teamBox) => {
      const team =
        teamBox?.team || {};

      const teamNames = [
        team.abbreviation,
        team.shortDisplayName,
        team.displayName,
        team.name,
      ]
        .filter(Boolean)
        .map((value) =>
          String(value)
            .toLowerCase()
            .trim()
        );

      const passingCategory =
        teamBox.statistics?.find(
          (category) =>
            category.name ===
              "passing" ||
            category.displayName ===
              "Passing"
        );

      if (!passingCategory) {
        return;
      }

      const labels =
        passingCategory.labels || [];

      const ratingIndex =
        labels.findIndex(
          (label) =>
            [
              "RTG",
              "RAT",
              "RATE",
            ].includes(
              String(label).toUpperCase()
            )
        );

      if (ratingIndex === -1) {
        return;
      }

      (
        passingCategory.athletes || []
      ).forEach((row) => {
        const rating =
          Number(
            row.stats?.[
              ratingIndex
            ]
          );

        if (
          Number.isNaN(rating)
        ) {
          return;
        }

        passers.push({
          athleteId:
            row.athlete?.id
              ? String(
                  row.athlete.id
                )
              : null,

          name:
            row.athlete
              ?.displayName ||
            row.athlete
              ?.shortName ||
            "",

          rating,

          teamNames,
        });
      });
    }
  );

  return passers;
}

/* =========================================================
   MATCHING ÉQUIPE
   ========================================================= */

function normalizeTeam(value) {
  return String(value || "")
    .toLowerCase()
    .trim();
}

function teamMatches(
  qbTeam,
  teamNames
) {
  const normalizedQbTeam =
    normalizeTeam(qbTeam);

  if (!normalizedQbTeam) {
    return false;
  }

  return (
    teamNames || []
  ).some((name) => {
    const normalizedName =
      normalizeTeam(name);

    return (
      normalizedName ===
        normalizedQbTeam ||
      normalizedName.includes(
        normalizedQbTeam
      ) ||
      normalizedQbTeam.includes(
        normalizedName
      )
    );
  });
}

/* =========================================================
   TROUVER MATCH + PASSEUR DU QB
   ========================================================= */

function findQbGameData(
  qbPick,
  liveGames,
  includePost = true
) {
  const qb =
    selectionSnapshot(qbPick);

  if (!qb?.team) {
    return null;
  }

  /*
   * On identifie le match exact du QB
   * avec les noms d'équipes provenant
   * de Supabase et conservés dans
   * liveGames.
   */
  const matchingGame =
    Object.values(
      liveGames || {}
    ).find((game) => {
      if (!game) {
        return false;
      }

      const state =
        game.status?.state;

      const validState =
        state === "in" ||
        (
          includePost &&
          state === "post"
        );

      if (!validState) {
        return false;
      }

      const qbTeam =
        normalizeTeam(
          qb.team
        );

      const homeTeam =
        normalizeTeam(
          game.homeTeam
        );

      const awayTeam =
        normalizeTeam(
          game.awayTeam
        );

      return (
        qbTeam === homeTeam ||
        qbTeam === awayTeam
      );
    });

  /*
   * Le match du QB n'est ni LIVE
   * ni terminé chez ESPN.
   *
   * On ne lui associe donc aucune
   * donnée temporaire.
   */
  if (!matchingGame) {
    return null;
  }

  const passers =
    matchingGame.passers || [];

  let passer = null;

  /*
   * =========================================================
   * PRIORITÉ 1 — QB SÉLECTIONNÉ PAR ESPN ATHLETE ID
   * =========================================================
   *
   * Si le QB sélectionné a joué,
   * même s'il est ensuite blessé ou
   * remplacé pendant le match,
   * il demeure le QB du joueur.
   */
  if (
    qb.espn_athlete_id
  ) {
    passer =
      passers.find(
        (row) =>
          String(
            row.athleteId
          ) ===
          String(
            qb.espn_athlete_id
          )
      ) || null;
  }

  /*
   * =========================================================
   * PRIORITÉ 2 — QB SÉLECTIONNÉ PAR NOM
   * =========================================================
   */
  if (!passer) {
    const qbName =
      String(
        qb.name || ""
      )
        .toLowerCase()
        .trim();

    passer =
      passers.find(
        (row) =>
          String(
            row.name || ""
          )
            .toLowerCase()
            .trim() ===
          qbName
      ) || null;
  }

  /*
   * =========================================================
   * REMPLACEMENT AUTOMATIQUE
   * =========================================================
   *
   * Si le QB sélectionné n'apparaît
   * PAS parmi les passers ESPN,
   * on cherche le véritable passeur
   * de SON équipe.
   *
   * Contrairement à l'ancienne logique,
   * ceci fonctionne aussi pendant
   * le LIVE.
   *
   * Exemple :
   *
   * Tua est sélectionné.
   * Tua ne joue pas.
   * Cooper Rush possède les stats
   * de passe de l'équipe.
   *
   * => Cooper Rush devient le QB
   *    affiché immédiatement.
   *
   * IMPORTANT :
   *
   * Si Tua avait commencé le match
   * puis s'était blessé, Tua serait
   * présent dans passers.
   *
   * On conserverait donc Tua et
   * son propre passer rating.
   */
  if (!passer) {
    passer =
      passers.find(
        (row) =>
          teamMatches(
            qb.team,
            row.teamNames
          )
      ) || null;
  }

  /*
   * Si aucun passeur de cette équipe
   * n'est encore présent chez ESPN,
   * on ne devine rien.
   *
   * passer restera null et le QB
   * sélectionné continuera d'être
   * affiché avec Rating --.
   */
  return {
    game:
      matchingGame,

    passer,
  };
}

/* =========================================================
   NAVIGATION SEMAINES
   ========================================================= */

function WeekNavigator({
  viewedWeek,
  currentWeek,
  availableWeeks,
  onChange,
}) {
  const index =
    availableWeeks.indexOf(viewedWeek);

  const previousWeek =
    index > 0
      ? availableWeeks[index - 1]
      : null;

  const nextWeek =
    index >= 0 &&
    index <
      availableWeeks.length - 1
      ? availableWeeks[index + 1]
      : null;

  return (
    <section
      className="card"
      style={{
        padding: 12,
      }}
    >
      <div
        style={{
          display: "grid",
          gridTemplateColumns:
            "48px 1fr 48px",
          gap: 10,
          alignItems: "center",
        }}
      >
        <button
          type="button"
          disabled={previousWeek == null}
          onClick={() => {
            if (previousWeek != null) {
              onChange(previousWeek);
            }
          }}
          style={{
            height: 44,
            borderRadius: 14,
            border:
              "1px solid rgba(148,163,184,0.18)",
            background:
              previousWeek != null
                ? "rgba(34,197,94,0.10)"
                : "rgba(148,163,184,0.05)",
            color:
              previousWeek != null
                ? "#86efac"
                : "#475569",
            fontSize: 24,
            fontWeight: 900,
          }}
        >
          ‹
        </button>

        <div
          style={{
            textAlign: "center",
          }}
        >
          <strong
            style={{
              display: "block",
              color: "#f8fafc",
              fontSize: 18,
            }}
          >
            Semaine {viewedWeek}
          </strong>

          <span
            style={{
              color: "#94a3b8",
              fontSize: 12,
            }}
          >
            {viewedWeek === currentWeek
              ? "Semaine active"
              : "Historique"}
          </span>
        </div>

        <button
          type="button"
          disabled={nextWeek == null}
          onClick={() => {
            if (nextWeek != null) {
              onChange(nextWeek);
            }
          }}
          style={{
            height: 44,
            borderRadius: 14,
            border:
              "1px solid rgba(148,163,184,0.18)",
            background:
              nextWeek != null
                ? "rgba(34,197,94,0.10)"
                : "rgba(148,163,184,0.05)",
            color:
              nextWeek != null
                ? "#86efac"
                : "#475569",
            fontSize: 24,
            fontWeight: 900,
          }}
        >
          ›
        </button>
      </div>
    </section>
  );
}

/* =========================================================
   DONNÉES D'AFFICHAGE QB
   ========================================================= */

function getDisplayedQbData(
  qbPick,
  qbRatings,
  liveGames
) {
  const officialRating =
    qbRatings.find(
      (row) =>
        row.qb_id ===
        qbPick.qb_id &&
        Number(row.week) === Number(qbPick.week)
    );

  const result = regularQbResult(qbPick, officialRating);

  const espnData =
    findQbGameData(
      qbPick,
      liveGames,
      true
    );

  const espnPasser =
    espnData?.passer;

  const espnState =
    espnData?.game
      ?.status
      ?.state;

  const isEspnLive =
    espnState === "in";

  const isEspnPost =
    espnState === "post";

  const hasOfficialRating =
    result.rating != null;

  const hasEspnRating =
    espnPasser?.rating != null;

  /*
   * PRIORITÉ DU RATING
   *
   * MATCH EN DIRECT :
   * ESPN est prioritaire.
   *
   * MATCH TERMINÉ ESPN :
   * Supabase officiel est prioritaire
   * s'il existe.
   * Sinon on conserve le rating ESPN.
   *
   * PAS DE MATCH ESPN :
   * Supabase seulement.
   */
  let displayedRating = null;

  if (
    isEspnLive &&
    hasEspnRating
  ) {
    displayedRating =
      Number(
        espnPasser.rating
      );
  } else if (
    hasOfficialRating
  ) {
    displayedRating =
      Number(
        result.rating
      );
  } else if (
    (
      isEspnLive ||
      isEspnPost
    ) &&
    hasEspnRating
  ) {
    displayedRating =
      Number(
        espnPasser.rating
      );
  }

  // L'identité historique vient du choix figé et du résultat officiel.
  // ESPN peut encore fournir une identité temporaire pendant le match.
  const historicalQb = result.actual || result.selected;
  let actualAthleteId =
    historicalQb?.espn_athlete_id || null;

  let actualName =
    historicalQb?.name ||
    "QB historique non identifié";

  if (
    isEspnLive &&
    espnPasser
  ) {
    actualAthleteId =
      espnPasser.athleteId ||
      actualAthleteId;

    actualName =
      espnPasser.name ||
      actualName;
  } else if (
    !hasOfficialRating &&
    isEspnPost &&
    espnPasser
  ) {
    /*
     * Après le match, ESPN peut
     * identifier le véritable QB
     * ayant joué.
     */
    actualAthleteId =
      espnPasser.athleteId ||
      actualAthleteId;

    actualName =
      espnPasser.name ||
      actualName;
  }

  const replaced = result.replaced;
  // A temporary passer may have a name but no ESPN ID. The photo fallback
  // must not make that passer inherit the selected starter's warning.
  const unverifiedPasser = (isEspnLive || (isEspnPost && !hasOfficialRating)) &&
    espnPasser?.name && !espnPasser.athleteId && actualName !== result.selected?.name;

  return {
    officialRating,
    selected: result.selected,
    nameQb: { name: actualName, espn_athlete_id: unverifiedPasser ? null : actualAthleteId },
    espnData,
    espnPasser,
    displayedRating,
    actualAthleteId,
    actualName,
    replaced,

    displayedQb: {
      name:
        actualName,

      team:
        historicalQb?.team || "",

      espn_athlete_id:
        actualAthleteId,
    },
  };
}
/* =========================================================
   CARTE QB DU BLOC DU HAUT
   ========================================================= */
function QbPickCard({
  qbPick,
  uncertainty,
  qbRatings,
  players,
  qbSeasonAverages,
  getTeamLogo,
  isMobile,
  liveGames,
}) {
  const player =
    players.find(
      (p) =>
        p.id ===
        qbPick.user_id
    );

  const {
  displayedRating,
  selected,
  nameQb,
  actualAthleteId,
  displayedQb,
  replaced,
  espnData,
} =
  getDisplayedQbData(
    qbPick,
    qbRatings,
    liveGames
  );

const qbIsLive =
  espnData?.game?.status
    ?.state === "in";

  const average =
    qbSeasonAverages[
      String(
        actualAthleteId || ""
      )
    ];

  /*
   * VERSION COMPACTE :
   *
   * joueur en haut,
   * photo à gauche,
   * QB + équipe + stats à droite.
   *
   * 4 colonnes desktop plutôt que 5.
   */
    return (
    <div
      style={{
        minWidth: 0,

        padding:
          isMobile
            ? "10px"
            : "14px",

        borderRadius: 14,

        background:
          qbIsLive
            ? "rgba(239,68,68,0.055)"
            : "rgba(15,23,42,0.72)",

        border:
          qbIsLive
            ? "1px solid rgba(239,68,68,0.55)"
            : "1px solid rgba(148,163,184,0.13)",

        boxShadow:
          qbIsLive
            ? "0 0 0 1px rgba(239,68,68,0.08)"
            : "none",
      }}
    >
      <PlayerIdentity
        player={player}
        compact={true}
      />

      <div
        style={{
          display: "grid",
       gridTemplateColumns:
  isMobile
    ? "46px minmax(0,1fr)"
    : "62px minmax(0,1fr)",
       gap: isMobile ? 8 : 12,
          alignItems: "center",
          marginTop: 7,
        }}
      >
        <QBPhoto
  qb={displayedQb}
  size={
    isMobile
      ? 46
      : 62
  }
/>

        <div
          style={{
            minWidth: 0,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 5,
              minWidth: 0,
            }}
          >
            <TeamLogo
              logo={getTeamLogo(
                displayedQb?.team
              )}
              name={
                displayedQb?.team
              }
              size={19}
            />

            <strong
              style={{
                color: "#f8fafc",
             fontSize:
  isMobile
    ? 11
    : 14,
                lineHeight: 1.15,
                overflowWrap: "anywhere",
              }}
            >
              <SubmittedQbName qb={nameQb} selected={selected} uncertainty={uncertainty} />
            </strong>
          </div>

          {replaced && (
            <div
              style={{
                marginTop: 3,
                color: "#facc15",
                fontSize: 8,
                fontWeight: 900,
              }}
            >
              🔄 Remplacement
            </div>
          )}
{qbIsLive && (
  <div
    style={{
      marginTop: 4,
      color: "#f87171",
      fontSize: 9,
      fontWeight: 900,
      letterSpacing: "0.4px",
    }}
  >
    ● EN DIRECT
  </div>
)}
                   <div
            style={{
              marginTop: 4,
              fontSize: 10,
              lineHeight: 1.25,
            }}
          >
            {/* RATING DE LA SEMAINE */}

            <div
              style={{
                color: "#94a3b8",
              }}
            >
              Rating{" "}
              <strong
                style={{
                  color:
                    displayedRating !=
                    null
                      ? ratingColor(
                          displayedRating
                        )
                      : "#64748b",
                }}
              >
                {displayedRating != null
                  ? displayedRating.toFixed(
                      1
                    )
                  : "--"}
              </strong>
            </div>

            {/* MOYENNE DE SAISON */}

            {average != null && (
              <div
                style={{
                  marginTop: 2,
                  color: "#94a3b8",
                }}
              >
                Moy.{" "}
                <strong
                  style={{
                    color:
                      ratingColor(
                        average
                      ),
                  }}
                >
                  {average.toFixed(1)}
                </strong>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* =========================================================
   BLOC QB DU HAUT
   ========================================================= */

function QbWeekSection({
  uncertainty,
  qbPicks,
  qbRatings,
  players,
  qbSeasonAverages,
  getTeamLogo,
  isMobile,
  isDesktop,
  liveGames,
}) {
  /*
   * Dès qu'un match est EN DIRECT,
   * le QB concerné disparaît du bloc
   * du haut.
   *
   * Dès que le match passe à POST,
   * il revient ici automatiquement.
   */
  const visibleQbPicks =
    qbPicks.filter(
      (qbPick) => {
        const data =
          findQbGameData(
            qbPick,
            liveGames,
            false
          );

        /*
         * Pas de match live :
         * le QB reste en haut.
         */
        if (
          data?.game?.status
            ?.state !== "in"
        ) {
          return true;
        }

        /*
         * Match LIVE admissible :
         * le QB disparaît du haut,
         * puisqu'il sera affiché
         * directement dans la carte
         * de ce match.
         */
        if (
          data?.game
            ?.isPoolEligible ===
          true
        ) {
          return false;
        }

        /*
         * Match LIVE NON admissible :
         * le QB reste dans le bloc
         * général du haut.
         */
        return true;
      }
    );

  return (
    <section className="card">
      <div
        style={{
          marginBottom: 12,
        }}
      >
        <h2
          style={{
            margin: 0,
            color: "#22c55e",
            fontSize:
              isMobile
                ? 20
                : 24,
          }}
        >
          🏈 QB de la semaine
        </h2>

        <p
          style={{
            margin: "5px 0 0",
            color: "#94a3b8",
            fontSize: 12,
          }}
        >
          {qbPicks.length} sélection
          {qbPicks.length !== 1
            ? "s"
            : ""}{" "}
          soumise
          {qbPicks.length !== 1
            ? "s"
            : ""}
        </p>
      </div>

      {visibleQbPicks.length ===
      0 ? (
        <p
          style={{
            margin: 0,
            color: "#64748b",
          }}
        >
          Les QB sélectionnés jouent
          actuellement.
        </p>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns:
              isMobile
                ? "repeat(2, minmax(0, 1fr))"
                : isDesktop
                ? "repeat(4, minmax(0, 1fr))"
                : "repeat(3, minmax(0, 1fr))",
            gap:
              isMobile
                ? 8
                : 12,
          }}
        >
          {visibleQbPicks.map(
            (qbPick) => (
              <QbPickCard
                key={qbPick.id}
                uncertainty={uncertainty}
                qbPick={qbPick}
                qbRatings={
                  qbRatings
                }
                players={
                  players
                }
                qbSeasonAverages={
                  qbSeasonAverages
                }
                getTeamLogo={
                  getTeamLogo
                }
                isMobile={
                  isMobile
                }
                liveGames={
                  liveGames
                }
              />
            )
          )}
        </div>
      )}
    </section>
  );
}
/* =========================================================
   QB AFFICHÉ SOUS SON ÉQUIPE PENDANT LE LIVE
   ========================================================= */

function LiveTeamQbs({
  uncertainty,
  qbPicks,
  players,
  qbRatings,
  liveGames,
  isMobile,
}) {
  if (!qbPicks?.length) {
    return null;
  }

  return (
    <div
      style={{
        marginTop: 11,
        display: "grid",
        gap: 7,
      }}
    >
      {qbPicks.map(
        (qbPick) => {
          const player =
            players.find(
              (p) =>
                p.id ===
                qbPick.user_id
            );

          const {
  displayedRating,
  selected,
  nameQb,
  displayedQb,
  replaced,
} =
  getDisplayedQbData(
    qbPick,
    qbRatings,
    liveGames
  );

          return (
            <div
              key={qbPick.id}
              style={{
                padding:
                  isMobile
                    ? "8px 5px"
                    : "9px 8px",
                borderRadius: 11,
                background:
                  "rgba(239,68,68,0.055)",
                border:
                  "1px solid rgba(239,68,68,0.18)",
                textAlign: "center",
                minWidth: 0,
              }}
            >
              {/* PHOTO DU QB */}

              <div
                style={{
                  display: "flex",
                  justifyContent:
                    "center",
                }}
              >
                <QBPhoto
                  qb={displayedQb}
                  size={
                    isMobile
                      ? 42
                      : 48
                  }
                />
              </div>

              {/* NOM DU QB */}

              <strong
                style={{
                  display: "block",
                  marginTop: 4,
                  color: "#f8fafc",
                  fontSize:
                    isMobile
                      ? 10
                      : 12,
                  fontWeight: 900,
                  lineHeight: 1.15,
                  overflowWrap:
                    "anywhere",
                }}
              >
                <SubmittedQbName qb={nameQb} selected={selected} uncertainty={uncertainty} />
              </strong>

              {/* JOUEUR DU POOL */}

              <div
                style={{
                  marginTop: 6,
                }}
              >
                <PlayerIdentity
                  player={player}
                  compact={true}
                  align="center"
                />
              </div>

              {/* REMPLACEMENT */}

              {replaced && (
                <div
                  style={{
                    marginTop: 4,
                    color: "#facc15",
                    fontSize: 8,
                    fontWeight: 900,
                  }}
                >
                  🔄 Remplacement
                </div>
              )}
              {/* LIVE */}

              <div
                style={{
                  marginTop: 5,
                  color: "#f87171",
                  fontSize: 8,
                  fontWeight: 900,
                  letterSpacing:
                    "0.4px",
                }}
              >
                ● EN DIRECT
              </div>

              {/* PASSER RATING */}

              <div
                style={{
                  marginTop: 3,
                  color: "#94a3b8",
                  fontSize: 10,
                }}
              >
                Rating{" "}
                <strong
                  style={{
                    color:
                      displayedRating !=
                      null
                        ? ratingColor(
                            displayedRating
                          )
                        : "#64748b",
                  }}
                >
                  {displayedRating !=
                  null
                    ? displayedRating.toFixed(
                        1
                      )
                    : "--"}
                </strong>
              </div>
            </div>
          );
        }
      )}
    </div>
  );
}

/* =========================================================
   UNE LIGNE DE PICK
   ========================================================= */

function PickRow({
  pick,
  game,
  players,
  getTeamLogo,
  isMobile,
  isDesktop = false,
  showBottomBorder = true,
}) {
  const player =
    players.find(
      (p) =>
        p.id ===
        pick.user_id
    );

  const result =
    getPickResult(
      game,
      pick
    );

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns:
          "minmax(0,1fr) auto",
        gap: 8,
        alignItems: "center",
        padding:
          isMobile
            ? "11px 0"
            : isDesktop
            ? "8px 2px"
            : "11px 4px",
        borderBottom:
          showBottomBorder
            ? "1px solid rgba(148,163,184,0.08)"
            : "none",
      }}
    >
      <PlayerIdentity
        player={player}
        compact={true}
      />

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent:
            "flex-end",
          gap: 7,
          minWidth: 0,
        }}
      >
             <TeamLogo
          logo={getTeamLogo(
            pick.picked_team
          )}
          name={
            pick.picked_team
          }
          size={
            isDesktop
              ? 22
              : 26
          }
        />

               <strong
          style={{
            color: "#f8fafc",
            fontSize:
              isMobile
                ? 12
                : isDesktop
                ? 12
                : 13,
            whiteSpace: "nowrap",
          }}
        >
          {isDesktop
            ? `par ${pick.predicted_spread}`
            : `${pick.picked_team} par ${pick.predicted_spread}`}
        </strong>

        <span
          title={result.label}
          style={{
            fontSize: 16,
            marginLeft: 1,
          }}
        >
          {result.badge}
        </span>
      </div>
    </div>
  );
}

/* =========================================================
   CARTE MATCH
   ========================================================= */

function GamePicksCard({
  uncertainty,
  game,
  gamePicks,
  players,
  getTeamLogo,
  formatTeamRecord,
  isMobile,
  isDesktop,
  liveGame,
  qbPicks,
  qbRatings,
  liveGames,
  seasonalAccent,
}) {
  /*
   * SCORE OFFICIEL SUPABASE
   */
  const result = regularGameResult(game);
  const hasOfficialScore = result.status !== "pending";
  const hasStoredScore = game.home_score != null && game.away_score != null;

  /*
   * DONNÉES ESPN TEMPORAIRES
   */
  const espnScore =
    liveGame?.score || null;

  const isLive =
    liveGame?.status
      ?.state === "in";

  /*
   * PRIORITÉ :
   *
   * 1. Supabase
   * 2. ESPN in/post
   * 3. aucun score
   */
  const displayedScore =
    hasStoredScore
      ? {
          awayScore:
            Number(
              game.away_score
            ),
          homeScore:
            Number(
              game.home_score
            ),
        }
      : espnScore
      ? {
          awayScore:
            espnScore.awayScore,
          homeScore:
            espnScore.homeScore,
        }
      : null;

  const sortedPicks = [
    ...gamePicks,
  ].sort(
    (a, b) =>
      new Date(
        a.updated_at || 0
      ).getTime() -
      new Date(
        b.updated_at || 0
      ).getTime()
  );

  const awayCount =
    sortedPicks.filter(
      (pick) =>
        pick.picked_team ===
        game.away_team
    ).length;

  const homeCount =
    sortedPicks.filter(
      (pick) =>
        pick.picked_team ===
        game.home_team
    ).length;

  const splitPoint =
    Math.ceil(
      sortedPicks.length / 2
    );

  const leftPicks =
    sortedPicks.slice(
      0,
      splitPoint
    );

  const rightPicks =
    sortedPicks.slice(
      splitPoint
    );

  /*
   * QB DU POOL CONCERNÉS
   * PAR CE MATCH.
   *
   * Seulement pendant LIVE.
   */
  const liveQbPicks =
    isLive
      ? qbPicks.filter(
          (qbPick) => {
            const data =
              findQbGameData(
                qbPick,
                liveGames,
                false
              );

            return (
              data?.game
                ?.gameId ===
              game.id
            );
          }
        )
      : [];

  /*
   * On les sépare entre
   * équipe visiteuse / locale.
   */
  const awayLiveQbs =
    liveQbPicks.filter(
      (qbPick) =>
        teamMatches(
          selectionSnapshot(qbPick)?.team,
          [
            game.away_team,
          ]
        )
    );

  const homeLiveQbs =
    liveQbPicks.filter(
      (qbPick) =>
        teamMatches(
          selectionSnapshot(qbPick)?.team,
          [
            game.home_team,
          ]
        )
    );

  return (
    <section
      className="card"
      data-seasonal-accent={seasonalAccent}
      style={{
        overflow: "hidden",
      }}
    >
      <GameTimeBar
  gameDate={game.game_date}
  isLive={isLive}
  isEspnFinal={
    liveGame?.status?.state === "post"
  }
  hasOfficialScore={hasOfficialScore}
/>
      {result.status === "tie" && (
        <p style={{margin: "5px 0 0", color: "#fcd34d", fontSize: 11, lineHeight: 1.4}}>
          {REGULAR_TIE_NOTE}
        </p>
      )}

      {/* =====================================================
          SCOREBOARD
          ===================================================== */}

          <div
        style={{
          display: "grid",
          gridTemplateColumns:
            "minmax(0,1fr) auto minmax(0,1fr)",
          gap:
            isMobile
              ? 8
              : isDesktop
              ? 10
              : 20,
          alignItems: "start",
          marginTop:
            isDesktop
              ? 12
              : 18,
        }}
      >
        {/* ÉQUIPE VISITEUSE */}

        <div
          style={{
            minWidth: 0,
            textAlign: "center",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent:
                "center",
            }}
          >
            <TeamLogo
              logo={getTeamLogo(
                game.away_team
              )}
              name={
                game.away_team
              }
                            size={
                isMobile
                  ? 62
                  : isDesktop
                  ? 64
                  : 86
              }
            />
          </div>

          <strong
            style={{
              display: "block",
              marginTop: 6,
              color: "#f8fafc",
                            fontSize:
                isMobile
                  ? 14
                  : isDesktop
                  ? 15
                  : 19,
              fontWeight: 900,
            }}
          >
            {game.away_team}
          </strong>
<span
  style={{
    display: "block",
    marginTop: 4,
    color: "#94a3b8",
    fontSize:
      isMobile
        ? 10
        : 12,
    fontWeight: 700,
    lineHeight: 1.2,
    whiteSpace: "nowrap",
  }}
>
  {formatTeamRecord(
    game.away_team
  )}
</span>

          {/* QB LIVE SOUS SON ÉQUIPE */}

          <LiveTeamQbs
            uncertainty={uncertainty}
            qbPicks={
              awayLiveQbs
            }
            players={
              players
            }
            qbRatings={
              qbRatings
            }
            liveGames={
              liveGames
            }
            isMobile={
              isMobile
            }
          />
        </div>

        {/* SCORE */}

        <div
          style={{
            textAlign: "center",
                       minWidth:
              isMobile
                ? 72
                : isDesktop
                ? 82
                : 125,
            paddingTop:
              isDesktop
                ? 12
                : 18,
          }}
        >
          {displayedScore ? (
            <>
              <strong
                style={{
                  display: "block",
                  color: "#f8fafc",
                                    fontSize:
                    isMobile
                      ? 23
                      : isDesktop
                      ? 27
                      : 34,
                  fontWeight: 900,
                  whiteSpace:
                    "nowrap",
                }}
              >
                {
                  displayedScore.awayScore
                }{" "}
                -{" "}
                {
                  displayedScore.homeScore
                }
              </strong>

              {isLive && !hasOfficialScore ? (
  <span
    style={{
      display: "block",
      marginTop: 4,
      color: "#cbd5e1",
      fontSize: 10,
      fontWeight: 800,
      whiteSpace: "nowrap",
    }}
  >
    {getQuarterLabel(
      liveGame?.status?.period
    )}

    {liveGame?.status?.clock
      ? ` · ${liveGame.status.clock}`
      : ""}
  </span>
) : (
  <span
    style={{
      display: "block",
      marginTop: 4,
      color: "#94a3b8",
      fontSize: 10,
      fontWeight: 900,
      letterSpacing: "0.7px",
    }}
  >
    {hasOfficialScore || liveGame?.status?.state === "post" ? "FINAL" : "À confirmer"}
  </span>
)}
            </>
          ) : (
            <strong
              style={{
                color: "#64748b",
                fontSize:
                  isMobile
                    ? 20
                    : 28,
              }}
            >
              @
            </strong>
          )}
        </div>

        {/* ÉQUIPE DOMICILE */}

        <div
          style={{
            minWidth: 0,
            textAlign: "center",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent:
                "center",
            }}
          >
            <TeamLogo
              logo={getTeamLogo(
                game.home_team
              )}
              name={
                game.home_team
              }
                            size={
                isMobile
                  ? 62
                  : isDesktop
                  ? 64
                  : 86
              }
            />
          </div>

          <strong
            style={{
              display: "block",
              marginTop: 6,
              color: "#f8fafc",
                            fontSize:
                isMobile
                  ? 14
                  : isDesktop
                  ? 15
                  : 19,
              fontWeight: 900,
            }}
          >
            {game.home_team}
          </strong>
<span
  style={{
    display: "block",
    marginTop: 4,
    color: "#94a3b8",
    fontSize:
      isMobile
        ? 10
        : 12,
    fontWeight: 700,
    lineHeight: 1.2,
    whiteSpace: "nowrap",
  }}
>
  {formatTeamRecord(
    game.home_team
  )}
</span>
          {/* QB LIVE SOUS SON ÉQUIPE */}

          <LiveTeamQbs
            uncertainty={uncertainty}
            qbPicks={
              homeLiveQbs
            }
            players={
              players
            }
            qbRatings={
              qbRatings
            }
            liveGames={
              liveGames
            }
            isMobile={
              isMobile
            }
          />
        </div>
      </div>

      {/* =====================================================
          CONSENSUS
          ===================================================== */}

      {sortedPicks.length > 0 && (
        <div
          style={{
            marginTop: 17,
            padding:
              "8px 12px",
            borderRadius: 10,
            background:
              "rgba(30,41,59,0.76)",
            border:
              "1px solid rgba(148,163,184,0.08)",
            display: "flex",
            alignItems:
              "center",
            justifyContent:
              "center",
            gap: 8,
            flexWrap: "wrap",
            color: "#cbd5e1",
            fontSize: 12,
          }}
        >
          <span
            style={{
              color: "#94a3b8",
            }}
          >
            Choix du pool
          </span>

          <span
            style={{
              color: "#22c55e",
            }}
          >
            •
          </span>

          <strong>
            {awayCount}{" "}
            {game.away_team}
          </strong>

          <span
            style={{
              color: "#22c55e",
            }}
          >
            •
          </span>

          <strong>
            {homeCount}{" "}
            {game.home_team}
          </strong>
        </div>
      )}

      {sortedPicks.length ===
        0 && (
        <div
          style={{
            marginTop: 16,
            padding:
              "14px 0 2px",
            textAlign:
              "center",
            color: "#64748b",
            fontSize: 13,
          }}
        >
          Aucun choix soumis pour ce match.
        </div>
      )}

      {/* =====================================================
          PICKS MOBILE
          ===================================================== */}

      {sortedPicks.length > 0 &&
        isMobile && (
          <div
            style={{
              marginTop: 12,
            }}
          >
            {sortedPicks.map(
              (pick, index) => (
                <PickRow
                  key={pick.id}
                  pick={pick}
                  game={game}
                  players={
                    players
                  }
                  getTeamLogo={
                    getTeamLogo
                  }
                  isMobile={
                    true
                  }
                  showBottomBorder={
                    index <
                    sortedPicks.length -
                      1
                  }
                />
              )
            )}
          </div>
        )}

          {/* =====================================================
          PICKS DESKTOP
          ===================================================== */}

      {sortedPicks.length > 0 &&
        !isMobile && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns:
                "minmax(0,1fr) minmax(0,1fr)",
              marginTop:
                isDesktop
                  ? 10
                  : 14,
            }}
          >
            {/* COLONNE GAUCHE */}

            <div
              style={{
                paddingRight:
                  isDesktop
                    ? 7
                    : 14,
              }}
            >
              {leftPicks.map(
                (pick, index) => (
                  <PickRow
                    key={pick.id}
                    pick={pick}
                    game={game}
                    players={
                      players
                    }
                    getTeamLogo={
                      getTeamLogo
                    }
                    isMobile={
                      false
                    }
                    isDesktop={
                      isDesktop
                    }
                    showBottomBorder={
                      index <
                      leftPicks.length -
                        1
                    }
                  />
                )
              )}
            </div>

            {/* COLONNE DROITE */}

            <div
              style={{
                paddingLeft:
                  isDesktop
                    ? 7
                    : 14,
                borderLeft:
                  "1px solid rgba(148,163,184,0.12)",
              }}
            >
              {rightPicks.map(
                (pick, index) => (
                  <PickRow
                    key={pick.id}
                    pick={pick}
                    game={game}
                    players={
                      players
                    }
                    getTeamLogo={
                      getTeamLogo
                    }
                    isMobile={
                      false
                    }
                    isDesktop={
                      isDesktop
                    }
                    showBottomBorder={
                      index <
                      rightPicks.length -
                        1
                    }
                  />
                )
              )}
            </div>
          </div>
                )}
    </section>
  );
}

/* =========================================================
   PAGE
   ========================================================= */

export default function TousLesChoix() {
  const [signalFinalGames] = useState(() => createLiveFinalSignal(rawSupabase.auth));
  const [
    players,
    setPlayers,
  ] = useState([]);

  const [
    picks,
    setPicks,
  ] = useState([]);

  const [
    qbPicks,
    setQbPicks,
  ] = useState([]);

  const [
    qbRatings,
    setQbRatings,
  ] = useState([]);

  const [
    teams,
    setTeams,
  ] = useState([]);

  const [
    weekGames,
    setWeekGames,
  ] = useState([]);
const [
  allWeekGames,
  setAllWeekGames,
] = useState([]);
  const [
    currentWeek,
    setCurrentWeek,
  ] = useState(null);

  const [
    viewedWeek,
    setViewedWeek,
  ] = useState(null);

  const [
    availableWeeks,
    setAvailableWeeks,
  ] = useState([]);

  const [
    qbSeasonAverages,
    setQbSeasonAverages,
  ] = useState({});

  const [
    message,
    setMessage,
  ] = useState("");

  const [
    loading,
    setLoading,
  ] = useState(true);

   const [
    isMobile,
    setIsMobile,
  ] = useState(false);

  const [
    isDesktop,
    setIsDesktop,
  ] = useState(false);

  /*
   * ESPN temporaire.
   *
   * Rien de ce state n'est écrit
   * dans Supabase.
   */
  const [
    liveGames,
    setLiveGames,
  ] = useState({});

  const {theme, pageClassName, gameAccent} = useSeasonalTheme(weekGames, {activeWeek: currentWeek, viewedWeek});

  const [viewerId, setViewerId] = useState(null);
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_, session) => {
      setViewerId(session?.user?.id ?? null);
    });
    return () => subscription.unsubscribe();
  }, []);
  // Decorate only the picks returned by the normal, permission-filtered query.
  const visibleWeek = !loading && viewedWeek === currentWeek && qbPicks.length > 0 &&
    qbPicks.every(pick => Number(pick.week) === viewedWeek) ? viewedWeek : null;
  const uncertainty = useQbUncertainty(supabase, viewerId, visibleWeek);

    /* =========================================================
     RESPONSIVE
     ========================================================= */

  useEffect(() => {
    const updateResponsive = () => {
      const width =
        window.innerWidth;

      setIsMobile(
        width < 700
      );

      setIsDesktop(
        width >= 900
      );
    };

    updateResponsive();

    window.addEventListener(
      "resize",
      updateResponsive
    );

    return () => {
      window.removeEventListener(
        "resize",
        updateResponsive
      );
    };
  }, []);

  /* =========================================================
     BASE
     ========================================================= */

  useEffect(() => {
    async function loadBaseData() {
      setLoading(true);

      const {
        data: settingsData,
      } = await supabase
        .from("settings")
        .select("*")
        .single();

      const activeWeek =
        Number(
          settingsData
            ?.current_week
        ) || 1;

      const {
        data: teamsData,
      } = await supabase
        .from("teams")
        .select("*");

      setTeams(
        teamsData || []
      );
      setCurrentWeek(activeWeek);
      setViewedWeek(activeWeek);

      const {
        data: usersData,
      } = await supabase
        .from("users")
        .select(`
          id,
          email,
          display_name,
          real_name
        `);

      setPlayers(
        usersData || []
      );

      const {
        data: weeksData,
      } = await supabase
        .from("games")
        .select("week")
        .eq(
          "is_pool_eligible",
          true
        );

      const weeks =
        Array.from(
          new Set(
            (
              weeksData || []
            )
              .map((game) =>
                Number(
                  game.week
                )
              )
              .filter(
                (week) =>
                  Number.isFinite(
                    week
                  ) &&
                  week <=
                    activeWeek
              )
          )
        ).sort(
          (a, b) =>
            a - b
        );

      setAvailableWeeks(
        weeks.length > 0
          ? weeks
          : [activeWeek]
      );

      setLoading(false);
    }

    loadBaseData();
  }, []);

  /* =========================================================
     DONNÉES DE LA SEMAINE
     ========================================================= */

  useEffect(() => {
    if (
      viewedWeek == null ||
      currentWeek == null
    ) {
      return;
    }

    async function loadWeekData() {
      setLoading(true);
      setMessage("");

      /*
       * Quand on change de semaine,
       * on vide les données ESPN
       * de l'ancienne semaine.
       */
      setLiveGames({});

       /* =====================================================
         TOUS LES MATCHS NFL DE LA SEMAINE
         ===================================================== */

      const {
        data: allGamesData,
        error: gamesError,
      } = await supabase
        .from("games")
        .select(`
          id,
          week,
          season,
          season_type,
          away_team,
          home_team,
          away_score,
          home_score,
          result_status,
          game_date,
          external_game_id,
          is_pool_eligible
        `)
        .eq(
          "week",
          viewedWeek
        )
        .order(
          "game_date",
          {
            ascending: true,
          }
        );

      if (gamesError) {
        setMessage(
          "Erreur matchs : " +
            gamesError.message
        );

        setLoading(false);
        return;
      }

      /*
       * Tous les matchs NFL servent
       * au suivi ESPN des QB.
       */
      const allGames = await confirmLegacyRegularResults(allGamesData || [],teams,{
        season: await supabase.regularSeason?.(),
      });

      setAllWeekGames(
        allGames
      );

      /*
       * Seuls les matchs admissibles
       * sont affichés dans Tous les choix.
       */
      const games =
        allGames.filter(
          (game) =>
            game.is_pool_eligible ===
            true
        );

      setWeekGames(
        games
      );

      /* PICKS */

      const gameIds =
        games.map(
          (game) =>
            game.id
        );

      let weekPicks = [];

      if (
        gameIds.length > 0
      ) {
        const {
          data: picksData,
          error: picksError,
        } = await supabase
          .from("picks")
          .select(`
            id,
            user_id,
            game_id,
            picked_team,
            predicted_spread,
            updated_at
          `)
          .in(
            "game_id",
            gameIds
          );

        if (picksError) {
          setMessage(
            "Erreur choix : " +
              picksError.message
          );

          setLoading(false);
          return;
        }

        weekPicks =
          picksData || [];
      }

      setPicks(
        weekPicks
      );

      /* QB PICKS */

      const {
        data: qbData,
        error: qbError,
      } = await supabase
        .from("qb_picks")
        .select(`
          id,
          user_id,
          week,
          qb_id,
          selected_qb_name,
          selected_espn_athlete_id,
          selected_team,
          created_at
        `)
        .eq(
          "week",
          viewedWeek
        )
        .order(
          "created_at",
          {
            ascending: true,
          }
        );

      if (qbError) {
        setMessage(
          "Erreur QB : " +
            qbError.message
        );

        setLoading(false);
        return;
      }

      setQbPicks(
        qbData || []
      );

      /* RATINGS OFFICIELS */

      const {
        data: ratingsData,
        error: ratingsError,
      } = await supabase
        .from("qb_ratings")
        .select("*")
        .eq(
          "week",
          viewedWeek
        );

      if (ratingsError) {
        setMessage(
          "Erreur ratings : " +
            ratingsError.message
        );

        setLoading(false);
        return;
      }

      setQbRatings(
        ratingsData || []
      );

      /* =====================================================
         MOYENNES SAISON QB — STATS NFL ENREGISTRÉES
         =====================================================
         
         Source unique :
         qb_weekly_stats
         
         Ces données sont alimentées par la mise à jour
         Admin et ne proviennent PAS du suivi ESPN live
         de cette page.
         
         IMPORTANT POUR L'HISTORIQUE :
         
         Si on regarde la semaine 1, on calcule la moyenne
         jusqu'à la semaine 1.
         
         Si on regarde la semaine 2, on calcule la moyenne
         jusqu'à la semaine 2.
         
         Ainsi, une ancienne semaine ne montre pas une
         moyenne provenant du futur.
         ===================================================== */

      const {
        data: weeklyQbStatsData,
        error: weeklyQbStatsError,
      } = await supabase
        .from(
          "qb_weekly_stats"
        )
        .select(
          "week, espn_athlete_id, passer_rating"
        )
        .lte(
          "week",
          viewedWeek
        );

      if (
        weeklyQbStatsError
      ) {
        console.error(
          "Erreur chargement moyennes saison QB :",
          weeklyQbStatsError.message
        );
      }

      const averages = {};

      (
        weeklyQbStatsData || []
      ).forEach(
        (row) => {
          const athleteId =
            row
              .espn_athlete_id;

          const rating =
            Number(
              row
                .passer_rating
            );

          if (
            !athleteId ||
            !Number.isFinite(
              rating
            )
          ) {
            return;
          }

          const key =
            String(
              athleteId
            );

          if (
            !averages[key]
          ) {
            averages[key] = {
              total: 0,
              count: 0,
            };
          }

          averages[
            key
          ].total +=
            rating;

          averages[
            key
          ].count += 1;
        }
      );

      const formatted = {};

      Object.keys(
        averages
      ).forEach(
        (athleteId) => {
          formatted[
            athleteId
          ] =
            averages[
              athleteId
            ].total /
            averages[
              athleteId
            ].count;
        }
      );

      setQbSeasonAverages(
        formatted
      );

      setLoading(false);
    }

    loadWeekData();
  }, [
    viewedWeek,
    currentWeek,
  ]);

  /* =========================================================
     ESPN LIVE + POST-MATCH
     ========================================================= */

  useEffect(() => {
    /*
     * Seulement la semaine active.
     */
   if (
  viewedWeek == null ||
  currentWeek == null ||
  viewedWeek !==
    currentWeek ||
  allWeekGames.length === 0
) {
      setLiveGames({});
      return;
    }

    let cancelled = false;

    async function refreshLive() {
      const gamesToMonitor =
  allWeekGames.filter(
    (game) =>
      game.external_game_id
  );

     if (
  gamesToMonitor.length === 0
) {
  return;
}

      const results = {};
      const finalGameIds = [];

    await Promise.all(
  gamesToMonitor.map(
          async (game) => {
            try {
              const response =
                await fetch(
                  `https://site.api.espn.com/apis/site/v2/sports/football/nfl/summary?event=${game.external_game_id}`,
                  {
                    cache:
                      "no-store",
                  }
                );

              if (!response.ok) {
                return;
              }

              const summary =
                await response.json();
              if (isFinalEspnCompetition(summary?.header?.competitions?.[0])) {
                finalGameIds.push(game.id);
              }

              const status =
                getLiveGameStatus(
                  summary
                );

              /*
               * IMPORTANT :
               *
               * AVANT :
               * on gardait uniquement "in".
               *
               * MAINTENANT :
               * on garde "in" ET "post".
               *
               * Ainsi, le score et le
               * passer rating ne disparaissent
               * plus à la fin du match.
               */
              if (
                status.state !==
                  "in" &&
                status.state !==
                  "post"
              ) {
                return;
              }

              const score =
                getLiveScore(
                  summary
                );

              if (!score) {
                return;
              }

              const competition =
                summary?.header
                  ?.competitions
                  ?.[0];

              const competitors =
                competition
                  ?.competitors ||
                [];

              const teamNames =
                competitors
                  .flatMap(
                    (team) => [
                      team?.team
                        ?.abbreviation,
                      team?.team
                        ?.shortDisplayName,
                      team?.team
                        ?.displayName,
                      team?.team
                        ?.name,
                    ]
                  )
                  .filter(Boolean)
                  .map((value) =>
                    String(value)
                      .toLowerCase()
                      .trim()
                  );

              results[
  game.id
] = {
  gameId:
    game.id,

  isPoolEligible:
    game.is_pool_eligible ===
    true,

  /*
   * Noms EXACTS du match provenant
   * de notre base Supabase.
   *
   * Ils servent au matching fiable
   * entre un QB et SON match.
   */
  homeTeam:
    game.home_team,

  awayTeam:
    game.away_team,

  status,

  score,

  teamNames,

  passers:
    getLivePassers(
      summary
    ),
};
            } catch (error) {
              console.error(
                `Erreur ESPN match ${game.external_game_id}:`,
                error
              );
            }
          }
        )
      );

      /*
       * IMPORTANT :
       *
       * On ne remplace plus tout le state
       * par "results".
       *
       * On fusionne les nouvelles données
       * avec les dernières données connues.
       *
       * Donc si ESPN rate une lecture
       * temporairement, le score/rating
       * ne disparaît pas immédiatement.
       */
      if (!cancelled) {
        setLiveGames(
          (previous) => ({
            ...previous,
            ...results,
          })
        );
        void signalFinalGames(finalGameIds);
      }
    }

    /*
     * Lecture immédiate.
     */
    refreshLive();

    /*
     * Rafraîchissement toutes
     * les 30 secondes.
     */
    const interval =
      window.setInterval(
        refreshLive,
        30000
      );

    return () => {
      cancelled = true;

      window.clearInterval(
        interval
      );
    };
}, [
  allWeekGames,
  viewedWeek,
  currentWeek,
  signalFinalGames,
]);

  /* =========================================================
     LOGO ÉQUIPE
     ========================================================= */

  const getTeamLogo =
    (teamName) => {
      const team =
        teams.find(
          (t) =>
            t.name
              ?.toLowerCase()
              .trim() ===
            teamName
              ?.toLowerCase()
              .trim()
        );

      return team?.espn_abbr
        ? `https://a.espncdn.com/i/teamlogos/nfl/500/${team.espn_abbr.toLowerCase()}.png`
        : team?.logo ||
            null;
    };
     const getTeamInfo = (
    teamName
  ) => {
    return teams.find(
      (t) =>
        t.name
          ?.toLowerCase()
          .trim() ===
        teamName
          ?.toLowerCase()
          .trim()
    );
  };

  const translateDivision = (
    division
  ) => {
    if (!division) {
      return "";
    }

    const value =
      String(division)
        .trim()
        .toUpperCase();

    const map = {
      "AFC EAST": "AFC Est",
      "AFC NORTH": "AFC Nord",
      "AFC SOUTH": "AFC Sud",
      "AFC WEST": "AFC Ouest",

      "NFC EAST": "NFC Est",
      "NFC NORTH": "NFC Nord",
      "NFC SOUTH": "NFC Sud",
      "NFC WEST": "NFC Ouest",
    };

    return (
      map[value] ||
      division
    );
  };

  const formatDivisionRank = (
    rank
  ) => {
    const value =
      Number(rank);

    if (!value) {
      return "";
    }

    return value === 1
      ? "1er"
      : `${value}e`;
  };

  const formatTeamRecord = (
    teamName
  ) => {
    const team =
      getTeamInfo(
        teamName
      );

    if (!team) {
      return "";
    }

    const wins =
      Number(
        team.wins || 0
      );

    const losses =
      Number(
        team.losses || 0
      );

    const ties =
      Number(
        team.ties || 0
      );

    const record =
      ties > 0
        ? `${wins}-${losses}-${ties}`
        : `${wins}-${losses}`;

    const division =
      translateDivision(
        team.division_name
      );

    const gamesPlayed =
      wins +
      losses +
      ties;

    /*
     * Avant le premier match :
     * 0-0 • NFC Ouest
     *
     * Après le début de la saison :
     * 1-0 • 1er NFC Ouest
     */
    if (gamesPlayed === 0) {
      return division
        ? `${record} • ${division}`
        : record;
    }

    const rank =
      formatDivisionRank(
        team.division_rank
      );

    if (
      rank &&
      division
    ) {
      return `${record} • ${rank} ${division}`;
    }

    if (division) {
      return `${record} • ${division}`;
    }

    return record;
  };

    /* =========================================================
     RENDER
     ========================================================= */

  return (
    <main
      className={`page${pageClassName ? ` ${pageClassName}` : ""}`}
      data-seasonal-theme={theme || undefined}
      style={
        isDesktop
          ? {
              maxWidth: 1280,
              width: "calc(100% - 48px)",
              margin: "0 auto",
              paddingTop: 112,
              boxSizing: "border-box",
            }
          : undefined
      }
    >
      <section className="header-card">
        <h1>
          Tous les choix 👀
        </h1>

        <p>
          Choix de tous les joueurs
          pour la semaine{" "}
          {viewedWeek || "..."}.
        </p>
      </section>

      <WeekNavigator
        viewedWeek={
          viewedWeek
        }
        availableWeeks={
          availableWeeks
        }
        currentWeek={
          currentWeek
        }
        onChange={
          setViewedWeek
        }
        isMobile={
          isMobile
        }
      />

      {message && (
        <p
          style={{
            color: "#f87171",
            marginTop: 12,
          }}
        >
          {message}
        </p>
      )}

      {loading && (
        <p
          style={{
            color: "#94a3b8",
            marginTop: 16,
          }}
        >
          Chargement...
        </p>
      )}

      {!loading && (
        <>
          {/* =================================================
              QB DE LA SEMAINE
              ================================================= */}

          <QbWeekSection
            uncertainty={uncertainty}
            qbPicks={
              qbPicks
            }
            qbRatings={
              qbRatings
            }
            players={
              players
            }
            qbSeasonAverages={
              qbSeasonAverages
            }
            getTeamLogo={
              getTeamLogo
            }
            isMobile={
              isMobile
            }
            isDesktop={
              isDesktop
            }
            liveGames={
              liveGames
            }
          />

          {/* =================================================
              MATCHS
              Desktop : 2 cartes par rangée
              Mobile/tablette : 1 carte par rangée
              ================================================= */}

          {weekGames.length ===
          0 ? (
            <section className="card">
              <p
                style={{
                  margin: 0,
                  color: "#94a3b8",
                }}
              >
                Aucun match admissible
                pour cette semaine.
              </p>
            </section>
          ) : (
            <div
              style={{
                display: "grid",
                gridTemplateColumns:
                  isDesktop
                    ? "repeat(2, minmax(0, 1fr))"
                    : "1fr",
                gap:
                  isDesktop
                    ? 18
                    : 0,
                alignItems: "start",
              }}
            >
              {weekGames.map(
                (game, index) => {
                  const gamePicks =
                    picks.filter(
                      (pick) =>
                        pick.game_id ===
                        game.id
                    );

                  return (
                    <GamePicksCard
                      key={game.id}
                      uncertainty={uncertainty}
                      game={game}
                      seasonalAccent={gameAccent(game, index)}
                      gamePicks={
                        gamePicks
                      }
                      players={
                        players
                      }
                      getTeamLogo={
                        getTeamLogo
                      }
                      formatTeamRecord={
                        formatTeamRecord
                      }
                      isMobile={
                        isMobile
                      }
                      isDesktop={
                        isDesktop
                      }
                      liveGame={
                        liveGames[
                          game.id
                        ] || null
                      }
                      qbPicks={
                        qbPicks
                      }
                      qbRatings={
                        qbRatings
                      }
                      liveGames={
                        liveGames
                      }
                    />
                  );
                }
              )}
            </div>
          )}
        </>
      )}

      <BottomNav />
    </main>
  );
}

export {GamePicksCard as SeasonalCollectiveGameSample};
