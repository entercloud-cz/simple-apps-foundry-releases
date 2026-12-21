import type { Instance } from "../provisioning/model.js";
import { CheckFailed } from "./common.js";

/**
 * ADR-0081 section 5, "Dispatches are checked": a run of core's delivery or website workflow that a `workflow_dispatch`
 * started is accepted only from the portal's GitHub App. Anyone with write access to an app's repository could dispatch
 * its caller, and the portal is where a redeploy, a rollback or a production request is asked for, allowed and
 * recorded (who asked, ADR-0075). One check for both workflows: `platform pipeline delivery-run` and `website-run`
 * call it before they decide anything else of a dispatch.
 *
 * - **Who the App is:** instance.yaml `scm.github.apps.portal.slug`, which `platform instance sync --github-apps` writes
 *   from `platform github apps create`, and which reaches the run in its view (DELIVERY_READS dispatch-origin, ADR-0090
 *   section 8). GitHub names an App's bot account `<slug>[bot]`; no person's account can have that name (a login has no
 *   brackets).
 * - **Who started the run:** the runner's own GITHUB_ACTOR and GITHUB_TRIGGERING_ACTOR, which a workflow can't set.
 *   GITHUB_ACTOR is who started the run's first attempt; GITHUB_TRIGGERING_ACTOR who started this attempt, the same
 *   account unless the attempt is a re-run, which GitHub runs with the first actor's rights. Both must be the portal
 *   App's bot. So a person's "Re-run" of a portal dispatch is refused: the portal recorded who asked for that deploy,
 *   and a re-run by someone else would deploy again in that person's name, outside the portal's role check. A failed
 *   deploy is asked for again in the portal (a new dispatch); a push's re-run is no dispatch and isn't checked here.
 *   Verify in sandbox: GH-44.
 * - **Fails closed:** without the slug in instance.yaml, and with either variable missing or another account, the run
 *   stops before it asks for anything else. CheckFailed, exit 1.
 */

/** A GitHub App's slug (instance.schema.json scm.github.apps.*.slug). */
const APP_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** An account as a message names it: a plain login or a bot's, never anything else. */
const SHOWN_ACTOR_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

/** The portal App's bot account, `<slug>[bot]`; undefined when instance.yaml doesn't name the slug. */
export function portalBot(inst: Pick<Instance, "scm">): string | undefined {
  const slug: unknown = inst.scm.github?.apps?.portal?.slug;
  return typeof slug === "string" && APP_SLUG_RE.test(slug) ? `${slug}[bot]` : undefined;
}

/** Throws CheckFailed unless the run's actor and this attempt's actor are both the portal App's bot account. */
export function checkDispatch(inst: Pick<Instance, "scm">, env: NodeJS.ProcessEnv, what: string): void {
  const bot = portalBot(inst);
  if (bot === undefined) {
    throw new CheckFailed([
      `instance.yaml names no portal App (scm.github.apps.portal.slug), so no dispatch of ${what} is accepted: only the portal's GitHub App may dispatch one (ADR-0081 section 5). The platform team writes the slug with \`platform instance sync --github-apps\` (instance.sh github-apps); provisioning then brings it to every repository.`,
    ]);
  }
  const shown = (v: string): string => (SHOWN_ACTOR_RE.test(v) ? v : "another account");
  const actor = env.GITHUB_ACTOR ?? "";
  const triggering = env.GITHUB_TRIGGERING_ACTOR ?? "";
  if (actor.toLowerCase() !== bot) {
    throw new CheckFailed([
      `this run of ${what} was dispatched by ${actor ? shown(actor) : "nobody GitHub names"}, not by the portal's App ${bot}: only the portal dispatches a run (ADR-0081 section 5). Ask for the deploy in the portal.`,
    ]);
  }
  if (triggering.toLowerCase() !== bot) {
    throw new CheckFailed([
      `this attempt of the portal's run of ${what} was started by ${triggering ? shown(triggering) : "nobody GitHub names"}, not by the portal's App ${bot}: a re-run of a dispatched run is refused, because the portal records who asked for each deploy (ADR-0081 section 5). Ask for it again in the portal.`,
    ]);
  }
}
