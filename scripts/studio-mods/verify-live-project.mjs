// The project-mod part of verify-live.mjs: a mod a team shares by committing
// it under `<project>/.specweave/mods/<name>/`.
//
// It runs in the same private home, thread and window as the rest, after the
// machine mod's walk:
//
//   7. a mod is committed in the thread's project. With no reload the thread
//      says the project includes a mod, and Settings > Mods lists it under the
//      project as "Needs review"; nothing of it runs;
//   8. a session that is not a person's has no working Approve for it, and its
//      own `mods.approve` call naming the project is refused;
//   9. the person approves it in Settings. It runs in the open thread's window
//      and its pane says which project it comes from;
//  10. a checkout that changes its files pauses it, and the checkout back to
//      the approved bytes runs it again with nothing new approved;
//  11. the agent proposes a second mod with scope "project": the files land in
//      the project's own folder, the card names the project, and the person's
//      Approve on it runs the mod;
//  12. a second private home that has the same project folder still lists the
//      mod as pending, with no source: the approval did not travel.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const TEAM_MOD = "team-pane";
export const SHARED_MOD = "team-notes";

const manifestOf = (name, description) => ({
  name,
  version: "0.1.0",
  description,
  main: "./register.js",
});
export const sharedManifest = manifestOf(SHARED_MOD, "Notes the team shares");
export const teamModule = (name, mark) => `export function register(on) {
  on("app.start", ($, e, next) => {
    $.ui.toast("${name} runs ${mark}");
    $.ui.open({ id: "team", title: "${name}" });
    return next(e);
  });
  on("ui.render", { component: "Pane", requestId: "team" }, () =>
    h("Text", { tone: "strong" }, "${name} pane ${mark}"),
  );
}
`;

const approveEnabled = (page) =>
  page.waitForFunction(
    () =>
      [...document.querySelectorAll("[data-mod-approval-card] button")].some(
        (button) => button.textContent?.trim() === "Approve" && !button.disabled,
      ),
    undefined,
    { timeout: 15000 },
  );

// A running mod's pane opens over Settings as a dialog; it is closed so the
// rows behind it can be reached.
const closeModPane = async (target) => {
  const pane = target.getByRole("dialog").filter({ hasText: /^.*From the [\w-]+ mod/su });
  if (
    await pane
      .first()
      .waitFor({ timeout: 4000 })
      .then(
        () => true,
        () => false,
      )
  ) {
    await target.keyboard.press("Escape");
    await pane.first().waitFor({ state: "hidden", timeout: 10000 });
  }
};

export async function projectModPath(ctx) {
  const {
    out,
    origin,
    projectId,
    projectRoot,
    projectTitle,
    state,
    bin,
    serverEnv,
    session,
    rpc,
    until,
    check,
    page,
    signedIn,
    pairedCode,
    codeWindow,
    send,
    toolLog,
    freePort,
    home,
  } = ctx;
  const shared = NodePath.join(projectRoot, ".specweave/mods");
  const teamFolder = NodePath.join(shared, TEAM_MOD);
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", ["-C", projectRoot, ...args], {
      env: serverEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const frames = (name) => page.locator(`iframe[title="Persi mod ${name}"]`).count();
  const listed = async (using, name) =>
    (await rpc(using, "mods.list")).mods.find(
      (mod) => mod.name === name && mod.project?.id !== undefined,
    );
  const approvalsPath = NodePath.join(state, "userdata/mod-approvals.json");
  const approvals = () =>
    NodeFS.existsSync(approvalsPath) ? JSON.parse(NodeFS.readFileSync(approvalsPath, "utf8")) : {};
  const projectKey = (name) => `project:${projectId}:${name}`;

  // 7. A teammate's mod arrives through the repository.
  NodeFS.mkdirSync(teamFolder, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(teamFolder, "mod.json"),
    `${JSON.stringify(manifestOf(TEAM_MOD, "A pane the team shares"), null, 2)}\n`,
  );
  NodeFS.writeFileSync(NodePath.join(teamFolder, "register.js"), teamModule(TEAM_MOD, "p1"));
  const mainBranch = git("rev-parse", "--abbrev-ref", "HEAD").trim();
  git("add", ".specweave/mods");
  git("commit", "-m", "Share the team pane");
  const offered = await until("the project's mod is listed", async () => {
    const mod = await listed(session, TEAM_MOD);
    return { ok: mod !== undefined, value: mod, seen: mod };
  });
  check(
    "a mod committed in the project is offered as pending, with its project and no source",
    offered.status === "pending" &&
      offered.project.id === projectId &&
      offered.project.title === projectTitle &&
      offered.source === undefined &&
      offered.starter === undefined,
    { status: offered.status, project: offered.project },
  );
  await page.getByText("This project includes 1 mod", { exact: true }).waitFor({ timeout: 20000 });
  check("the open thread says, with no reload, that its project includes a mod", true);
  check("nothing of the pending project mod runs", (await frames(TEAM_MOD)) === 0);
  await page.screenshot({ path: NodePath.join(out, "project-notice.png") });

  const settings = await signedIn(pairedCode());
  await settings.goto(origin + "/settings/mods");
  await closeModPane(settings);
  const row = settings.locator(`[data-mod-row="${TEAM_MOD}"][data-mod-origin="project"]`);
  await row.getByText("Needs review").waitFor({ timeout: 30000 });
  check(
    "Settings lists it under its project, apart from machine mods and starters",
    (await settings.locator(`[data-project-mods="${projectTitle}"]`).count()) === 1 &&
      (await row.locator("[data-mod-row-origin]").textContent()).includes(
        `From the project ${projectTitle}`,
      ) &&
      (await settings.locator(`#mod-${TEAM_MOD}`).count()) === 0,
  );
  await settings.screenshot({ path: NodePath.join(out, "project-settings-pending.png") });

  // 8. A session that is not a person's cannot approve it.
  await codeWindow.goto(origin + "/settings/mods");
  await closeModPane(codeWindow);
  const codeRow = codeWindow.locator(`[data-mod-row="${TEAM_MOD}"][data-mod-origin="project"]`);
  await codeRow.getByText("Needs review").waitFor({ timeout: 30000 });
  await codeRow.getByRole("button", { name: "Review and approve" }).click();
  const refusedDialog = codeWindow.getByRole("alertdialog");
  await refusedDialog.locator("[data-mod-approve-blocked]").waitFor({ timeout: 15000 });
  check(
    "the startup link's window has no working Approve for a project mod",
    await refusedDialog.getByRole("button", { name: "Approve", exact: true }).isDisabled(),
  );
  await codeWindow.screenshot({ path: NodePath.join(out, "project-refused.png") });
  const codeSession = {
    origin,
    cookie: (await codeWindow.context().cookies())
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; "),
  };
  const rawApprove = await rpc(codeSession, "mods.approve", {
    name: TEAM_MOD,
    sha256: offered.sha256,
    projectId,
  }).then(
    (value) => ({ refused: false, detail: JSON.stringify(value).slice(0, 300) }),
    (error) => ({ refused: true, detail: String(error?.message ?? error) }),
  );
  check(
    "its own mods.approve call naming the project is refused as not a person's",
    rawApprove.refused && /Only a person using Persi can approve a mod/u.test(rawApprove.detail),
    rawApprove.detail,
  );
  await codeWindow.context().close();
  check(
    "nothing was approved for the project mod",
    approvals()[projectKey(TEAM_MOD)] === undefined &&
      approvals()[TEAM_MOD] === undefined &&
      (await listed(session, TEAM_MOD)).status === "pending" &&
      (await frames(TEAM_MOD)) === 0,
  );

  // 9. The person approves it in Settings; it runs in the open thread's window.
  await row.getByRole("button", { name: "Review and approve" }).click();
  const dialog = settings.getByRole("alertdialog");
  await dialog.getByText(`Approve ${TEAM_MOD}?`).waitFor();
  check(
    "the review names the project and the fingerprint it approves",
    (await dialog.textContent()).includes(`comes from the project ${projectTitle}`) &&
      (await dialog.textContent()).includes(offered.sha256),
  );
  await settings.screenshot({ path: NodePath.join(out, "project-review.png") });
  const approvedAt = Date.now();
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByText(`${TEAM_MOD} runs p1`, { exact: true }).first().waitFor({ timeout: 15000 });
  const projectRunningMs = Date.now() - approvedAt;
  await row.getByText("Running").waitFor({ timeout: 15000 });
  check("the approved project mod runs in the open window", (await frames(TEAM_MOD)) === 1);
  const pane = page.locator("[data-mod-pane]").filter({ hasText: `${TEAM_MOD} pane p1` });
  await pane.waitFor({ timeout: 15000 });
  check(
    "its pane says which project it comes from",
    (await pane.locator("[data-mod-pane-origin]").textContent()).trim() ===
      `From the ${TEAM_MOD} mod, shared by the project ${projectTitle}`,
  );
  const saved = approvals();
  check(
    "the approval is kept on this machine under the project's key, and nothing in the repository changed",
    saved[projectKey(TEAM_MOD)]?.sha256 === offered.sha256 &&
      saved[projectKey(TEAM_MOD)]?.project === projectId &&
      saved[TEAM_MOD] === undefined &&
      git("status", "--porcelain").trim() === "",
    Object.keys(saved),
  );
  await page.screenshot({ path: NodePath.join(out, "project-running.png") });
  await settings.screenshot({ path: NodePath.join(out, "project-settings-running.png") });

  // 10. A checkout that changes the files pauses it; the approved bytes run again.
  git("checkout", "-b", "teammate-change");
  NodeFS.writeFileSync(NodePath.join(teamFolder, "register.js"), teamModule(TEAM_MOD, "p2"));
  git("commit", "-am", "Change the team pane");
  const pausedAt = Date.now();
  await row.getByText("Changed, paused").waitFor({ timeout: 15000 });
  await page.waitForFunction(
    (title) => document.querySelector(`iframe[title="${title}"]`) === null,
    `Persi mod ${TEAM_MOD}`,
    { timeout: 15000 },
  );
  const projectPausedMs = Date.now() - pausedAt;
  check(
    "a checkout with other contents pauses the project mod, and those contents never run",
    (await page.getByText(`${TEAM_MOD} runs p2`).count()) === 0 &&
      (await listed(session, TEAM_MOD)).source === undefined,
  );
  await settings.screenshot({ path: NodePath.join(out, "project-settings-paused.png") });
  git("checkout", mainBranch);
  await row.getByText("Running").waitFor({ timeout: 15000 });
  await page.waitForFunction(
    (title) => document.querySelector(`iframe[title="${title}"]`) !== null,
    `Persi mod ${TEAM_MOD}`,
    { timeout: 15000 },
  );
  check(
    "the checkout back to the approved bytes runs it again, with nothing new approved",
    approvals()[projectKey(TEAM_MOD)]?.sha256 === offered.sha256 &&
      (await page.getByText(`${TEAM_MOD} runs p2`).count()) === 0,
  );

  // 11. The agent shares a mod through the project; the card names the project.
  const before = NodeFS.readFileSync(toolLog, "utf8").trim().split("\n").length;
  await send("Share notes with the team. SHARE:s1", "mods-live-share");
  const proposal = await until("the agent proposed a project mod", async () => {
    const lines = NodeFS.readFileSync(toolLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    return { ok: lines.length === before + 1, value: lines.at(-1)?.outcome, seen: lines.length };
  });
  const sharedFolder = NodePath.join(shared, SHARED_MOD);
  check(
    "mod_propose with scope project writes into the thread's own project and asks",
    proposal.status === "asked" &&
      proposal.scope === "project" &&
      proposal.project === projectTitle &&
      NodeFS.realpathSync(proposal.folder) === NodeFS.realpathSync(sharedFolder) &&
      NodeFS.existsSync(NodePath.join(sharedFolder, "register.js")) &&
      !NodeFS.existsSync(NodePath.join(state, "userdata/mods", SHARED_MOD)),
    proposal,
  );
  const card = page
    .locator("[data-mod-approval-card]")
    .filter({ hasText: "Needs your review" })
    .filter({ hasText: SHARED_MOD })
    .first();
  await card.waitFor({ timeout: 30000 });
  await card.locator('[data-mod-origin="project"]').waitFor({ timeout: 15000 });
  check(
    "the card says the mod comes from the project and names it",
    (await card.locator("[data-mod-origin]").textContent()).includes(
      `From the project ${projectTitle}`,
    ) && (await card.textContent()).includes(proposal.sha256),
  );
  check("nothing of the proposed project mod runs", (await frames(SHARED_MOD)) === 0);
  await approveEnabled(page);
  await page.screenshot({ path: NodePath.join(out, "project-card-waiting.png") });
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await page
    .getByText(`${SHARED_MOD} runs s1`, { exact: true })
    .first()
    .waitFor({ timeout: 15000 });
  check(
    "approved on its card by the person, the proposed project mod runs",
    (await frames(SHARED_MOD)) === 1 &&
      approvals()[projectKey(SHARED_MOD)]?.project === projectId &&
      approvals()[SHARED_MOD] === undefined,
  );
  await page.screenshot({ path: NodePath.join(out, "project-card-approved.png") });
  await settings.context().close();

  // 12. A second private home with the same project: the approval did not travel.
  const secondState = NodePath.join(home, "teammate-state");
  NodeFS.mkdirSync(NodePath.join(secondState, "userdata"), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(
    NodePath.join(secondState, "userdata/settings.json"),
    JSON.stringify({ providerInstances: {} }),
    { mode: 0o600 },
  );
  const port = await freePort();
  const secondOrigin = `http://127.0.0.1:${port}`;
  const second = NodeChildProcess.spawn(
    process.execPath,
    [
      bin,
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--base-dir",
      secondState,
      "--no-browser",
    ],
    { cwd: secondState, env: serverEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    await new Promise((done, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("The second home did not start")), 60000);
      const observe = (chunk) => {
        output += chunk;
        if (/(?:^|\n)Token: [^\s]+/.test(output)) {
          clearTimeout(timer);
          done();
        }
      };
      second.stdout.on("data", observe);
      second.stderr.on("data", observe);
      second.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`The second home exited: ${code}`));
      });
    });
    const secondCode = () =>
      JSON.parse(
        NodeChildProcess.execFileSync(
          process.execPath,
          [bin, "auth", "pairing", "create", "--base-dir", secondState, "--json"],
          { cwd: secondState, env: serverEnv, encoding: "utf8" },
        ),
      ).credential;
    const signIn = await fetch(`${secondOrigin}/api/auth/browser-session`, {
      method: "POST",
      headers: { Origin: secondOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ credential: secondCode() }),
    });
    NodeAssert.equal(signIn.status, 200, "sign-in to the second home failed");
    const secondSession = {
      origin: secondOrigin,
      cookie: signIn.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; "),
    };
    // The same checkout, added as a project of the second home.
    const bound = await rpc(secondSession, "projects.createNew", {
      parentPath: projectRoot,
      name: projectTitle,
    });
    check(
      "the second home has the same project folder",
      bound.existing === true &&
        NodeFS.realpathSync(bound.workspaceRoot) === NodeFS.realpathSync(projectRoot),
      bound,
    );
    const theirs = await until("the second home lists the project's mods", async () => {
      const mods = (await rpc(secondSession, "mods.list")).mods.filter(
        (mod) => mod.project !== undefined,
      );
      return { ok: mods.length === 2, value: mods, seen: mods.map((mod) => mod.name) };
    });
    check(
      "both project mods are still pending there, with the same fingerprints and no source",
      theirs.every((mod) => mod.status === "pending" && mod.source === undefined) &&
        theirs.find((mod) => mod.name === TEAM_MOD)?.sha256 === offered.sha256 &&
        theirs.find((mod) => mod.name === SHARED_MOD)?.sha256 === proposal.sha256,
      theirs.map((mod) => ({ name: mod.name, status: mod.status })),
    );
    check(
      "the second home holds no approval at all",
      !NodeFS.existsSync(NodePath.join(secondState, "userdata/mod-approvals.json")),
    );
    const teammate = await ctx.browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    await teammate.addInitScript(() => {
      if (window !== window.top) return;
      localStorage.setItem(
        "studio:client-settings:v1",
        JSON.stringify({ onboardingCompletedAt: "2026-10-09T00:00:00.000Z" }),
      );
    });
    const auth = await teammate.request.post(secondOrigin + "/api/auth/browser-session", {
      data: { credential: secondCode() },
      headers: { Origin: secondOrigin },
    });
    NodeAssert.equal(auth.status(), 200);
    const teammatePage = await teammate.newPage();
    await teammatePage.goto(secondOrigin + "/settings/mods");
    const theirRow = teammatePage.locator(
      `[data-mod-row="${TEAM_MOD}"][data-mod-origin="project"]`,
    );
    await theirRow.getByText("Needs review").waitFor({ timeout: 30000 });
    check(
      "the second home's window shows it as needing review and runs nothing",
      (await teammatePage.locator('iframe[title^="Persi mod "]').count()) === 0,
    );
    await teammatePage.screenshot({ path: NodePath.join(out, "project-second-home.png") });
    await teammate.close();
  } finally {
    const stopped = new Promise((resolve) => second.once("exit", resolve));
    second.kill("SIGTERM");
    await Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, 5000))]);
  }
  return { projectRunningMs, projectPausedMs };
}
