// Run reports live as `<id>.json` under `run-reports/` in the server home,
// reusing the watched collection-store machinery the other bot stores use.
import {
  BotRunReport,
  BotRunReportError,
  type BotRunReportListInput,
  type BotRunReportListResult,
  type BotRunReportPublishInput,
  type BotRunReportPublishResult,
  type BotRunReportResumeInput,
  type BotRunReportResumeResult,
  classifyRunOutcomeFromOutput,
  shouldNotifyForRunReport,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { Workflows } from "../workflows/Workflows.ts";
import * as CollectionStore from "./collectionStore.ts";

const RETENTION = 200;

const reportError = (message: string, cause?: unknown) =>
  new BotRunReportError({ message, ...(cause === undefined ? {} : { cause }) });

const decodeReport = Schema.decodeUnknownEffect(BotRunReport);

export class RunReportService extends Context.Service<
  RunReportService,
  {
    readonly list: (input: BotRunReportListInput) => Effect.Effect<BotRunReportListResult>;
    readonly subscribeList: (input: BotRunReportListInput) => Stream.Stream<BotRunReportListResult>;
    readonly publish: (
      input: BotRunReportPublishInput,
    ) => Effect.Effect<BotRunReportPublishResult, BotRunReportError>;
    readonly resume: (
      input: BotRunReportResumeInput,
    ) => Effect.Effect<BotRunReportResumeResult, BotRunReportError>;
    /** Reports worth a notification, published exactly once each. */
    readonly notifications: PubSub.PubSub<BotRunReport>;
    readonly watchReady: Effect.Effect<void>;
  }
>()("simplycode/bots/RunReportService") {}

const applyFilter = (
  reports: ReadonlyArray<BotRunReport>,
  input: BotRunReportListInput,
): ReadonlyArray<BotRunReport> => {
  let out = reports;
  if (input.botId !== undefined) out = out.filter((report) => report.botId === input.botId);
  if (input.projectId !== undefined)
    out = out.filter((report) => report.projectId === input.projectId);
  const sorted = [...out].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return input.limit !== undefined ? sorted.slice(0, input.limit) : sorted;
};

export const layer = Layer.effect(
  RunReportService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pathSvc = yield* Path.Path;
    const settings = yield* ServerSettingsService;
    const workflows = yield* Workflows;
    const scope = yield* Effect.scope;

    const store = yield* CollectionStore.makeCollectionStore<string, BotRunReport>({
      directory: pathSvc.join(config.baseDir, "run-reports"),
      kind: "run report",
      decode: decodeReport,
      decodeId: (value) => (value.length > 0 ? value : undefined),
    });
    const notifications = yield* PubSub.unbounded<BotRunReport>();
    // Checkpoint independent of the retained files: eviction must not make a
    // transition look unreported, or every snapshot recreates old reports and
    // crowds out newer ones. In-memory only — after a restart a republished
    // transition self-evicts through its transition-time createdAt.
    const observed = yield* Ref.make<ReadonlyMap<string, BotRunReport>>(new Map());

    const isEnabled = Effect.map(settings.getSettings, (s) => s.botRunReportsEnabled).pipe(
      Effect.catchTags({ ServerSettingsError: () => Effect.succeed(false) }),
    );

    const publish = Effect.fn("RunReportService.publish")(function* (
      input: BotRunReportPublishInput,
    ) {
      if (!(yield* isEnabled)) {
        return yield* reportError("Bot run reports are disabled.");
      }
      const existing = yield* store
        .items()
        .pipe(Effect.mapError((cause) => reportError("Could not read run reports.", cause)));
      const duplicate = existing.find((report) => report.dedupeKey === input.dedupeKey);
      if (duplicate !== undefined) {
        // A question report saved before the watcher carried choices (or by an
        // older server) has no answer buttons forever unless the still-open
        // question fills them in. Only missing choices are merged: the id,
        // timestamps and notification stamp all stay exactly as saved.
        const target = duplicate.resumeTarget;
        const incoming = input.resumeTarget;
        if (
          target?.kind === "workflow_question" &&
          incoming?.kind === "workflow_question" &&
          (target.choices === undefined || target.choices.length === 0) &&
          incoming.choices !== undefined &&
          incoming.choices.length > 0
        ) {
          const merged = {
            ...duplicate,
            resumeTarget: { ...target, choices: incoming.choices },
          };
          yield* store
            .write(merged)
            .pipe(
              Effect.mapError((cause) => reportError("Could not persist the run report.", cause)),
            );
          yield* Ref.update(observed, (seen) => {
            if (!seen.has(input.dedupeKey)) return seen;
            return new Map(seen).set(input.dedupeKey, merged);
          });
          return { report: merged, deduped: true } satisfies BotRunReportPublishResult;
        }
        return { report: duplicate, deduped: true } satisfies BotRunReportPublishResult;
      }
      const alreadyObserved = (yield* Ref.get(observed)).get(input.dedupeKey);
      if (alreadyObserved !== undefined) {
        return { report: alreadyObserved, deduped: true } satisfies BotRunReportPublishResult;
      }

      const now = DateTime.formatIso(yield* DateTime.now);
      const notify = shouldNotifyForRunReport({ outcome: input.outcome, notifiedAt: null });
      const id = yield* store
        .allocateId(input.title)
        .pipe(Effect.mapError((cause) => reportError("Could not allocate a report id.", cause)));
      const { occurredAt, ...reportFields } = input;
      const report = yield* decodeReport({
        ...reportFields,
        evidence: input.evidence ?? [],
        id,
        // Stamped after the notification is enqueued below, never before: consumers
        // gate on notifiedAt being null, so a pre-stamped event can never be delivered.
        notifiedAt: null,
        // Transition time when the caller knows it: a republished old transition
        // sorts as the oldest report instead of jumping ahead of newer ones.
        createdAt: occurredAt ?? now,
        updatedAt: now,
      }).pipe(Effect.mapError((cause) => reportError("Report payload is invalid.", cause)));

      yield* store
        .write(report)
        .pipe(Effect.mapError((cause) => reportError("Could not persist the run report.", cause)));
      // Recorded only after the write lands: a failed write must not skip the
      // transition forever, or one disk error loses the report until restart.
      yield* Ref.update(observed, (seen) => new Map(seen).set(input.dedupeKey, report));

      // Bounded retention: drop the oldest beyond the latest RETENTION reports.
      const all = yield* store
        .items()
        .pipe(Effect.mapError((cause) => reportError("Could not read run reports.", cause)));
      let evicted = false;
      if (all.length > RETENTION) {
        const ordered = [...all].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        for (const stale of ordered.slice(RETENTION)) {
          if (stale.id === report.id) evicted = true;
          yield* store.remove(stale.id).pipe(Effect.ignore);
        }
      }

      // A backfilled transition pruned above must not notify or be stamped:
      // the stamp write would recreate the file retention just removed.
      if (notify && !evicted) {
        yield* PubSub.publish(notifications, report);
        const stamped = { ...report, notifiedAt: now };
        yield* store
          .write(stamped)
          .pipe(
            Effect.mapError((cause) => reportError("Could not persist the run report.", cause)),
          );
        return { report: stamped, deduped: false } satisfies BotRunReportPublishResult;
      }
      return { report, deduped: false } satisfies BotRunReportPublishResult;
    });

    const resume = Effect.fn("RunReportService.resume")(function* (input: BotRunReportResumeInput) {
      const report = yield* store
        .find(input.reportId)
        .pipe(Effect.mapError((cause) => reportError("Could not read run reports.", cause)));
      if (report === undefined) {
        return yield* reportError(`No run report with id '${input.reportId}'.`);
      }
      const target = report.resumeTarget;
      if (target === undefined) {
        return yield* reportError("This report has nothing to resume.");
      }
      switch (target.kind) {
        case "workflow_question": {
          // Only a missing choice is rejected here: an empty string can be a
          // legitimately declared literal, and the workflow validates membership.
          if (input.choice === undefined) {
            return yield* reportError("Answering a workflow question needs a choice.");
          }
          // ask() validates a { choice, reason? } object; a bare string is always rejected.
          const answerValue = {
            choice: input.choice,
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
          };
          yield* workflows
            .answer(target.runId, target.questionName, answerValue)
            .pipe(
              Effect.mapError((cause) =>
                reportError("Could not answer the workflow question.", cause),
              ),
            );
          return { resumed: true, runId: target.runId } satisfies BotRunReportResumeResult;
        }
        case "workflow_paused": {
          yield* workflows
            .resume(target.runId)
            .pipe(
              Effect.mapError((cause) => reportError("Could not resume the workflow run.", cause)),
            );
          return { resumed: true, runId: target.runId } satisfies BotRunReportResumeResult;
        }
        case "thread_approval": {
          return {
            resumed: true,
            threadId: target.threadId,
          } satisfies BotRunReportResumeResult;
        }
      }
    });

    // Workflow entry point: ended or paused runs in every snapshot publish a
    // deduped report. The dedupeKey carries the run status, so repeats of the
    // same transition across snapshots are no-ops.
    yield* Stream.runForEach(workflows.watch, (snapshot) =>
      Effect.gen(function* () {
        if (!(yield* isEnabled)) return;
        for (const run of snapshot.runs) {
          const question = snapshot.questions.find((candidate) => candidate.runId === run.runId);
          if (question !== undefined) {
            const questionTitle =
              typeof question.request === "object" &&
              question.request !== null &&
              "title" in question.request &&
              typeof (question.request as { readonly title?: unknown }).title === "string"
                ? ((question.request as { readonly title: string }).title as string)
                : question.name;
            const questionChoices =
              typeof question.request === "object" &&
              question.request !== null &&
              "choices" in question.request &&
              Array.isArray((question.request as { readonly choices?: unknown }).choices)
                ? (question.request as { readonly choices: ReadonlyArray<unknown> }).choices.filter(
                    (choice): choice is string => typeof choice === "string",
                  )
                : [];
            yield* publish({
              dedupeKey: `workflow:${run.runId}:question:${question.name}`,
              sourceKind: "workflow",
              sourceId: run.workflow,
              title: run.title,
              outcome: "needs_you",
              summary: questionTitle,
              workflowRunId: run.runId,
              occurredAt: question.askedAt,
              resumeTarget: {
                kind: "workflow_question" as const,
                runId: run.runId,
                questionName: question.name,
                choices: questionChoices,
              },
              evidence: [
                {
                  label: run.title,
                  kind: "workflow_run" as const,
                  reference: run.runId,
                  ...(run.detail === null ? {} : { detail: run.detail }),
                },
                ...(question.thread === null
                  ? []
                  : [
                      {
                        label: questionTitle,
                        kind: "thread" as const,
                        reference: question.thread.threadId,
                      },
                    ]),
              ],
            }).pipe(Effect.ignore);
          }
          const ended =
            run.status === "completed" ||
            run.status === "skipped" ||
            run.status === "stopped" ||
            run.status === "cancelled";
          if (!ended && run.status !== "paused") continue;
          const outcome = ended
            ? classifyRunOutcomeFromOutput({
                workflowStatus: run.status,
                workflowResult: run.result,
              })
            : "needs_you";
          yield* publish({
            dedupeKey: `workflow:${run.runId}:${run.status}`,
            sourceKind: "workflow",
            sourceId: run.workflow,
            title: run.title,
            outcome,
            summary: run.detail ?? run.title,
            workflowRunId: run.runId,
            occurredAt: run.endedAt ?? run.updatedAt,
            evidence: [
              {
                label: run.title,
                kind: "workflow_run",
                reference: run.runId,
                ...(run.detail === null ? {} : { detail: run.detail }),
              },
            ],
            ...(run.status === "paused"
              ? { resumeTarget: { kind: "workflow_paused" as const, runId: run.runId } }
              : {}),
          }).pipe(Effect.ignore);
        }
        // Questions answered anywhere — the report button, the Workflows page or
        // the agent thread — simply vanish from the next snapshot, and answering
        // a closed question is a silent no-op. Retire the buttons by clearing
        // the choices: none render, and the merge path can refill them if the
        // same question ever reopens.
        const openQuestionKeys = new Set(
          snapshot.questions.map((question) => `${question.runId}:${question.name}`),
        );
        const reports = yield* store.items().pipe(Effect.orElseSucceed(() => []));
        for (const report of reports) {
          const target = report.resumeTarget;
          if (target?.kind !== "workflow_question") continue;
          if ((target.choices ?? []).length === 0) continue;
          if (openQuestionKeys.has(`${target.runId}:${target.questionName}`)) continue;
          // Mutate under the store lock rather than writing the snapshot back:
          // a report evicted by retention since this sweep read the list must
          // stay evicted, and one republished since merges against its current
          // record instead of the stale copy.
          const written = yield* store
            .update(report.id, (current) => {
              const currentTarget = current.resumeTarget;
              if (currentTarget?.kind !== "workflow_question") return undefined;
              return { ...current, resumeTarget: { ...currentTarget, choices: [] } };
            })
            .pipe(Effect.orElseSucceed(() => false));
          if (written) {
            yield* Ref.update(observed, (seen) => {
              if (!seen.has(report.dedupeKey)) return seen;
              return new Map(seen).set(report.dedupeKey, {
                ...report,
                resumeTarget: { ...target, choices: [] },
              });
            });
          }
        }
      }),
    ).pipe(Effect.ignoreCause, Effect.forkIn(scope));

    return RunReportService.of({
      list: Effect.fn("RunReportService.list")((input) =>
        store.items().pipe(
          Effect.map((items) => ({ reports: applyFilter(items, input) })),
          Effect.orElseSucceed(() => ({ reports: [] })),
        ),
      ),
      subscribeList: (input) =>
        store.changes.pipe(
          Stream.map((current) => ({
            reports: applyFilter([...current.items.values()], input),
          })),
        ),
      publish,
      resume,
      notifications,
      watchReady: store.watchReady,
    });
  }),
);
