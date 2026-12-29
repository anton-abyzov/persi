#!/bin/bash
# Check a staged App Store version and, only when every check passes, submit it to App Review.
# The version is staged first with `asc release stage` (see docs/app-store.md > Release).
#
# usage: Tools/submit.sh <version> <buildId> [--dry-run]
#   buildId is the App Store Connect build id that `make testflight` prints.
#   --dry-run runs every check, on a live version too, and never submits.
# Needs ASC_LAUNCH_VERIFIED="<iPhone or iPad, OS version, time>" from a real launch of this build.
# Output goes to build/submit/<version>, receipt.json included. It holds no contact details
# and no demo credentials. Exit 0 when every check passed, 1 when any failed, 2 on wrong usage.
set -euo pipefail

usage() { echo "usage: Tools/submit.sh <version> <buildId> [--dry-run]" >&2; exit 2; }

[ $# -ge 2 ] && [ $# -le 3 ] || usage
V=$1
BUILD_ID=$2
DRY=0
case "${3:-}" in
  "") ;;
  --dry-run) DRY=1 ;;
  *) usage ;;
esac
# Both end up in paths and commands.
[[ "$V" =~ ^[0-9]+(\.[0-9]+){1,2}$ ]] || { echo "Not a version: $V" >&2; usage; }
[[ "$BUILD_ID" =~ ^[A-Za-z0-9][A-Za-z0-9-]*$ ]] || { echo "Not a build id: $BUILD_ID" >&2; usage; }
APP_ID=6824245458

cd "$(dirname "$0")/.."
IOS=$PWD
ROOT=$(cd ../.. && pwd)
LINT=$ROOT/scripts/app-store-listing.mjs
OUT=$IOS/build/submit/$V
rm -rf "$OUT"; mkdir -p "$OUT"
RESULTS=$OUT/results.tsv
: > "$RESULTS"
FAILED=0

# One line per check: name, pass or fail, a short reason. Failures never stop the run.
pass() { printf '%s\tpass\t%s\n' "$1" "$2" >> "$RESULTS"; echo "ok    $1: $2"; }
fail() { printf '%s\tfail\t%s\n' "$1" "$2" >> "$RESULTS"; echo "FAIL  $1: $2"; FAILED=$((FAILED + 1)); }

receipt() {
  node -e '
    const [results, file, version, build, dryRun, submitted] = process.argv.slice(1);
    const fs = require("node:fs");
    const checks = fs.readFileSync(results, "utf8").trim().split("\n").filter(Boolean)
      .map((line) => { const [name, result, detail] = line.split("\t"); return { name, result, detail }; });
    fs.writeFileSync(file, JSON.stringify({ version, build, time: new Date().toISOString(), dryRun: dryRun === "1", submitted: submitted === "1", checks }, null, 2) + "\n");
  ' "$RESULTS" "$OUT/receipt.json" "$V" "$BUILD_ID" "$DRY" "$1"
}

# 1. The version, and whether it can still be edited and submitted.
VERSION_LINE=$(asc versions list --app "$APP_ID" --platform IOS --version "$V" --output json | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const hit = (JSON.parse(s).data ?? []).find((v) => v.attributes?.versionString === process.argv[1]);
    if (hit) console.log(hit.id, hit.attributes.appVersionState ?? hit.attributes.appStoreState ?? "UNKNOWN");
  })' "$V")
if [ -z "$VERSION_LINE" ]; then
  echo "App Store Connect has no iOS version $V. Stage it first (docs/app-store.md > Release)." >&2; exit 1
fi
VERSION_ID=${VERSION_LINE%% *}
STATE=${VERSION_LINE#* }
if [ "$STATE" = PREPARE_FOR_SUBMISSION ]; then
  pass "version state" "$STATE"
elif [ "$DRY" = 1 ]; then
  fail "version state" "$STATE, not PREPARE_FOR_SUBMISSION (dry run goes on)"
else
  echo "Version $V is $STATE, not PREPARE_FOR_SUBMISSION. Nothing was submitted." >&2; exit 1
fi

# 2. What is staged. The review detail holds the contact and the demo password, so it is
# never written to disk or printed: only the notes and three yes-or-no answers leave the pipe.
# A parse error would quote the response, so the scripts that read it print a fixed text instead.
META=$OUT/metadata
NOTES=$OUT/notes.txt
if asc metadata pull --app "$APP_ID" --version "$V" --platform IOS --dir "$META" --output json > "$OUT/pull.json"; then
  HAVE_META=1
else
  HAVE_META=0; fail "staged listing" "asc metadata pull failed"
fi
if REVIEW=$(asc review details-for-version --version-id "$VERSION_ID" --output json | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    try {
      const { id, attributes: a = {} } = JSON.parse(s).data;
      const has = (value) => (typeof value === "string" && value.trim() ? "set" : "not-set");
      require("node:fs").writeFileSync(process.argv[1], (a.notes ?? "") + "\n");
      console.log(id, has(a.demoAccountName), has(a.demoAccountPassword), a.demoAccountRequired === true ? "yes" : "no");
    } catch { console.error("The review details could not be read."); process.exitCode = 1; }
  })' "$NOTES"); then
  read -r REVIEW_ID DEMO_NAME DEMO_PASSWORD DEMO_REQUIRED <<< "$REVIEW"
else
  REVIEW_ID=""; fail "review details" "asc review details-for-version failed, or its answer was not readable"
fi

# 3. No third-party names: the staged text, then the document and the sample data.
if [ ! -f "$LINT" ]; then
  fail "listing lint" "could not run: scripts/app-store-listing.mjs is missing"
else
  if [ "$HAVE_META" = 1 ] && [ -n "$REVIEW_ID" ]; then
    if (cd "$ROOT" && node "$LINT" --no-doc --no-fixture --metadata "$META" --notes "$NOTES" --strict) > "$OUT/lint-staged.log" 2>&1; then
      pass "listing lint, staged text" "clean"
    else
      fail "listing lint, staged text" "see lint-staged.log"; sed 's/^/        /' "$OUT/lint-staged.log"
    fi
  else
    fail "listing lint, staged text" "could not run: the staged text was not read"
  fi
  if (cd "$ROOT" && node "$LINT" --strict) > "$OUT/lint-source.log" 2>&1; then
    pass "listing lint, document and sample data" "clean"
  else
    fail "listing lint, document and sample data" "see lint-source.log"; sed 's/^/        /' "$OUT/lint-source.log"
  fi
fi

# 4. What's New was written for this version, not left at the template.
if [ "$HAVE_META" = 1 ] && (cd "$ROOT" && node "$LINT" --print-fence "What's New") > "$OUT/whats-new-template.txt" 2>/dev/null; then
  if node -e '
    const fs = require("node:fs"), path = require("node:path");
    const [dir, template] = process.argv.slice(1);
    const placeholder = fs.readFileSync(template, "utf8").trim();
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("."));
    const texts = files.map((f) => (JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).whatsNew ?? "").trim());
    process.exit(texts.length > 0 && texts.every((t) => t !== "" && t !== placeholder) ? 0 : 1);
  ' "$META/version/$V" "$OUT/whats-new-template.txt"; then
    pass "What's New" "written"
  else
    fail "What's New" "empty, or still the template line"
  fi
else
  fail "What's New" "could not run: the staged text or the document was not read"
fi

# 5. The staged notes are the ones in docs/app-store.md.
FENCE=$OUT/notes-expected.txt
if [ -n "$REVIEW_ID" ] && (cd "$ROOT" && node "$LINT" --print-fence "App Review notes") > "$FENCE" 2> "$OUT/fence.log"; then
  # Trailing spaces and blank lines at the end do not count.
  tidy() { node -e 'const fs = require("node:fs"); const f = process.argv[1]; fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/[ \t\r]+$/gm, "").trimEnd() + "\n")' "$1"; }
  tidy "$NOTES"; tidy "$FENCE"
  if diff -u -L document -L staged "$FENCE" "$NOTES" > "$OUT/notes.diff"; then
    pass "review notes" "equal to docs/app-store.md"
  else
    fail "review notes" "differ from docs/app-store.md (- document, + staged)"; sed 's/^/        /' "$OUT/notes.diff"
  fi
else
  fail "review notes" "could not run: the staged notes or the document was not read"
fi

# 6. Sign-in for App Review, and the demo video.
if [ -n "$REVIEW_ID" ]; then
  if [ "$DEMO_NAME" = set ]; then pass "demo account name" "set"; else fail "demo account name" "not set"; fi
  if [ "$DEMO_PASSWORD" = set ]; then pass "demo account password" "set"; else fail "demo account password" "not set"; fi
  if [ "$DEMO_REQUIRED" = yes ]; then pass "demo account required" "set"; else fail "demo account required" "not set"; fi
  # Only COMPLETE reaches App Review: an upload can be created and never finish, or fail later.
  if ATTACHED=$(asc review attachments-list --review-detail "$REVIEW_ID" --fields fileName,assetDeliveryState --limit 200 --output json | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const states = (JSON.parse(s).data ?? []).map((item) => item.attributes?.assetDeliveryState?.state)
          .map((state) => (/^[A-Z_]+$/.test(state ?? "") ? state : "UNKNOWN"));
        const open = states.filter((state) => state !== "COMPLETE");
        if (states.length === 0) console.log("fail none: attach the screen recording");
        else if (open.length > 0) console.log(`fail ${open.length} of ${states.length} not COMPLETE: ${[...new Set(open)].join(", ")}`);
        else console.log(`pass ${states.length} COMPLETE`);
      } catch { console.error("The review attachments could not be read."); process.exitCode = 1; }
    })'); then
    if [ "${ATTACHED%% *}" = pass ]; then pass "review attachment" "${ATTACHED#* }"; else fail "review attachment" "${ATTACHED#* }"; fi
  else
    fail "review attachment" "asc review attachments-list failed, or its answer was not readable"
  fi
else
  fail "demo account and attachment" "could not run: the review details were not read"
fi

# 7. Every address of the listing opens.
if [ "$HAVE_META" = 1 ] && node -e '
  const fs = require("node:fs"), path = require("node:path");
  const [dir, version] = process.argv.slice(1);
  const read = (folder, fields) => {
    for (const f of fs.readdirSync(folder).filter((f) => f.endsWith(".json") && !f.startsWith("."))) {
      const values = JSON.parse(fs.readFileSync(path.join(folder, f), "utf8"));
      for (const field of fields) console.log([field, f.replace(".json", ""), values[field] || "-"].join("\t"));
    }
  };
  read(path.join(dir, "app-info"), ["privacyPolicyUrl"]);
  read(path.join(dir, "version", version), ["supportUrl", "marketingUrl"]);
' "$META" "$V" > "$OUT/urls.tsv"; then
  while IFS=$'\t' read -r FIELD LOCALE URL; do
    if [ "$URL" = - ]; then fail "$FIELD ($LOCALE)" "empty"; continue; fi
    CODE=$(curl -sL --proto '=http,https' --proto-redir '=http,https' --max-time 30 -o /dev/null -w '%{http_code}' -- "$URL" < /dev/null) || CODE="no answer"
    if [ "$CODE" = 200 ]; then pass "$FIELD ($LOCALE)" "$URL HTTP 200"; else fail "$FIELD ($LOCALE)" "$URL HTTP $CODE"; fi
  done < "$OUT/urls.tsv"
else
  fail "listing URLs" "could not run: the staged text was not read"
fi

# 8. Someone launched this build on a real device: a device and a time of day.
if [[ "${ASC_LAUNCH_VERIFIED:-}" =~ (iPhone|iPad) ]] && [[ "$ASC_LAUNCH_VERIFIED" =~ [0-9]{1,2}:[0-9]{2} ]]; then
  pass "launch on a device" "ASC_LAUNCH_VERIFIED names a device and a time"
else
  fail "launch on a device" 'set ASC_LAUNCH_VERIFIED="<iPhone or iPad, OS version, time as HH:MM>"'
fi

receipt 0
echo
if [ "$FAILED" -gt 0 ]; then
  echo "$FAILED check(s) failed for $V. Nothing was submitted:" >&2
  awk -F '\t' '$2 == "fail" { print "  - " $1 ": " $3 }' "$RESULTS" >&2
  echo "Receipt: $OUT/receipt.json" >&2
  exit 1
fi
if [ "$DRY" = 1 ]; then
  echo "Every check passed. Dry run, nothing was submitted. A real run ends with:"
  echo "  asc review submit --app $APP_ID --version $V --build $BUILD_ID --confirm"
  exit 0
fi
asc review submit --app "$APP_ID" --version "$V" --build "$BUILD_ID" --confirm | tee "$OUT/submit.log"
receipt 1
echo "Submitted $V ($BUILD_ID) to App Review. Receipt: $OUT/receipt.json"
