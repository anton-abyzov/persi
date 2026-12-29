import { expect, it } from "@effect/vitest";
import {
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  type MachineNeeds,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  assertTaskAdmission,
  checkRoutineNeeds,
  suspendedProjectState,
} from "./ScheduledTaskAdmission.ts";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { ProgramSupport } from "../fleet/programSupport.ts";

it.effect(
  "blocks source coordinator routines after transfer and permits acknowledged worker routines",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project");
      const coordinator = ThreadId.make("project-coordinator:project");
      const worker = ThreadId.make("worker");
      for (const state of ["transferring", "transferred"] as const) {
        const check = (threadId: ThreadId | null) =>
          assertTaskAdmission({ id: ScheduledTaskId.make("routine"), projectId, threadId }).pipe(
            Effect.provideService(ProjectStore.ProjectStoreV2, {
              get: () =>
                Effect.succeed(
                  Option.some({
                    projectId,
                    workspaceSettings: {
                      ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
                      coordinatorThreadId: coordinator,
                      coordinatorBinding: { epoch: 0, state },
                    },
                  }),
                ),
            } as unknown as ProjectStore.ProjectStoreV2["Service"]),
            Effect.provideService(SqlClient.SqlClient, (() =>
              Effect.succeed([
                { project_id: projectId, deleted_at: null },
              ])) as unknown as SqlClient.SqlClient),
          );
        expect((yield* Effect.flip(check(coordinator))).message).toContain("handed off");
        for (const destination of [worker, null]) {
          if (state === "transferring")
            expect((yield* Effect.flip(check(destination))).message).toContain("handed off");
          else yield* check(destination);
        }
      }
    }),
);

it.effect("suspends a personal assistant's routines while Persi is off, and only those", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project");
    const admit = (kind: "personal" | "code", aideEnabled: boolean) =>
      assertTaskAdmission({
        id: ScheduledTaskId.make("routine"),
        projectId,
        threadId: null,
      }).pipe(
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          get: () =>
            Effect.succeed(
              Option.some({
                projectId,
                workspaceSettings: { ...DEFAULT_PROJECT_WORKSPACE_SETTINGS, kind },
              }),
            ),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(SqlClient.SqlClient, (() =>
          Effect.succeed([])) as unknown as SqlClient.SqlClient),
        Effect.provide(ServerSettings.layerTest({ aideEnabled })),
      );

    const refused = yield* admit("personal", false).pipe(Effect.flip);
    expect(suspendedProjectState(refused)).toBe("assistant-off");
    yield* admit("personal", true);
    yield* admit("code", false);
  }),
);

it.effect("applies both the routine and the bound thread requirements on every runner", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project");
    const admit = (threadId: ThreadId | null, prompt: string) =>
      assertTaskAdmission(
        {
          id: ScheduledTaskId.make("task"),
          projectId,
          threadId,
          prompt,
        },
        { byRunner: true },
      ).pipe(
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          get: () => Effect.succeed(Option.some({ projectId })),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(SqlClient.SqlClient, (() =>
          Effect.succeed([
            { project_id: projectId, deleted_at: null, machine_needs: '["macos","linux"]' },
          ])) as unknown as SqlClient.SqlClient),
      );
    expect((yield* admit(ThreadId.make("worker"), "Plain").pipe(Effect.flip)).message).toContain(
      "cannot run this work",
    );
    expect((yield* admit(null, "Required program: Unlisted").pipe(Effect.flip)).message).toContain(
      "Cannot verify required program",
    );
    yield* admit(null, "Plain");
  }),
);

it.effect(
  "admits ordinary routine prose and CLI examples while preserving union enforcement with brief.needs",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcessPlatform;
      const localOs: MachineNeeds[number] =
        platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
      const ordinaryPrompts = [
        "Run `curl -s -A 'facebookexternalhit/1.1' https://example.com` and confirm HTTP 200.",
        "In /tmp/check, run `python3 -I status.py`. Use GET only on the scheduler.",
        "A later successful scheduled run alone cannot prove this one.",
        "Spoken requests need Anton at the Mac, so they cannot run in the same idle window.",
        "Recommend that the owner open Bing Webmaster Tools. Report how many pages the run saw.",
        "For Instagram, only use the Postiz API for the status and returned release URL.",
      ];
      for (const prompt of ordinaryPrompts) {
        yield* checkRoutineNeeds({ title: "Daily check", prompt });
        const resolved = yield* checkRoutineNeeds({
          title: "Daily check",
          prompt,
          brief: { inputs: [], output: null, prepareOnly: false, needs: [localOs] },
        });
        expect(resolved).toEqual([localOs]);
      }

      const unknownWithDeclared = yield* checkRoutineNeeds({
        title: "Export clips",
        prompt: "Use Postiz API and WidgetMaker to finish export.",
        brief: { inputs: [], output: null, prepareOnly: false, needs: [localOs] },
      }).pipe(Effect.flip);
      expect(unknownWithDeclared.message).toContain("Cannot verify required program widgetmaker");

      const versionWithDeclared = yield* checkRoutineNeeds({
        title: "Encode video",
        prompt: "Run FFmpeg 7.1 or newer.",
        brief: { inputs: [], output: null, prepareOnly: false, needs: [localOs] },
      }).pipe(Effect.flip);
      expect(versionWithDeclared.message).toMatch(/cannot verify.*version/i);

      const missingProgramWithDeclared = yield* checkRoutineNeeds({
        title: "Render scene",
        prompt: "Use Git and Blender to build the scene.",
        brief: { inputs: [], output: null, prepareOnly: false, needs: [localOs] },
      }).pipe(
        Effect.provideService(ProgramSupport, {
          check: async () => "missing",
        }),
        Effect.flip,
      );
      expect(missingProgramWithDeclared.message).toContain("Blender not installed");
    }),
);
