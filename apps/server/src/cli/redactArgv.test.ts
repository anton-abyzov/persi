import { assert, describe, it } from "@effect/vitest";

import { REDACTED, redactArgv, redactCommandText } from "./redactArgv.ts";

// Built at run time so no secret scanner mistakes the fixtures for real tokens.
const fake = (prefix: string) => `${prefix}${"a1B2c3D4e5".repeat(4)}`;

describe("redactArgv", () => {
  it("hides the value of NAME=value when NAME looks secret, and keeps the rest", () => {
    assert.deepStrictEqual(
      redactArgv([
        "GITHUB_TOKEN=abc123",
        "OPENAI_API_KEY=xyz",
        "DB_PASSWORD=hunter2",
        "CLIENT_SECRET=s3",
        "GH_AUTH=t",
        "--api-key=k",
        "NODE_ENV=test",
        "--reporter=verbose",
        "pnpm",
        "test",
      ]),
      [
        `GITHUB_TOKEN=${REDACTED}`,
        `OPENAI_API_KEY=${REDACTED}`,
        `DB_PASSWORD=${REDACTED}`,
        `CLIENT_SECRET=${REDACTED}`,
        `GH_AUTH=${REDACTED}`,
        `--api-key=${REDACTED}`,
        "NODE_ENV=test",
        "--reporter=verbose",
        "pnpm",
        "test",
      ],
    );
  });

  it("hides the whole value of a secret NAME=value argument, shell characters included", () => {
    assert.deepStrictEqual(
      redactArgv([
        "env",
        "DB_PASSWORD=abc;def&ghi",
        'API_SECRET=s3cr"et|tail',
        "GITHUB_TOKEN=abc def",
        "--api-key='quoted' rest",
        "AUTH_HEADER=a=b=c",
        "NODE_ENV=a;b",
      ]),
      [
        "env",
        `DB_PASSWORD=${REDACTED}`,
        `API_SECRET=${REDACTED}`,
        `GITHUB_TOKEN=${REDACTED}`,
        `--api-key=${REDACTED}`,
        `AUTH_HEADER=${REDACTED}`,
        "NODE_ENV=a;b",
      ],
    );
    // The script after -c is shell text: the value stops at the shell's separators.
    assert.deepStrictEqual(redactArgv(["bash", "-c", "DB_PASSWORD=pw; pnpm test"]), [
      "bash",
      "-c",
      `DB_PASSWORD=${REDACTED}; pnpm test`,
    ]);
    assert.deepStrictEqual(redactArgv(["sh", "-lc", "GITHUB_TOKEN=abc pnpm lint"]), [
      "sh",
      "-lc",
      `GITHUB_TOKEN=${REDACTED} pnpm lint`,
    ]);
  });

  it("hides the argument after a secret flag, whatever it looks like", () => {
    assert.deepStrictEqual(
      redactArgv(["gh", "--token", "abc", "--password", "pw", "--api-key", "k", "run"]),
      ["gh", "--token", REDACTED, "--password", REDACTED, "--api-key", REDACTED, "run"],
    );
    assert.deepStrictEqual(redactArgv(["tool", "--auth", "--verbose"]), [
      "tool",
      "--auth",
      REDACTED,
    ]);
    assert.deepStrictEqual(redactArgv(["vitest", "--passWithNoTests", "src/auth"]), [
      "vitest",
      "--passWithNoTests",
      "src/auth",
    ]);
  });

  it("hides tokens with a known prefix wherever they appear", () => {
    for (const prefix of ["ghp_", "gho_", "ghs_", "github_pat_", "sk-", "xoxb-", "AIza"]) {
      const token = fake(prefix);
      assert.deepStrictEqual(redactArgv(["curl", "-H", `Authorization: Bearer ${token}`]), [
        "curl",
        "-H",
        `Authorization: Bearer ${REDACTED}`,
      ]);
      assert.deepStrictEqual(redactArgv([token]), [REDACTED]);
    }
    // A prefix inside a longer word is not a token.
    assert.deepStrictEqual(redactArgv(["task-runner", "risk-assessment-report"]), [
      "task-runner",
      "risk-assessment-report",
    ]);
  });

  it("hides secrets inside one argument, such as a shell command or a URL", () => {
    const token = fake("gho_");
    const shown = redactCommandText(
      `GITHUB_TOKEN=${token} gh api --token "quoted value" https://user:pw@github.com/x?access_token=q&page=2`,
    );
    assert.strictEqual(
      shown,
      `GITHUB_TOKEN=${REDACTED} gh api --token ${REDACTED} https://${REDACTED}@github.com/x?access_token=${REDACTED}&page=2`,
    );
    assert.notInclude(shown, token);
    assert.strictEqual(redactCommandText("pnpm --filter web test"), "pnpm --filter web test");
  });

  it("hides a double-quoted value with escaped quotes inside it whole", () => {
    const shown = redactCommandText(
      String.raw`GITHUB_TOKEN="a \"secret\" b" gh --password "x \"y\" z" pr list`,
    );
    assert.strictEqual(shown, `GITHUB_TOKEN=${REDACTED} gh --password ${REDACTED} pr list`);
    assert.notInclude(shown, "secret");
    assert.deepStrictEqual(redactArgv(["bash", "-c", String.raw`API_KEY="p \"q\" r" pnpm test`]), [
      "bash",
      "-c",
      `API_KEY=${REDACTED} pnpm test`,
    ]);
  });

  it("hides the argument after a camelCase secret flag", () => {
    assert.deepStrictEqual(
      redactArgv([
        "tool",
        "--accessToken",
        "a1",
        "--dbPassword",
        "p2",
        "--apiKey",
        "k3",
        "--clientSecret",
        "s4",
        "--maxTokens",
        "100",
      ]),
      [
        "tool",
        "--accessToken",
        REDACTED,
        "--dbPassword",
        REDACTED,
        "--apiKey",
        REDACTED,
        "--clientSecret",
        REDACTED,
        "--maxTokens",
        "100",
      ],
    );
    assert.strictEqual(
      redactCommandText("deploy --accessToken a1 --region eu"),
      `deploy --accessToken ${REDACTED} --region eu`,
    );
  });

  it("hides the value of a secret-looking header or JSON field", () => {
    assert.deepStrictEqual(
      redactArgv([
        "curl",
        "-H",
        "X-Api-Key: plain value",
        "--header=X-Auth-Token: plain",
        "-H",
        "Private-Token:plain",
        "-H",
        "Authorization: Basic cGxhaW4=",
        "-H",
        "Accept: text/html",
        "-d",
        '{"accessToken":"plain","page":2,"password" : "a \\"b\\" c","name":"x"}',
      ]),
      [
        "curl",
        "-H",
        `X-Api-Key: ${REDACTED}`,
        `--header=X-Auth-Token: ${REDACTED}`,
        "-H",
        `Private-Token:${REDACTED}`,
        "-H",
        `Authorization: Basic ${REDACTED}`,
        "-H",
        "Accept: text/html",
        "-d",
        `{"accessToken":${REDACTED},"page":2,"password" : ${REDACTED},"name":"x"}`,
      ],
    );
    assert.strictEqual(
      redactCommandText(`curl -H "X-Api-Key: plain" -H 'Accept: text/html' https://x.dev/a`),
      `curl -H "X-Api-Key: ${REDACTED}" -H 'Accept: text/html' https://x.dev/a`,
    );
    // A path with a line number, a script name and a test title are not headers.
    for (const plain of ["src/auth.test.ts:12", "test:auth", "https://x.dev/token/a"])
      assert.deepStrictEqual(redactArgv(["vitest", plain]), ["vitest", plain]);
  });

  it("hides the argument after a flag with the secret word in the middle", () => {
    assert.deepStrictEqual(
      redactArgv(["tool", "--token-value", "plain", "--api-key-id=plain", "--max-tokens", "9"]),
      ["tool", "--token-value", REDACTED, `--api-key-id=${REDACTED}`, "--max-tokens", "9"],
    );
  });

  it("hides an unquoted shell value up to its real end", () => {
    const shown = (script: string) => redactArgv(["bash", "-c", script])[2];
    assert.strictEqual(shown("TOKEN=$(echo plain tail) pnpm test"), `TOKEN=${REDACTED} pnpm test`);
    assert.strictEqual(shown(String.raw`TOKEN=ab\ tail pnpm test`), `TOKEN=${REDACTED} pnpm test`);
    assert.strictEqual(shown(`TOKEN=ab"cd tail" pnpm test`), `TOKEN=${REDACTED} pnpm test`);
  });

  // Forms a review found still readable after the first version of these rules.
  it.each([
    [["curl", "--header=Private-Token:plain"], `--header=Private-Token:${REDACTED}`],
    [["curl", "-HX-Api-Key:plain"], `-HX-Api-Key:${REDACTED}`],
    [["curl", "-HX-Api-Key: plain value"], `-HX-Api-Key: ${REDACTED}`],
    [["-H", 'X-Api-Key: "plain" and a"b'], `X-Api-Key: ${REDACTED}`],
    [["-d", '{"tokens":["plain","two"],"page":2}'], `{"tokens":${REDACTED},"page":2}`],
    [
      ["-c", 'curl -H "Private-Token:plain" https://x.dev'],
      `curl -H "Private-Token:${REDACTED}" https://x.dev`,
    ],
    [
      ["-c", 'curl -H "X-Api-Key: plain" -H "Accept: text/html" x'],
      `curl -H "X-Api-Key: ${REDACTED}" -H "Accept: text/html" x`,
    ],
    [["-c", "tool --token $(echo plain (a) b) pnpm"], `tool --token ${REDACTED} pnpm`],
    [["-c", String.raw`tool --token ab\ plain pnpm`], `tool --token ${REDACTED} pnpm`],
    [["-c", 'tool --token ab"cd plain" pnpm'], `tool --token ${REDACTED} pnpm`],
    [["-c", "TOKEN=$(echo $(echo plain) tail) pnpm"], `TOKEN=${REDACTED} pnpm`],
    [["-c", "TOKEN=`echo plain tail` pnpm"], `TOKEN=${REDACTED} pnpm`],
    [["-c", String.raw`bash -c "TOKEN=\"plain tail\" pnpm"`], `bash -c "TOKEN=${REDACTED} pnpm"`],
    [
      ["-c", String.raw`curl -d "{\"password\":\"a\\b plain\"}" x`],
      String.raw`curl -d "{\"password\":` + `${REDACTED}}" x`,
    ],
    // A quoted part that ends with a secret, and another one after it.
    [
      ["-c", 'curl -d "id=1&client_secret=plain" -H "Authorization: Basic plain" https://x.dev'],
      `curl -d "id=1&client_secret=${REDACTED}" -H "Authorization: Basic ${REDACTED}" https://x.dev`,
    ],
    [
      ["-c", 'curl -H "Cookie: token=plain" -H "X-Api-Key: plain"'],
      `curl -H "Cookie: ${REDACTED}" -H "X-Api-Key: ${REDACTED}"`,
    ],
    [
      ["-d", '{"url":"https://x.dev?token=plain", "password": "my plain", "ok": true}'],
      `{"url":"https://x.dev?token=${REDACTED}", "password": ${REDACTED}, "ok": true}`,
    ],
    [
      ["-c", `docker run -e "API_KEY=it's" -e 'TOKEN=plain' -e "OTHER=val" img`],
      `docker run -e "API_KEY=${REDACTED}" -e 'TOKEN=${REDACTED}' -e "OTHER=val" img`,
    ],
    [["-d", '{"tokens":["a]plain","b"],"page":2}'], `{"tokens":${REDACTED},"page":2}`],
    [["-d", '{"auth":{"k":"x}y","v":"plain"},"page":2}'], `{"auth":${REDACTED},"page":2}`],
    [["-c", "don't; TOKEN='my plain' pnpm"], `don't; TOKEN=${REDACTED} pnpm`],
    [["-c", 'TOKEN=$(echo "a) plain") pnpm'], `TOKEN=${REDACTED} pnpm`],
    // An empty value in quotes, and a secret in quotes after it.
    [
      ["-c", 'docker run -e "API_KEY=" --token "my plain" img'],
      `docker run -e "API_KEY=${REDACTED} img`,
    ],
    [["-c", 'docker run -e "API_KEY=" img'], 'docker run -e "API_KEY=" img'],
    [
      ["-c", 'curl -H "X-Api-Key: " --auth "Bearer plain" https://x.dev'],
      `curl -H "X-Api-Key: ${REDACTED} https://x.dev`,
    ],
    // A value glued on after the quote closes.
    [["-c", `sh -c 'TOKEN='"plain"' pnpm'`], `sh -c 'TOKEN=${REDACTED} pnpm'`],
    [["-c", `bash -c "TOKEN="'plain'" pnpm"`], `bash -c "TOKEN=${REDACTED} pnpm"`],
    [["-c", `sh -c 'TOKEN=':plain' pnpm'`], `sh -c 'TOKEN=${REDACTED} pnpm'`],
    [["-c", `docker run -e 'API_KEY='"plain" img`], `docker run -e 'API_KEY=${REDACTED}`],
    [["-c", `docker run -e 'API_KEY=a'"b plain" img`], `docker run -e 'API_KEY=${REDACTED} img`],
    [
      ["-c", `sh -c 'curl -H "Authorization: Bearer '"plain"'" x'`],
      `sh -c 'curl -H "Authorization: Bearer ${REDACTED}`,
    ],
    [["-c", `curl -H "X-Api-Key: ${REDACTED}' plain" x`], `curl -H "X-Api-Key: ${REDACTED}" x`],
    [
      ["-c", `docker run -e "API_KEY=${REDACTED}' plain" x`],
      `docker run -e "API_KEY=${REDACTED}" x`,
    ],
    [
      ["-c", `sh -c 'curl --header='\\''Cookie: a=plain'\\'' x'`],
      `sh -c 'curl --header='\\''Cookie: ${REDACTED}'\\'' x'`,
    ],
    [
      ["-c", `sh -c 'curl -H'\\''Cookie: a=plain'\\'' x'`],
      `sh -c 'curl -H'\\''Cookie: ${REDACTED}'\\'' x'`,
    ],
    [["-c", String.raw`tool -u "1000:1000\plain" x`], `tool -u "1000:${REDACTED}" x`],
    [["-c", `tool -u "1000:1000'plain" x`], `tool -u "1000:${REDACTED}" x`],
    [["-c", `tool -u "o'brien:plain" x`], `tool -u "o'brien:${REDACTED}" x`],
    [["-c", 'tool "--user=My Team:plain" x'], `tool "--user=My Team:${REDACTED}" x`],
    [
      ["-c", `rock 'n roll; TOKEN='my plain' --token "my plain" pnpm`],
      `rock 'n roll; TOKEN=${REDACTED} --token ${REDACTED} pnpm`,
    ],
    // Quotes inside quotes.
    [
      ["-c", String.raw`bash -c "TOKEN=$(echo \"a) plain\") pnpm test"`],
      `bash -c "TOKEN=${REDACTED} pnpm test"`,
    ],
    [
      ["-c", `curl -d '{"url":"https://x.dev?token=plain", "args":"--api-key plain", "a":1}'`],
      `curl -d '{"url":"https://x.dev?token=${REDACTED}", "args":"--api-key ${REDACTED}", "a":1}'`,
    ],
    // A value that starts with a hyphen, or stands on the next line.
    [["tool", "--token", "-s3plain"], REDACTED],
    [["tool", "--password", "--aB3plain"], REDACTED],
    [["tool", "--password", "-my plain"], REDACTED],
    [["tool", "--token", "-p"], REDACTED],
    [["tool", "--token", "--plain=x"], REDACTED],
    [["-c", "tool --token --plain run"], `tool --token ${REDACTED} run`],
    [
      ["-c", "tool --password -p --token --api-key plain"],
      `tool --password ${REDACTED} --token ${REDACTED} ${REDACTED}`,
    ],
    [["tool", "--token", "--password", "plain"], REDACTED],
    [["-c", "tool --token && pnpm test"], "tool --token && pnpm test"],
    [["-c", "tool --token -s3plain run"], `tool --token ${REDACTED} run`],
    [["-c", "tool --password '-my plain' run"], `tool --password ${REDACTED} run`],
    [["-c", "tool --token \\\n  plain run"], `tool --token \\\n  ${REDACTED} run`],
    // A quoted `NAME=value` with a space in it; a script keeps its command.
    [["-c", 'docker run -e "API_KEY=my plain" img'], `docker run -e "API_KEY=${REDACTED}" img`],
    [["-c", "env 'TOKEN=my plain' pnpm"], `env 'TOKEN=${REDACTED}' pnpm`],
    [["-c", 'bash -lc "TOKEN=plain pnpm test"'], `bash -lc "TOKEN=${REDACTED} pnpm test"`],
    // An odd apostrophe earlier does not show a later value.
    [
      ["-c", `sh -c 'echo "a'\\''b"; PASSWORD=":plain" pnpm'`],
      `sh -c 'echo "a'\\''b"; PASSWORD=${REDACTED} pnpm'`,
    ],
    [["-c", `rock 'n roll; TOKEN='"plain"' pnpm`], `rock 'n roll; TOKEN=${REDACTED} pnpm`],
    [
      ["-c", `# users' list\nPASSWORD="abc'plain" pnpm`],
      `# users' list\nPASSWORD=${REDACTED} pnpm`,
    ],
    [["-c", `# users' list\nPASSWORD=abc'plain pnpm`], `# users' list\nPASSWORD=${REDACTED} pnpm`],
    [
      ["-c", `echo $'it\\'s' && TOKEN="abc'plain" pnpm`],
      `echo $'it\\'s' && TOKEN=${REDACTED} pnpm`,
    ],
    [
      ["-c", "echo rock 'n roll; curl -H 'Authorization: Bearer plain' x"],
      `echo rock 'n roll; curl -H 'Authorization: Bearer ${REDACTED}' x`,
    ],
    // More than one `$(...)` in quotes, and one in a header.
    [["-c", 'TOKEN="$(echo a) $(echo "my plain")" pnpm'], `TOKEN=${REDACTED} pnpm`],
    [["-c", 'curl -H "Cookie: a=$(echo "my plain")" x'], `curl -H "Cookie: ${REDACTED}" x`],
    [["-c", 'curl -H "X-Api-Key:$(echo "my plain")" x'], `curl -H "X-Api-Key:${REDACTED}" x`],
    // The password of `-u name:password`.
    [["tool", "-u", "me:my plain"], `me:${REDACTED}`],
    [["-c", 'tool -u "me:my plain" x'], `tool -u "me:${REDACTED}" x`],
    [["-c", "tool --user=me:plain x"], `tool --user=me:${REDACTED} x`],
    [["tool", "-u", "me:123456"], `me:${REDACTED}`],
    [["tool", "-u", ":123456"], `:${REDACTED}`],
    [["tool", "--user=me:my plain;plain"], `--user=me:${REDACTED}`],
    [["tool", "-ume:my plain"], `-ume:${REDACTED}`],
    [["-c", 'tool "--user=me:my plain" x'], `tool "--user=me:${REDACTED}" x`],
    [["-c", "tool -u me:/plain x"], `tool -u me:${REDACTED} x`],
    [["-c", 'tool -u "me: plain" x'], `tool -u "me:${REDACTED}" x`],
    [["-c", 'tool -u \\\n  "me:plain" x'], `tool -u \\\n  "me:${REDACTED}" x`],
    [["-c", 'curl -H \\\n  "Cookie: a=plain" x'], `curl -H \\\n  "Cookie: ${REDACTED}" x`],
    // A space inside one argument belongs to the value.
    [["docker", "--env=API_KEY=my plain"], `--env=API_KEY=${REDACTED}`],
    [["-c", 'docker run "--env=API_KEY=my plain" x'], `docker run "--env=API_KEY=${REDACTED}" x`],
    [["-c", 'curl "--header=X-Api-Key: my plain" x'], `curl "--header=X-Api-Key: ${REDACTED}" x`],
    [["-d", "a=1&token=my plain&b=2"], `a=1&token=${REDACTED}&b=2`],
    [["-c", 'curl -d "a=1&token=my plain&b=2" x'], `curl -d "a=1&token=${REDACTED}&b=2" x`],
    [["tool", "--password", "-p my plain"], REDACTED],
    [["-c", `tool --token -"plain" run`], `tool --token ${REDACTED} run`],
    [["tool", "-u", "me:\nplain"], `me:${REDACTED}`],
    [["tool", "-u", "My Team:plain"], `My Team:${REDACTED}`],
    [["-c", 'tool -u "1000:1000 plain" x'], `tool -u "1000:${REDACTED}" x`],
    [
      ["-c", String.raw`tool -u 'TEAM\me:plain' x`],
      String.raw`tool -u 'TEAM\me:` + `${REDACTED}' x`,
    ],
    [["-c", 'tool -u "My Team:plain" x'], `tool -u "My Team:${REDACTED}" x`],
    // A quote that never closes, and a name far into its argument.
    [["-c", 'docker run -e "API_KEY=my plain'], `docker run -e "API_KEY=${REDACTED}`],
    [
      ["curl", `https://x.dev/${"a".repeat(300)}?token=my plain&b=2`],
      `https://x.dev/${"a".repeat(300)}?token=${REDACTED}&b=2`,
    ],
    // A script in quotes inside a script in quotes.
    [["-c", `sh -c 'TOKEN='\\''plain'\\'' pnpm'`], `sh -c 'TOKEN=${REDACTED} pnpm'`],
    [["-c", `sh -c 'TOKEN='"'"'my plain'"'"' pnpm'`], `sh -c 'TOKEN=${REDACTED} pnpm'`],
    [["-c", `sh -c 'TOKEN='\\''a"b plain'\\'' pnpm'`], `sh -c 'TOKEN=${REDACTED} pnpm'`],
    [
      ["-c", `sh -c 'tool -u '\\''me:my plain'\\'' x'`],
      `sh -c 'tool -u '\\''me:${REDACTED}'\\'' x'`,
    ],
    [
      ["-c", `bash -c $'docker run -e \\'API_KEY=my plain\\' img'`],
      `bash -c $'docker run -e \\'API_KEY=${REDACTED}\\' img'`,
    ],
    [
      ["-c", String.raw`bash -c "curl -H \"X-Api-Key: a\\\"b plain\" x"`],
      String.raw`bash -c "curl -H \"X-Api-Key: ` + `${REDACTED}\\" x"`,
    ],
    // Read back after an odd apostrophe.
    [["-c", "# users' list\ntool -u 'me:my plain' x"], `# users' list\ntool -u 'me:${REDACTED}' x`],
    // An earlier command's quote next to the name.
    [
      ["-c", `sh -c 'echo "a'\\''b";PASSWORD=":plain" pnpm'`],
      `sh -c 'echo "a'\\''b";PASSWORD=${REDACTED} pnpm'`,
    ],
    [["-c", `echo $'it\\'s'&&TOKEN=' plain' x`], `echo $'it\\'s'&&TOKEN=${REDACTED} x`],
    [["-c", `# users' list\na='b';TOKEN=':plain' x`], `# users' list\na='b';TOKEN=${REDACTED} x`],
    [
      ["-c", String.raw`bash -c "TOKEN=\"$(echo \"my plain\")\" pnpm"`],
      `bash -c "TOKEN=${REDACTED} pnpm"`,
    ],
    [["-c", 'echo "a";TOKEN=plain pnpm "b"'], `echo "a";TOKEN=${REDACTED} pnpm "b"`],
    [["-c", 'env "TOKEN=$(echo "my plain")" pnpm'], `env "TOKEN=${REDACTED}" pnpm`],
    [["-c", 'TOKEN="$(echo "my plain")" pnpm'], `TOKEN=${REDACTED} pnpm`],
    [["-c", 'curl -H "Cookie: sid=plain; b=plain" x'], `curl -H "Cookie: ${REDACTED}" x`],
    [["-H", "Cookie: sid=plain; b=plain"], `Cookie: ${REDACTED}`],
  ])("hides the whole value in %j", (argv, shown) => {
    assert.strictEqual(redactArgv(argv).at(-1), shown);
    // Read back from a file, it may hide more, never less.
    assert.notInclude(redactArgv(redactArgv(argv)).join(" "), "plain");
  });

  it("leaves ordinary commands and labels readable", () => {
    for (const argv of [
      ["tool", "--no-auth-check", "pnpm", "test"],
      ["tool", "--skip-auth-tests", "pnpm"],
      ["tool", "--authProvider", "github"],
      ["docker", "run", "-u", "1000:1000", "img"],
      ["git", "push", "-u", "origin", "HEAD:main"],
      ["vitest", "run", "-t", "auth: rejects expired"],
      ["--label", "author: Anton"],
      ["--label", "keyboard: tests"],
    ])
      assert.deepStrictEqual(redactArgv(argv), argv);
    for (const plain of [
      "docker run -u 1000:1000 img && git push -u origin HEAD:main",
      "vitest -u src/a.test.ts:12",
      "git push -u https://x.dev/a main",
      `docker run -u "1000:1000" img`,
    ])
      assert.strictEqual(redactCommandText(plain), plain);
    assert.strictEqual(
      redactCommandText("curl -H Authorization: Bearer plain https://x.dev && pnpm test"),
      `curl -H Authorization: Bearer ${REDACTED} https://x.dev && pnpm test`,
    );
  });

  it("reads hostile input in linear time", () => {
    for (const text of [
      `--${"token-".repeat(20_000)}!`,
      "a=$( ".repeat(20_000),
      "token=$( ".repeat(20_000),
      'token=a" '.repeat(20_000),
      '"token":"'.repeat(20_000),
      '-H "token: '.repeat(20_000),
      `"${"TOKEN=a ".repeat(20_000)}"`,
      `don't ${"TOKEN=a ".repeat(20_000)}`,
      '"TOKEN=$(" '.repeat(20_000),
      '"TOKEN=a '.repeat(20_000),
      String.raw`\\"X-Api-Key: `.repeat(20_000),
      `${'TOKEN="$(a" '.repeat(8_000)}${")".repeat(8_000)}${"x".repeat(80_000)}`,
      '-u "a:b '.repeat(20_000),
      `--token ${"\\\n".repeat(50_000)}`,
      `--token --${"a-".repeat(50_000)}`,
      'TOKEN="$(" '.repeat(20_000),
      `TOKEN="$(echo ${'" "'.repeat(50_000)})"`,
      "TOKEN=".repeat(20_000),
      `-u ${"/".repeat(50_000)}x`,
      `"${"?token=x".repeat(20_000)}"`,
      `TOKEN='\\''a `.repeat(20_000),
      `-u "${"a ".repeat(50_000)}`,
      String.raw`X-Api-Key: \\\\\\\"`.repeat(20_000),
      String.raw`TOKEN=\"a `.repeat(20_000),
      "a".repeat(200_000),
    ]) {
      const began = performance.now();
      redactCommandText(text);
      // oxlint-disable-next-line studio/no-wall-clock-in-tests -- 1 s budget for each input; linear reading takes under 0.1 s, quadratic over 5 s.
      assert.isBelow(performance.now() - began, 1_000, text.slice(0, 40));
    }
  });
});
