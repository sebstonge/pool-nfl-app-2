import {morningResults} from '../../../../lib/notifications/morningResults.mjs';
import {regularClient} from "../../../../lib/seasons/regularClient.mjs";
import {loadRegularOrder,remainingSelectionOrder} from "../../../../lib/seasons/selectionOrder.mjs";
import { loadLifecycle, regularIsOpen } from '../../../../lib/lifecycle/context.mjs';
import {
  createClient,
} from "@supabase/supabase-js";

import {
  sendRegularPushToUser as sendPushToUser,
  sendPushToUser as sendPlayoff,
} from "../../../../lib/pushNotifications";

export const runtime =
  "nodejs";

export const dynamic =
  "force-dynamic";

/*
 * =========================================================
 * CONFIGURATION
 * =========================================================
 */

const supabaseUrl =
  process.env
    .NEXT_PUBLIC_SUPABASE_URL;

const serviceRoleKey =
  process.env
    .SUPABASE_SERVICE_ROLE_KEY;

const cronSecret =
  process.env
    .CRON_SECRET;

const rawAdmin =
  createClient(
    supabaseUrl,
    serviceRoleKey,
    {
      auth: {
        persistSession:
          false,
      },
    }
  );

export const maxDuration = 60;

export async function GET(
  request
) {
  const supabaseAdmin=regularClient(rawAdmin);
  try {
    /*
     * =====================================================
     * SÉCURITÉ
     * =====================================================
     */

    const authorization =
      request.headers.get(
        "authorization"
      );

    if (
      !cronSecret ||
      authorization !==
        `Bearer ${cronSecret}`
    ) {
      return Response.json(
        {
          error:
            "Non autorisé",
        },
        {
          status:
            401,
        }
      );
    }

    /*
     * =====================================================
     * HEURE ACTUELLE
     * =====================================================
     */

    const context=await loadLifecycle(rawAdmin);
    const summary=await morningResults(rawAdmin,context,sendPushToUser,sendPlayoff,()=>new Date());
    if (!regularIsOpen(context)) return Response.json({success:!summary.failed,...summary});

    const now =
      new Date()
        .toISOString();

    /*
     * =====================================================
     * NOTIFICATIONS ARRIVÉES À ÉCHÉANCE
     * =====================================================
     */

    const {
      data: events,
      error: eventsError,
    } =
      await supabaseAdmin
        .from(
          "push_notification_events"
        )
        .select(
          `
            id,
            event_key,
            season,
            user_id,
            notification_type,
            week,
            scheduled_for,
            sent_at,
            status
          `
        )
        .not("notification_type", "in", "(qb_final,rankings_updated,rankings_update,playoff_ranking,playoff_qb_final,regular_five_hour,playoff_open,playoff_h24,playoff_morning)")
        .eq(
          "status",
          "pending"
        )
        .is(
          "sent_at",
          null
        )
        .not(
          "scheduled_for",
          "is",
          null
        )
        .lte(
          "scheduled_for",
          now
        )
        .order(
          "scheduled_for",
          {
            ascending:
              true,
          }
        );

    if (
      eventsError
    ) {
      throw eventsError;
    }

    let {sent:sentCount, noSubscription:noSubscriptionCount, failed:failedCount}=summary;

    const results =
      [];

    for (
      const event of events
    ) {
      try {
        /*
         * =================================================
         * CONTENU SELON LE TYPE
         * =================================================
         */

        let title =
          "Pool NFL 🏈";

        let body =
          "Nouvelle notification";

        let url =
          "/";

        /*
         * =================================================
         * TOUR DE SÉLECTION QB
         * =================================================
         */

        if (
          event.notification_type ===
          "qb_turn"
        ) {
          title =
            "⏰ C’est à ton tour";

          body =
            `Tu peux maintenant soumettre ton QB et tes choix pour la semaine ${event.week}.`;

          url =
            "/";
        }

        /*
         * =================================================
         * ENVOI PUSH
         * =================================================
         */

        if (event.notification_type === "qb_turn") {
          const {data:settings,error:settingsError}=await supabaseAdmin
            .from("settings").select("current_week").eq("id",1).single();
          if (settingsError) throw settingsError;
          if (Number(settings?.current_week)!==Number(event.week)) {
            results.push({id:event.id,eventKey:event.event_key,type:event.notification_type,status:"skipped",reason:"stale_week"});
            continue;
          }
          const [order,picks]=await Promise.all([
            loadRegularOrder(supabaseAdmin,Number(event.week)),
            supabaseAdmin.from("qb_picks").select("user_id").eq("week",Number(event.week)),
          ]);
          if (picks.error) throw picks.error;
          if (remainingSelectionOrder(order,picks.data||[]).find(p=>!p.turnPassed)?.id!==event.user_id) {
            results.push({id:event.id,eventKey:event.event_key,type:event.notification_type,status:"skipped",reason:"stale_qb_turn"});
            continue;
          }
        }

        const pushResult =
          await sendPushToUser({
            season: await supabaseAdmin.regularSeason(),
            notificationLog: {eventKey: event.event_key, type: event.notification_type},
            userId:
              event.user_id,

            title,

            body,

            url,
          });

        /*
         * =================================================
         * NOTIFICATION ENVOYÉE
         * =================================================
         */

        if (
          pushResult.sent > 0
        ) {
          const sentAt =
            new Date()
              .toISOString();

          const {
            error:
              updateError,
          } =
            await supabaseAdmin
              .from(
                "push_notification_events"
              )
              .update({
                status:
                  "sent",

                sent_at:
                  sentAt,
              })
              .eq(
                "id",
                event.id
              );

          if (
            updateError
          ) {
            throw updateError;
          }

          sentCount++;

          results.push({
            id:
              event.id,

            eventKey:
              event.event_key,

            type:
              event.notification_type,

            status:
              "sent",

            devices:
              pushResult.sent,
          });

          continue;
        }

        /*
         * =================================================
         * AUCUN ABONNEMENT PUSH
         * =================================================
         */

        const {
          error:
            noSubscriptionError,
        } =
          await supabaseAdmin
            .from(
              "push_notification_events"
            )
            .update({
              status:
                "no_subscription",
            })
            .eq(
              "id",
              event.id
            );

        if (
          noSubscriptionError
        ) {
          throw noSubscriptionError;
        }

        noSubscriptionCount++;

        results.push({
          id:
            event.id,

          eventKey:
            event.event_key,

          type:
            event.notification_type,

          status:
            "no_subscription",
        });
      } catch (
        eventError
      ) {
        console.error(
          "Erreur notification programmée :",
          event.id,
          eventError
        );

        failedCount++;

        /*
         * On laisse pending afin qu'un
         * nouvel essai reste possible.
         */

        results.push({
          id:
            event.id,

          eventKey:
            event.event_key,

          type:
            event.notification_type,

          status:
            "failed",

          error:
            eventError
              ?.message ||
            "Erreur inconnue",
        });
      }
    }

    /*
     * =====================================================
     * RÉPONSE
     * =====================================================
     */

    return Response.json({
      success: failedCount===0,
      processed: events.length,
      summary,

      sent:
        sentCount,

      noSubscription:
        noSubscriptionCount,

      failed:
        failedCount,

      results,
    });
  } catch (
    error
  ) {
    console.error(
      "Erreur route notifications programmées :",
      error
    );

    return Response.json(
      {
        error:
          error?.message ||
          "Erreur inconnue",
      },
      {
        status:
          500,
      }
    );
  }
}
