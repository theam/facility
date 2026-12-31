import {
  attentionItems,
  budgetReservations,
  createDb,
  type FacilityDb,
  projects,
  stories,
  storyMessages,
  turnEvents,
  turns,
  turnUsage,
} from "@facility/db";
import {
  and,
  asc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  notExists,
  or,
} from "drizzle-orm";
import PgBoss from "pg-boss";
import pino from "pino";
import { readConfig } from "./config.js";
import { createGithubClientFactory } from "./github/client.js";
import { registerGithubWebhookWorker } from "./github/webhook-worker.js";
import { CostBudgetService } from "./insights/costs.js";
import { reconciliationPage } from "./reconciliation.js";
import type { StoryConsultationService } from "./stories/consultations.js";
import { StoryIntegrationNotifications } from "./stories/integration-notifications.js";
import type { StoryWorkspaceService } from "./stories/service.js";
import type { StoryTitleService } from "./stories/titles.js";
import { createStoryDomain } from "./story-domain.js";
import { configureTurnQueue } from "./turn-queue.js";
import { FOLLOWUP_TRIGGER } from "./turns/followup.js";
import { ecsTaskProtection, WorkerTurnGuard } from "./worker-task-protection.js";

const TURN_LEASE_TIMEOUT_MS = 2 * 60 * 1_000;
const PENDING_MESSAGE_RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1_000;

export async function startWorker() {
  const config = readConfig();
  const logger = pino({ level: config.logLevel });
  const turnGuard = new WorkerTurnGuard(await ecsTaskProtection(process.env), logger);
  const { db, client } = createDb(config.databaseUrl);
  const boss = new PgBoss({ connectionString: config.databaseUrl });
  boss.on("error", (error) => logger.error({ err: error }, "pg-boss error"));
  await boss.start();
  const githubFactory = createGithubClientFactory(config, db);
  const storyDomain = createStoryDomain({
    db,
    config,
    githubFactory,
    enqueue: (queue, data) => boss.send(queue, data),
  });
  const queues = [
    "turns.dispatch",
    "github.webhook",
    "github.mirror",
    "agent.schedules",
    "stories.title",
    "stories.consultation",
    "stories.preview-convergence",
    "stories.delivery-integration",
    "stories.complete",
    "stories.integrations",
  ];
  for (const queue of queues) {
    await boss.createQueue(queue);
  }
  await configureTurnQueue(boss);
  await boss.updateQueue("stories.consultation", {
    name: "stories.consultation",
    retryLimit: 0,
    expireInSeconds: 180,
  });
  // A provider hiccup retries a few times; the story keeps its provisional title meanwhile.
  await boss.updateQueue("stories.title", {
    name: "stories.title",
    retryLimit: 3,
    retryDelay: 15,
    retryBackoff: true,
  });
  await boss.updateQueue("stories.delivery-integration", {
    name: "stories.delivery-integration",
    retryLimit: 0,
  });
  await boss.updateQueue("stories.complete", { name: "stories.complete", retryLimit: 0 });
  const interruptedAtStartup = await recoverInterruptedTurns(
    db,
    storyDomain.stories,
    new Date(),
    TURN_LEASE_TIMEOUT_MS,
    (turn) => storyDomain.dispatcher.activateQueuedSuccessor(turn),
  );
  const queuedAtStartup = await recoverQueuedTurns(db, (queue, data, options) =>
    boss.send(queue, data, options ?? {}),
  );
  const pendingMessagesAtStartup = await recoverPendingMessages(db, (story) =>
    storyDomain.dispatcher.activateQueuedStorySuccessor(story),
  );
  await storyDomain.consultations.recover();
  await recoverPendingConsultations(storyDomain.consultations, (queue, data) =>
    boss.send(queue, data),
  );
  const observedPreviewsAtStartup = await storyDomain.previewConvergence.reconcileObserved();
  const previewLifecycleAtStartup = await storyDomain.previewConvergence.reconcileLifecycle();
  const recoveredPreviewsAtStartup = await storyDomain.previewConvergence.recover();
  await storyDomain.reviewCycles.recover();
  const recoveredCompletionAtStartup = await storyDomain.completion.recover();
  if (interruptedAtStartup > 0 || queuedAtStartup > 0 || pendingMessagesAtStartup > 0) {
    logger.info(
      {
        interruptedTurns: interruptedAtStartup,
        queuedTurns: queuedAtStartup,
        pendingMessages: pendingMessagesAtStartup,
      },
      "recovered durable turns at startup",
    );
  }
  for (const queue of queues) {
    if (queue === "github.webhook") {
      await registerGithubWebhookWorker(
        boss,
        (inboundEventId) => storyDomain.githubTriggers.handleInbound(inboundEventId),
        logger,
      );
      continue;
    }
    await boss.work(queue, async (jobs: PgBoss.Job<unknown>[]) => {
      const job = jobs[0];
      const jobId = job?.id;
      const data = job?.data;
      let result: Record<string, unknown> | undefined;
      if (queue === "turns.dispatch") {
        const dispatched = await turnGuard.run(() =>
          storyDomain.dispatcher
            .dispatch(data as { orgId: string; projectId: string; turnId: string })
            .catch((error: unknown) => {
              logger.error(
                {
                  event: "worker.turn_dispatch_failed",
                  turnId: (data as { turnId: string }).turnId,
                  jobId,
                },
                "turn dispatch escaped terminal handling; lease recovery will reconcile it",
              );
              throw error;
            }),
        );
        // Agent output belongs in scoped, redacted turn events, not infrastructure logs.
        result = {
          claimed: dispatched.claimed,
          ...("state" in dispatched ? { state: dispatched.state } : {}),
          ...("retryAfter" in dispatched ? { retryAfter: dispatched.retryAfter } : {}),
          orgId: (data as { orgId: string }).orgId,
          projectId: (data as { projectId: string }).projectId,
          turnId: (data as { turnId: string }).turnId,
        };
      } else if (queue === "github.mirror") {
        result = await storyDomain.mirror.syncAll();
      } else if (queue === "stories.integrations" && githubFactory) {
        result = await new StoryIntegrationNotifications(
          db,
          storyDomain.backlog,
          config.previewSites ?? [],
          githubFactory,
          config.nativePreviews,
        ).tick();
        if (result.failed)
          logger.warn(
            { failed: result.failed },
            "lifecycle notifications deferred; inspect durable notification cursors",
          );
      } else if (queue === "stories.consultation") {
        const input = data as {
          orgId: string;
          projectId: string;
          storyId: string;
          consultationId: string;
        };
        try {
          result = await turnGuard.run(() => storyDomain.consultations.dispatch(input));
        } catch {
          logger.error(
            {
              event: "worker.consultation_settlement_failed",
              consultationId: input.consultationId,
              jobId,
            },
            "consultation recovery will reconcile its durable attempt",
          );
          throw new Error("consultation_settlement_failed");
        }
      } else if (queue === "stories.preview-convergence") {
        result = await turnGuard.run(() =>
          storyDomain.previewConvergenceExecutor.dispatch(
            data as { orgId: string; projectId: string; storyId: string },
          ),
        );
      } else if (queue === "stories.delivery-integration") {
        result = await storyDomain.completion.dispatchIntegration(
          data as { orgId: string; projectId: string; storyId: string },
        );
      } else if (queue === "stories.complete") {
        result = await storyDomain.completion.dispatchCompletion(
          data as { orgId: string; projectId: string; storyId: string },
        );
      } else if (queue === "stories.title") {
        const outcome = await storyDomain.titles.generate(
          data as { orgId: string; projectId: string; storyId: string },
        );
        if (outcome.outcome === "retry") {
          throw new Error(`story title generation will retry: ${outcome.reason}`);
        }
        result = { ...outcome, title: undefined };
      } else if (queue === "agent.schedules") {
        const interruptedTurns = await recoverInterruptedTurns(
          db,
          storyDomain.stories,
          new Date(),
          TURN_LEASE_TIMEOUT_MS,
          (turn) => storyDomain.dispatcher.activateQueuedSuccessor(turn),
        );
        const recoveredTurns = await recoverQueuedTurns(db, (name, payload, options) =>
          boss.send(name, payload, options ?? {}),
        );
        const pendingMessages = await recoverPendingMessages(db, (story) =>
          storyDomain.dispatcher.activateQueuedStorySuccessor(story),
        );
        const suspendedWorkspaces = await storyDomain.stories.suspendFailedWorkspaces();
        const recoveredConsultations = await storyDomain.consultations.recover();
        const pendingConsultations = await recoverPendingConsultations(
          storyDomain.consultations,
          (name, payload) => boss.send(name, payload),
        );
        const pendingTitles = await recoverPendingTitles(storyDomain.titles, (name, payload) =>
          boss.send(name, payload),
        );
        const observedPreviews = await storyDomain.previewConvergence.reconcileObserved();
        const previewLifecycle = await storyDomain.previewConvergence.reconcileLifecycle();
        const recoveredPreviews = await storyDomain.previewConvergence.recover();
        const recoveredCompletion = await storyDomain.completion.recover();
        const recoveredReviewCycles = await storyDomain.reviewCycles.recover();
        result = {
          ...(await storyDomain.scheduler.tick()),
          interruptedTurns,
          recoveredTurns,
          pendingMessages,
          suspendedWorkspaces,
          pendingTitles,
          recoveredConsultations,
          pendingConsultations,
          observedPreviews,
          previewLifecycle,
          recoveredPreviews,
          recoveredCompletion,
          recoveredReviewCycles,
        };
      }
      logger.info({ queue, jobId, ...result }, "worker completed job");
    });
  }
  await boss.schedule("agent.schedules", "* * * * *", {});
  await boss.schedule("github.mirror", "*/10 * * * *", {});
  await boss.schedule("stories.integrations", "* * * * *", {});
  logger.info(
    {
      queues,
      observedPreviewsAtStartup,
      previewLifecycleAtStartup,
      recoveredPreviewsAtStartup,
      recoveredCompletionAtStartup,
    },
    "facility worker started",
  );
  boss.on("stopped", () => void client.end());
  return {
    stop: () => {
      turnGuard.close();
      return boss.stop({ graceful: true, timeout: 30_000, close: true });
    },
  };
}

/** Recover only queued consultations; a submitted provider call is never retried. */
export async function recoverPendingConsultations(
  consultations: Pick<StoryConsultationService, "pending">,
  enqueue: (queue: string, data: Record<string, unknown>) => Promise<unknown>,
) {
  const pending = await consultations.pending();
  for (const item of pending) await enqueue("stories.consultation", item);
  return pending.length;
}

/** Titles whose job was lost (restart, crash) are queued again; generation itself stays idempotent. */
export async function recoverPendingTitles(
  titles: Pick<StoryTitleService, "pending">,
  enqueue: (queue: string, data: Record<string, unknown>) => Promise<unknown>,
  now = new Date(),
  olderThanMs = 2 * 60 * 1_000,
) {
  const pending = await titles.pending(new Date(now.getTime() - olderThanMs));
  for (const story of pending) await enqueue("stories.title", story);
  return pending.length;
}

export async function recoverQueuedTurns(
  db: FacilityDb,
  enqueue: (
    queue: string,
    data: Record<string, unknown>,
    options?: PgBoss.SendOptions,
  ) => Promise<unknown>,
  limit = 1_000,
) {
  const queued = await db
    .select({
      id: turns.id,
      orgId: turns.orgId,
      projectId: turns.projectId,
      triggerType: turns.triggerType,
    })
    .from(turns)
    .where(
      and(
        eq(turns.state, "queued"),
        or(isNull(turns.retryAfter), lte(turns.retryAfter, new Date())),
      ),
    )
    .orderBy(asc(turns.createdAt))
    .limit(limit);
  for (const turn of queued) {
    const payload = {
      orgId: turn.orgId,
      projectId: turn.projectId,
      turnId: turn.id,
    };
    // Concurrent sweeps share a delivery window. A later sweep can redeliver
    // after a queue failure, while the durable turn claim fences execution.
    if (turn.triggerType === FOLLOWUP_TRIGGER)
      await enqueue("turns.dispatch", payload, {
        singletonKey: turn.id,
        singletonSeconds: 60,
        retryLimit: 2,
      });
    else await enqueue("turns.dispatch", payload);
  }
  return queued.length;
}

/**
 * A turn settles before its successor is promoted. If the worker stops in between,
 * the story has a pending message but no turn, so no other sweep can see it.
 */
export async function recoverPendingMessages(
  db: FacilityDb,
  activate: (story: { orgId: string; projectId: string; storyId: string }) => Promise<unknown>,
  now = new Date(),
) {
  // Without a bound, an upgrade would start paid work in every story stranded long ago.
  const settledSince = new Date(now.getTime() - PENDING_MESSAGE_RECOVERY_WINDOW_MS);
  const stranded = await reconciliationPage(db, "pending-messages", (tx, after) =>
    tx
      .select({ id: stories.id, orgId: stories.orgId, projectId: stories.projectId })
      .from(stories)
      .innerJoin(
        projects,
        and(eq(projects.id, stories.projectId), eq(projects.orgId, stories.orgId)),
      )
      .where(
        and(
          after ? gt(stories.id, after) : undefined,
          eq(projects.status, "active"),
          isNull(stories.archivedAt),
          isNull(stories.deletedAt),
          exists(
            tx
              .select({ id: storyMessages.id })
              .from(storyMessages)
              .where(
                and(
                  eq(storyMessages.orgId, stories.orgId),
                  eq(storyMessages.storyId, stories.id),
                  isNull(storyMessages.turnId),
                ),
              ),
          ),
          exists(
            tx
              .select({ id: turns.id })
              .from(turns)
              .where(
                and(
                  eq(turns.orgId, stories.orgId),
                  eq(turns.storyId, stories.id),
                  gte(turns.endedAt, settledSince),
                ),
              ),
          ),
          notExists(
            tx
              .select({ id: turns.id })
              .from(turns)
              .where(
                and(
                  eq(turns.orgId, stories.orgId),
                  eq(turns.storyId, stories.id),
                  or(
                    inArray(turns.state, ["queued", "running"]),
                    // Cancellation is recorded at once, but the agent may still be writing. Its
                    // worker adds the turn.canceled event only after the process has stopped.
                    and(
                      eq(turns.state, "canceled"),
                      isNotNull(turns.startedAt),
                      gte(turns.endedAt, settledSince),
                      notExists(
                        tx
                          .select({ id: turnEvents.turnId })
                          .from(turnEvents)
                          .where(
                            and(
                              eq(turnEvents.orgId, turns.orgId),
                              eq(turnEvents.turnId, turns.id),
                              eq(turnEvents.type, "turn.canceled"),
                            ),
                          ),
                      ),
                    ),
                  ),
                ),
              ),
          ),
          // A failed promotion already asked a person to act; retrying would repeat the notice.
          notExists(
            tx
              .select({ id: attentionItems.id })
              .from(attentionItems)
              .where(
                and(
                  eq(attentionItems.orgId, stories.orgId),
                  eq(attentionItems.storyId, stories.id),
                  eq(attentionItems.kind, "queued_turn_dispatch_error"),
                  eq(attentionItems.status, "open"),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(stories.id))
      // Promotion can read review evidence from GitHub, so keep each tick small.
      .limit(25),
  );
  for (const { id: storyId, orgId, projectId } of stranded)
    await activate({ orgId, projectId, storyId }).catch(() => {
      console.error(JSON.stringify({ event: "message.pending_recovery_failed", storyId }));
    });
  return stranded.length;
}

export async function recoverInterruptedTurns(
  db: FacilityDb,
  stories: StoryWorkspaceService,
  now = new Date(),
  leaseTimeoutMs = TURN_LEASE_TIMEOUT_MS,
  onRecovered?: (turn: {
    orgId: string;
    projectId: string;
    storyId: string;
    turnId: string;
  }) => Promise<unknown>,
) {
  await new CostBudgetService(db).recoverModelCalls(now);
  const staleBefore = new Date(now.getTime() - leaseTimeoutMs);
  const unsettled = await reconciliationPage(db, "turn-usage", (tx, after) =>
    tx
      .select({ id: turns.id, orgId: turns.orgId, projectId: turns.projectId, turnId: turns.id })
      .from(turns)
      .leftJoin(
        turnUsage,
        and(
          eq(turns.id, turnUsage.turnId),
          eq(turns.orgId, turnUsage.orgId),
          eq(turns.projectId, turnUsage.projectId),
        ),
      )
      .leftJoin(
        budgetReservations,
        and(
          eq(budgetReservations.turnId, turns.id),
          eq(budgetReservations.orgId, turns.orgId),
          eq(budgetReservations.projectId, turns.projectId),
          eq(budgetReservations.state, "open"),
        ),
      )
      .where(
        and(
          after ? gt(turns.id, after) : undefined,
          or(
            and(
              or(isNull(turnUsage.id), eq(turnUsage.priced, false)),
              eq(turns.state, "failed"),
              eq(turns.error, "Worker heartbeat expired before the agent turn completed."),
            ),
            and(
              inArray(turns.state, ["succeeded", "failed", "canceled"]),
              or(eq(turnUsage.priced, false), isNotNull(budgetReservations.id)),
            ),
          ),
        ),
      )
      .orderBy(asc(turns.id))
      .limit(1_000),
  );
  for (const turn of unsettled)
    await stories.reconcileInterruptedUsage(turn).catch(() => {
      // Preserve the accounting block and still recover other dead workers.
      console.error(
        JSON.stringify({ event: "turn.usage_reconciliation_failed", turnId: turn.turnId }),
      );
    });
  const running = await db
    .select({
      id: turns.id,
      orgId: turns.orgId,
      projectId: turns.projectId,
      storyId: turns.storyId,
    })
    .from(turns)
    .where(and(eq(turns.state, "running"), lte(turns.updatedAt, staleBefore)))
    .orderBy(asc(turns.updatedAt))
    .limit(1_000);
  let recovered = 0;
  for (const turn of running) {
    let stopped: boolean;
    try {
      stopped = await stories.recoverInterruptedTurn({
        orgId: turn.orgId,
        projectId: turn.projectId,
        turnId: turn.id,
        staleBefore,
      });
    } catch {
      // Keep this writer fenced for retry without starving other dead workers.
      console.error(JSON.stringify({ event: "turn.cleanup_recovery_failed", turnId: turn.id }));
      continue;
    }
    if (stopped) {
      recovered += 1;
      await onRecovered?.({
        orgId: turn.orgId,
        projectId: turn.projectId,
        storyId: turn.storyId,
        turnId: turn.id,
      });
    }
  }
  return recovered;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const boss = await startWorker();
    let closing = false;
    const shutdown = async (signal: NodeJS.Signals) => {
      if (closing) return;
      closing = true;
      console.info(`facility worker received ${signal}; finishing active jobs`);
      try {
        await boss.stop();
      } catch (error) {
        console.error("facility worker shutdown failed", error);
        process.exitCode = 1;
      }
    };
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.once("SIGINT", () => void shutdown("SIGINT"));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
