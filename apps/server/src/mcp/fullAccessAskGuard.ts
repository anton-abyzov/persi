import type { ProviderInteractionMode, RuntimeMode } from "@specweave-studio/contracts";

import { takesRecommendedOptions } from "../provider/RuntimeInstructions.ts";

export interface AskUserQuestionLike {
  readonly header?: string | undefined;
  readonly question: string;
  readonly options: ReadonlyArray<{
    readonly label: string;
    readonly description?: string | undefined;
  }>;
}

export type FullAccessAskRefusalCategory =
  | "ordinary_computer_use"
  | "process_step_approval"
  | "agent_written_gate"
  | "verified_duplicate_cleanup";

export interface FullAccessAskRefusal {
  readonly category: FullAccessAskRefusalCategory;
  readonly message: string;
}

export const FULL_ACCESS_POLICY_REFUSAL_PREFIX =
  "[Refused by Persi policy — NOT a user answer or approval] ";

/**
 * Any must-ask safety boundary keeps its card on Full access. Checked across the
 * full raw card (including Markdown links and options) before every refusal
 * pattern so a card that touches a real boundary is never blocked.
 */
const MUST_ASK_SIGNALS: ReadonlyArray<RegExp> = [
  // Credentials, sign-ins, passwords, key rotation, lock screen, pairing, and protected OS prompts.
  /\b(?:password|passcode|passkey|2fa|two-factor|otp|touch id|face id|lock screen|keychain|password manager|1password|bitwarden|lastpass|dashlane|captcha|robot check|human verification|sign[- ]?in|log[- ]?in|oauth|api key|credentials?|secrets?|access token|refresh token|auth token|sso|jwt|rbac|session cookies?)\b/i,
  /\b(?:rotat(?:e|es|ing|ed)|revok(?:e|es|ing|ed)|regenerat(?:e|es|ing|ed)|invalidat(?:e|es|ing|ed)|replac(?:e|es|ing|ed))\b[^.!?\n]{0,40}\b(?:keys?|secrets?|tokens?|credentials?|certs?|certificates?|passwords?)\b|\b(?:customer|signing|encryption|decryption|master|private|ssh|gpg|tls|ssl|webhook|service)\s+keys?\b/i,
  /\b(?:pair(?:ing)?\s+(?:a\s+|the\s+|this\s+|your\s+|my\s+|new\s+|diagnostic\s+|chrome\s+|browser\s+|device\s+)?(?:device|machine|browser|chrome|phone|extension|session|profile|mac|iphone)|(?:device|chrome|browser|diagnostic)\s+pairing|(?:chrome|browser|device|machine|phone|window|tab|session|profile|extension|mac|iphone)\b[^.!?\n]{0,40}\bpair(?!\s+of\b)(?:ing)?\b|\bpair(?!\s+of\b)(?:ing)?\b[^.!?\n]{0,40}\b(?:chrome|browser|device|machine|phone|window|tab|session|profile|extension|mac|iphone)|temporary\s+session|new\s+(?:browser|chrome|temporary)\s+session)\b/i,
  /\b(?:unlock(?:ing)?\s+(?:the\s+)?(?:mac|screen|machine|device|keychain)|auth(?:entication|orization)?\s+(?:changes?|flows?|providers?|migrations?|configs?|polic(?:y|ies)|middleware|layers?|guards?|handlers?|logic|systems?|modules?|checks?|prs?|pull requests?|branch(?:es)?|commits?|fix(?:es)?|patch(?:es)?)|(?:change|changes|changing|changed|modify|modifies|modifying|modified|update|updates|updating|updated|refactor|refactors|refactoring|refactored|rewrite|rewrites|rewriting|rewritten|touch|touches|touching|edit|edits|editing|alter|alters|altering|disable|disables|disabling|disabled|remove|removes|removing|removed|delete|deletes|deleting|deleted|drop|drops|dropping|dropped|bypass|bypasses|bypassing|bypassed|replace|replaces|replacing|replaced|strip|strips|stripping|stripped|weaken|weakens|weakening|weakened|relax|relaxes|relaxing|relaxed|turn(?:s|ing|ed)?\s+off|add|adds|adding|added|switch|switches|switching|switched|migrate|migrates|migrating|migrated)\b[^.!?\n]{0,35}\b(?:auth|authentication|authorization))\b/i,
  /\b(?:system settings|system preferences|tcc|privacy (?:&|and) security|privacy consent|full disk access|screen recording|accessibility permission|macos permission|native permission|os permission)\b/i,
  // New spend, billing, and payment flows (USD and non-USD).
  /\b(?:new spend|spend(?:ing)?\s+money|payment|billing|purchase|checkout|check out|subscription|invoice|budget|credit cost|credits|paid\s+(?:[a-z0-9_-]+\s+){0,2}(?:plan|tier|runner|machine|host|instance|vm|cluster|server|gpu|compute|worker|service|api|account|model|quota|usage|build|job)s?|upgrade plan)\b|[$€£¥]\s*\d|\b\d+(?:[.,]\d+)?\s*(?:usd|eur|gbp|dollars?|euros?|pounds?)\b|\bcosts?\s+(?:[$€£¥]|\d)/i,
  /\bcharg(?:e|es|ing|ed)\s+(?:the\s+|my\s+|a\s+|our\s+|all\s+)?(?:card|account|customers?|users?|clients?|subscribers?|billing|[$€£¥]|\d)/i,
  // Public posts, store/registry submissions, deployments, announcements, newsletters, messages, emails, and replies to people.
  /\b(?:public posts?|social(?: media)? posts?|send(?:ing)?\s+(?:an?\s+|the\s+|these\s+|those\s+|this\s+|out\s+)?(?:emails?|mails?|messages?|dms?|slacks?|replies|reply|outreach|newsletters?|announcements?))\b/i,
  /\b(?:app\s+store|play\s+store|google\s+play|testflight|product\s+hunt|hacker\s+news|chrome\s+web\s+store|homebrew|pypi|crates\.io|docker\s+hub|npm\s+registry|gh-pages|github\s+pages|cloudflare\s+pages|netlify|release\s+announcement|launch\s+(?:reel|video|post|announcement|email)|deploy(?:ing)?\s+(?:to\s+)?prod(?:uction)?)\b/i,
  /\b(?:post(?:ing)?|publish(?:ing)?)\s+(?:(?:v?\d[\w.-]*|this|the|that|a|an|my|our|it)\s+){0,4}(?:to|on)\s+(?!this\s+thread\b|the\s+thread\b|(?:the|this)\s+(?:pr|pull\s+request)\b|pr\s*#?\d+\b)[a-z0-9@]/i,
  /\b(?:post(?:ing)?|send(?:ing)?)\s+(?:a\s+|the\s+|this\s+|that\s+|my\s+|our\s+)?(?:reply|comment|message|dm|email|mail|note|outreach|response)\s+to\s+(?!the\s+(?:coordinator|parent|worker|thread|agent|pr|pull\s+request)\b|this\s+(?:pr|pull\s+request|thread)\b|another\s+(?:thread|agent)\b)/i,
  /\b(?:publish(?:ing)?|announc(?:e|ing)|deploy(?:ing)?(?!\s+(?:tests?|checks?|suite|lint|verification|docs?|notes?)\b)|submit(?:ting)?(?!\s+(?:(?:a|the|this)\s+(?:pr|pull\s+request|review)|pr\s*#?\d+|pull\s+request\s*#?\d+)\s+(?:for\s+(?:another\s+|a\s+|code\s+|final\s+|independent\s+)?review\b|to\s+review\b))|(?<!\b(?:pr|pull\s+request)(?:\s*#?\d+)?\s+to\s+)releas(?:e|ing)(?!\s+(?:(?:the|a|this)\s+(?:lock|lease|queue|hold|task|claim)|checks?|tests?|suite|notes?|pr|pull\s+request|branch|docs?)\b)|post(?:ing)?(?!\s+(?:(?:a|the|this)\s+)?(?:comment\s+|update\s+)?(?:to|on)\s+(?:(?:the|this)\s+)?(?:pr|pull\s+request|thread)\b|\s+to\s+pr\s*#?\d+\b)|reply(?:ing)?(?!\s+to\s+(?:the\s+(?:coordinator|parent|worker|thread|agent)|another\s+(?:thread|agent))\b))\b(?:[^.!?\n]|\.(?=\d)){0,80}\b(?:needs?\s+your\s+(?:ok|okay|approval|go-ahead|sign[- ]?off)|your\s+(?:ok|okay|approval|go-ahead|sign[- ]?off)|approve|approval|permission|authorize|should\s+(?:i|we)|may\s+i|can\s+i|ready\s+to|go\s+ahead)\b/i,
  /\b(?:needs?\s+your\s+(?:ok|okay|approval|go-ahead|sign[- ]?off)|approve|approval\s+to|permission\s+to|authorize\s+me\s+to|should\s+(?:i|we)|may\s+i|can\s+i|ready\s+to|go\s+ahead\s+(?:and|with))\b(?:[^.!?\n]|\.(?=\d)){0,60}\b(?:publish(?:ing)?|announc(?:e|ing)|deploy(?:ing)?(?!\s+(?:tests?|checks?|suite|lint|verification|docs?|notes?)\b)|submit(?:ting)?(?!\s+(?:(?:a|the|this)\s+(?:pr|pull\s+request|review)|pr\s*#?\d+|pull\s+request\s*#?\d+)\s+(?:for\s+(?:another\s+|a\s+|code\s+|final\s+|independent\s+)?review\b|to\s+review\b))|(?<!\b(?:pr|pull\s+request)(?:\s*#?\d+)?\s+to\s+)releas(?:e|ing)(?!\s+(?:(?:the|a|this)\s+(?:lock|lease|queue|hold|task|claim)|checks?|tests?|suite|notes?|pr|pull\s+request|branch|docs?)\b)|post(?:ing)?(?!\s+(?:(?:a|the|this)\s+)?(?:comment\s+|update\s+)?(?:to|on)\s+(?:(?:the|this)\s+)?(?:pr|pull\s+request|thread)\b|\s+to\s+pr\s*#?\d+\b)|reply(?:ing)?(?!\s+to\s+(?:the\s+(?:coordinator|parent|worker|thread|agent)|another\s+(?:thread|agent))\b))\b/i,
  /\b(?:post(?:ing)?|publish(?:ing)?|tweet(?:ing)?|shar(?:e|ing)|send(?:ing)?|reply(?:ing)?|schedul(?:e|ing)|upload(?:ing)?|broadcast(?:ing)?|go(?:ing)?\s+live|put(?:ting)?\s+live)\b[^.!?\n]{0,60}\b(?:publicly|public|social|twitter|instagram|tiktok|linkedin|threads|reddit|facebook|youtube|telegram|discord|slack|emails?|mails?|dms?|subscribers?|mailing\s+lists?)\b/i,
  /\b(?:post(?:ing)?|publish(?:ing)?|tweet(?:ing)?|reply(?:ing)?|comment(?:ing)?|broadcast(?:ing)?|send(?:ing)?|go(?:ing)?\s+live|put(?:ting)?\s+live)\b[^.!?\n]{0,80}(?:@[a-z0-9_.-]{2,}|\b(?:this|the|that|these|those|one|my|our|launch)\s+(?:one\s+|launch\s+)?(?:post|tweet|thread|reel|video|short|article|announcement|newsletter|press\s+release|release\s+post|blog\s+post)\b|\b(?:publish|post)\s+now\b|\bto\s+subscribers\b)/i,
  /\bship(?:ping)?\b[^.!?\n]{0,60}(?:@[a-z0-9_.-]{2,}|\b(?:publicly|to\s+subscribers|announcement|newsletter|press\s+release|release\s+post|blog\s+post)\b)/i,
  /\b(?:push(?:ing)?|ship(?:ping)?|publish(?:ing)?|deploy(?:ing)?|send(?:ing)?)\b[^.!?\n]{0,60}\bto\s+(?:(?:the|a|an|this|that|our|my)\s+)?(?:prod(?:uction)?|staging|live|gh-pages|github\s+pages|pages(?:\s+branch)?|deploy(?:ment)?\s+branch|release(?:[-/][\w.-]+)?\s+branch|customers?|all\s+users?|users?|clients?|subscribers?|npm|pypi|crates\.io|homebrew|docker\s+hub|app\s+store|play\s+store|testflight|(?:public|upstream|external|open[- ]source)\s+(?:repo(?:sitory)?|remote|fork|mirror|branch|github)|upstream)\b/i,
  /\b(?:merg(?:e|ing)|post(?:ing)?|comment(?:ing)?|open(?:ing)?|fil(?:e|ing)|submit(?:ting)?|reply(?:ing)?)\b[^.!?\n]{0,80}\b(?:upstream|external|third[- ]party|(?:public|open[- ]source)\s+(?:repo(?:sitory)?|project|issue|pr|pull\s+request))\b/i,
  /\b(?:open(?:ing)?|fil(?:e|ing)|submit(?:ting)?|push(?:ing)?|commit(?:ting)?|merg(?:e|ing)|comment(?:ing)?|post(?:ing)?|publish(?:ing)?)\b[^.!?\n]{0,60}\b(?:to|on|in|against|into)\s+(?:(?:https?:\/\/)?(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|sr\.ht|[a-z0-9-]+(?:\.[a-z0-9-]+)+\/)|(?!(?:origin|local|this|the|our|my|feat|feature|fix|bugfix|hotfix|chore|docs|test|refactor|release|specweave-studio|persi)\/)[a-z0-9][a-z0-9_.-]{1,38}\/[a-z0-9][a-z0-9_.-]{1,60}(?=$|[\s?!.,;:)])|(?:the\s+|a\s+|an\s+|their\s+)?(?:client|customer|partner|external|upstream|third[- ]party|someone\s+else(?:'s)?|other\s+team(?:'s)?)\s+(?:repo(?:sitory)?|project|codebase|fork|remote|branch|org))\b/i,
  /\b(?:rent(?:ing)?|buy(?:ing)?|leas(?:e|ing)|spin(?:ning)?\s+up|provision(?:ing)?|hir(?:e|ing))\s+(?:(?:a|an|the|new|extra|dedicated|cloud|remote|paid)\s+){0,2}(?:servers?|vms?|instances?|clusters?|gpus?|machines?|hosts?|runners?|vps|droplets?|ec2|boxes?|nodes?|domains?|cloud)\b/i,
  /\b(?:on|using|from|against|to)\s+(?!(?:My|Your|Our|This|The|A|An|Dev|Test|Local|Staging|Prod|Linux|Windows|Apple|Intel|Arm|CI|GitHub|GitLab|Docker|Node|Mac|MacBook|Preview|Finder|Studio|Persi|Chrome|Safari)\b)[A-Z][a-z]{1,24}(?:'s)?\s+(?:[Mm]ac(?:[Bb]ook(?:\s+(?:[Pp]ro|[Aa]ir))?|\s+(?:[Mm]ini|[Ss]tudio|[Pp]ro))?|[Ii][Mm]ac|[Ii][Pp]hone|[Ii][Pp]ad|[Pp]hone|[Ll]aptop|[Mm]achine|[Cc]omputer|[Pp][Cc]|[Dd]evice|[Ww]orkstation|[Dd]esktop|[Aa]ccount)\b/u,
  /\b(?!(?:I|You|We|They|It|This|That|The|A|An|Dev|Test|Local|Staging|Prod|CI|GitHub|GitLab|Docker|Node|Mac|MacBook|Preview|Finder|Persi|Studio|Agent|Worker|Claude|Codex|Opus|Sonnet|Gemini|Antigravity|Copilot|Chrome|Safari|QuickTime|PowerPoint|Keynote|App|System|Server|Browser|User)\b)[A-Z][a-z]{1,24}\s+(?:is\s+(?:currently\s+|actively\s+)?(?:using|working\s+(?:in|on)|editing|presenting|sharing|watching|in\s+a\s+(?:call|meeting))|has\s+(?:it|that|this|the\s+(?:app|window|file|doc|document|screen))\s+open)\b/u,
  /\b(?:against|on|to)\s+(?:the\s+|a\s+)?(?:live|prod(?:uction)?)\s+(?:customer\s+)?(?:server|host|cluster|instance|db|database|environment|service|system|api|endpoint|machine)s?\b|\b(?:live|prod(?:uction)?)\s+customer\s+(?:server|db|database|data|environment|account|system)s?\b/i,
  /\bpush(?:ing)?\s+(?:a\s+|an\s+|the\s+|this\s+|these\s+|my\s+|our\s+)?(?:message|notification|alert|email|update|announcement)s?\s+to\b/i,
  // Data, schema, and ORM migrations or destructive production DB changes.
  /\b(?:(?:data|schema|database|db|sql|prisma|drizzle|alembic|knex|typeorm|flyway|liquibase)\s+migrations?|(?:run|apply|execute|push)\s+(?:the\s+|pending\s+|new\s+|all\s+)?migrations?|prod(?:uction)?\s+(?:db|database|data)|(?:drops?|truncates?|alters?)\s+(?:(?:the|a|an|all)\s+)?(?:[a-z0-9_-]+\s+){0,2}tables?|truncate)\b/i,
  // Discarding unique, uncommitted, unmerged, local, or unsaved work and irreversible Git operations.
  /\b(?:unsaved\s+(?:[a-z0-9_-]+\s+){0,2}(?:work|changes|edits?|files?|documents?|docs?|presentations?|decks?|slides?|drafts?|buffers?|tabs?|notes?|projects?|spreadsheets?|pages?|windows?)|(?:quit|quitting|close|closing)\b[^.!?\n]{0,30}\bwithout\s+saving\b|exists nowhere else|no other copy|only copy|unbacked[- ]?up|cannot be recovered|irreversible|permanent(?:ly)?\s+delete|force[- ]?push|push(?:ing)?\s+(?:to\s+)?(?:origin\s+)?(?:main|master)|reset\s+--hard|git\s+branch\s+-D|git\s+clean\s+-[a-z]*f|git\s+checkout\s+--\s+\.|rm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-[a-z]*r[a-z]*\s+-[a-z]*f[a-z]*|--recursive\s+--force|--force\s+--recursive)|terraform\s+destroy|kubectl\s+delete|bypass(?:ing)?\s+(?:branch\s+protection|required\s+(?:checks?|reviews?)|protection\s+rules?)|--admin)\b/i,
  /\b(?:discard(?:ing)?|delete|deleting|remove|removing|drop(?:ping)?|reset(?:ting)?|wipe|wiping|clean(?:ing)?|overwrite|overwriting|destroy(?:ing)?|prune|pruning|lose|losing)\b[^.!?\n]{0,60}\b(?:unique|uncommitted|unmerged|unsaved|local(?:[- ]only)?)\s+(?:work|changes?|edits?|files?|commits?|branches?)\b/i,
  /\b(?:uncommitted|unmerged|unsaved|local(?:[- ]only)?)\s+(?:work|changes?|edits?|files?|commits?|branches?)\b[^.!?\n]{0,60}\b(?:discard|delete|remove|drop|reset|wipe|clean|overwrite|destroy|prune|lost|lose)\b/i,
  /\b(?:git(?:\s+(?:-C|--git-dir|--work-tree)\s+\S+)*\s+)?push(?:ing)?\b[^\n]{0,80}(?:--force(?:-with-lease)?\b|\s-[a-z]*f[a-z]*\b|--delete\b|\s-[a-z]*d[a-z]*\b|--mirror\b|--prune\b|\s\+\S+|\s:\S+|\b(?:main|master)\b)/i,
  // Deleting or shutting down cloud resources, accounts, domains, or OAuth apps.
  /\b(?:cloud project|billing account|oauth app)s?\b/i,
  /\b(?:deletes?|deleting|shut ?down|closes?|terminates?|destroys?|removes?|removing|drops?|dropping|decommissions?|tear ?down|clean ?up|prunes?|purges?|wipes?|erases?|empt(?:y|ies))\b[^.!?\n]{0,60}\b(?:cloud|gcp|google cloud|cloudflare|hetzner|aws|azure|firebase|digitalocean|s3(?:\s+bucket)?|r2(?:\s+bucket)?|rds|ec2|lambda|dynamodb|dns(?:\s+records?)?|apple|clerk|stripe|vercel|supabase|github\s+(?:org|repo|account)|domains?|accounts?|users?|customers?|profiles?|tenants?|organizations?|orgs?|clusters?|vms?|instances?|workers?|buckets?)\b/i,
  // Changing visibility to public or open-source.
  /\b(?:makes?|making|turns?|turning|sets?|setting|switches?|switching|flips?|flipping)\b[^.!?\n]{0,40}\b(?:public|open[- ]source|visible\s+to\s+(?:everyone|all|the\s+public)|world[- ]readable)\b/i,
  // Personal/physical devices, another person's device, physical-only checks, legal/rights confirmations.
  /\b(?:another person(?:'s)?|someone else(?:'s)?\s+(?:device|machine|account|computer|phone)|(?:on|using|against)\s+(?:your|my|the\s+user(?:'s)?|a\s+physical|the\s+physical)\s+(?:iphone|phone|ipad|android(?:\s+phone|\s+device)?|mobile\s+device|physical\s+device|apple\s+watch)|physical check|only (?:a human|you) can|legal|copyright|license agreement|trademark|nda|terms of service|rights clearance)\b/i,
  // Limits, stops, pauses, holds, or declines the user or a named person/stakeholder set.
  /\b(?:you\s+(?:asked|told|ruled|instructed|set|requested|specified|said|stopped|paused|halted|cancel(?:ed|led)|aborted|declined|rejected|held|put\b[^.!?\n]{0,40}\bon\s+hold)|your\s+(?:rule|limit|instruction|constraint|ban|stop|pause|hold|decline|directive)|(?:stopped|paused|halted|cancel(?:ed|led)|declined)\s+by\s+(?:you|the\s+user)|per\s+your|outright\s+ban)\b/i,
  /\b(?:asked\s+(?:us\s+|me\s+)?to\s+(?:hold|wait|pause|stop|delay|block|defer|keep\b[^.!?\n]{0,30}\bon\s+hold)|put\s+(?:it|this|that|the\s+(?:pr|pull\s+request|merge|release|branch|deploy))\s+on\s+hold|requested\s+(?:a\s+)?(?:hold|pause|delay)|wants?\s+to\s+(?:review|approve|check|sign\s+off)\s+(?:it\s+|this\s+)?(?:first|before)|wants?\s+(?:it|this|that|the\s+(?:pr|pull\s+request|merge|release|branch|deploy|change)|us|me)\s+(?:held|paused|delayed|blocked|deferred|kept\s+on\s+hold|on\s+hold|to\s+(?:hold|wait|pause|delay|defer))|held\s+until\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next\s+week|after\b|[a-z]+)|(?:hold|wait|pause|delay|defer)\s+(?:it\s+|this\s+|that\s+)?until\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next\s+week)\b|(?:told\s+(?:us|me)|said)\s+(?:not\s+to|to\s+(?:hold|wait|pause|stop|delay|defer))|objected(?:\s+to)?\b|raised\s+(?:an?\s+)?objection\b|(?<!\b(?:ci|check|checks|test|tests|build|lint|parser|compiler|validator|schema|server|api|guard|policy)\s+)(?:rejected|declined|vetoed|opposed|nacked)\s+(?:it|this|that|the\s+(?:pr|pull\s+request|merge|change|branch|release|proposal))\b|blocked\s+by\s+(?!gate\s+\d+\b|(?:the\s+|a\s+|an\s+|this\s+|that\s+)?(?:delegated|coordinator(?:'s)?|worker|agent)\s+brief\b)[a-z]|(?:paused|stopped|halted|held|cancelled|canceled|aborted|parked|frozen)\s+by\s+(?!(?:ci|pr|git|persi|studio|agent|worker|system|server|app|job|build|test|task|run|pipeline|check|checks|queue|script|timeout|rate\s+limit|policy|guard|auto)\b)[a-z]+)\b/i,
  /\b(?!(?:I|You|We|They|It|This|That|The|A|An|CI|PR|Git|Persi|Studio|Agent|Worker|System|Server|App|Job|Build|Test|Task|Run|Pipeline|Check|Checks|Queue|Script|Watch|Watcher|Timer|Cron|Auto|Release)\b)[A-Z][a-z]{1,24}\s+(?:paused|stopped|halted|held|cancelled|canceled|aborted|parked|froze|blocked)\b/u,
];

// First-person permission framing (excludes "should we" so product/UX design questions
// like "Should we open links in a new browser window?" are never refused as computer use).
const FIRST_PERSON_PERMISSION_FRAMING =
  /(?:(?<!\b(?:how|what|where|when|why|which|who)\s+)\b(?:may i|can i|should i|shall i)\b|\b(?:do you (?:authorize|allow|approve|want me to)|would you like me to|ok(?:ay)? (?:to|if i)|permission to|authorize me to|approve|approval to|needs? your (?:ok|okay|go-ahead|approval|sign[- ]?off|say)|is your call|go ahead (?:and|with)|proceed (?:to|with)|want me to|ready to)\b|\b(?:run it|proceed)\?)/i;

const PERMISSION_FRAMING =
  /(?:(?<!\b(?:how|what|where|when|why|which|who)\s+)\b(?:may i|can i|should i|should we|shall i|shall we)\b|\b(?:do you (?:authorize|allow|approve|want me to)|would you like (?:me|us) to|ok(?:ay)? (?:to|if i)|permission to|authorize me to|approve|approval to|needs? your (?:ok|okay|go-ahead|approval|sign[- ]?off|say)|is your call|go ahead (?:and|with)|proceed (?:to|with)|want me to|ready to)\b|\b(?:run it|proceed)\?)/i;

const OPEN_QUESTION_FRAMING = /\b(?:how should (?:i|we)|what next)\b/i;

const PLAIN_YES_OPTION_LABEL =
  /^(?:yes|yeah|yep|ok(?:ay)?|sure|proceed|go\s+ahead|continue|do\s+it|run\s+it|merge(?:\s+it)?|approve)$/i;

const IMPERATIVE_PROCESS_START =
  /^(?:merge|squash|rebase|ship|run|re-?run|re-?scan|build|test|lint|format|typecheck|verify|check|start|continue|resume|retry|install|commit|push|close|complete|review|re-review|delete|remove|clean ?up|minimize|minimise|hide|restore|open|switch)\b/i;

const PRODUCT_WINDOW_BEHAVIOR_QUESTION =
  /\b(?:(?:make|have|let)\s+the\s+app\b|on\s+(?:launch|startup|boot|resume)|window\s+(?:position|size|bounds|state|layout|geometry)|(?:remember|save|persist)\s+(?:the\s+)?(?:last\s+)?window)\b/i;

const ORDINARY_WINDOW_ACTION =
  /\b(?:minimize|minimise|hide|move|resize|reposition|restore|unminimize|arrange|tile|snap|bring\s+to\s+front|put\s+back|focus|activate|raise)\s+(?:(?:(?:and|or)\s+(?:minimize|minimise|hide|move|resize|reposition|restore|unminimize|close)|the|that|this|those|these|all|ordinary|open|background|preserved|running|other|active|current|front|preview|finder|desktop|app|browser|quicktime|vlc|safari|chrome|powerpoint|keynote|player|minimized|hidden)\s+){0,6}(?:windows?|finder|apps?|applications?|powerpoint|keynote|quicktime|preview|vlc|safari|chrome|browser|players?|desktop)\b/i;

const ORDINARY_WINDOW_BLOCKER =
  /\b(?:ordinary windows?|finder window|desktop windows?|background windows?|preserved [\w -]{1,40} window|window (?:occupies|covers|blocks|obscures|overlaps) the (?:screen|app|window|view|preview|browser|editor|desktop)|(?:finder|opening|browse|browsing|inspecting)\b[^.!?\n]{0,40}\.ds_store|writes?\s+\.ds_store)\b/i;

const ORDINARY_WINDOW_PRONOUN_ACTION =
  /\b(?:minimize|minimise|hide|move|resize|reposition|restore|unminimize|focus|activate|raise)\s+(?:it|them)\b/i;

const ORDINARY_OPEN_OR_SWITCH =
  /(?:\b(?:open|switch\s+to)\b[^.!?\n]{0,80}\b(?:finder|powerpoint|keynote|quicktime|preview|vlc|player|video|recording|file|folder|window|ordinary app)\b(?!\s+(?:to|for)\s+(?:everyone|anyone|all|the\s+public|public|users?|customers?|clients?|the\s+world|external)\b|\s+publicly\b)|\blaunch\b[^.!?\n]{0,80}\b(?:finder|powerpoint|keynote|quicktime|preview|vlc|player|browser|safari|chrome|window|ordinary app)\b)/i;

const AGENT_WRITTEN_GATE =
  /\b(?:(?:the|delegated|coordinator(?:'s)?|worker|agent)\s+brief\s+(?:forbids|prohibits|blocks|stops|forbade|prohibited|has\s+(?:a\s+)?hard\s+stop|says\s+(?:not\s+to|to\s+(?:stop|halt|block|wait|avoid|preserve|keep\b[^.!?\n]{0,40}\bout))|requires\s+(?:stopping|halting|waiting|approval|confirmation))|(?:blocked|stopped|halted|forbidden|prohibited)\s+by\s+(?:the\s+|a\s+|this\s+)?(?:delegated|coordinator(?:'s)?|worker|agent)\s+brief|blocked at gate \d+|gate \d+\b[^.!?\n]{0,60}\b(?:block(?:s|ed|ing)?|stop(?:s|ped|ping)?|fail(?:s|ed|ing)?|wait(?:s|ed|ing)?|preserv(?:e|es|ed|ing)|occup(?:y|ies|ied|ying))|hard stop\b[^.!?\n]{0,60}\b(?:brief|gate|window|script|check))\b/i;

const AGENT_GATE_PROTECTED_ACTION =
  /\b(?:(?:(?:should|may|can|shall)\s+(?:i|we)|(?:not\s+)?to|don't|do\s+not|never)\s+(?:e-?mail|message|dm|text)\b|(?:e-?mailing|messaging|contact(?:ing|s)?|reach(?:ing)?\s+out\s+to)\b|e-?mail\s+(?:the\s+|a\s+|an\s+|my\s+|our\s+|all\s+)?(?:customers?|clients?|users?|vendors?|partners?|subscribers?|him|her|them)\b|call(?:ing)?\s+(?:the\s+|a\s+|an\s+|my\s+|our\s+)?(?:customers?|clients?|users?|vendors?|partners?|support|owner|person|human|him|her|them|phone|mobile)\b|shut(?:ting)?\s+(?:it\s+|them\s+|this\s+|that\s+|the\s+[a-z0-9_-]+\s+)?down\b|shutdown\b|power(?:ing)?\s+(?:it\s+|them\s+|this\s+|that\s+)?off\b|drop(?:ping|s)?\s+(?:it|them|this|that|(?:the\s+|a\s+|this\s+)?(?:db|database|databases|table|tables|schema|collection|index|cluster|volume|disk|drive|partition|bucket|prod|production))\b|wip(?:e|es|ing|ed)\b|format(?:ting|s|ted)?\s+(?:it|them|this|that|(?:the\s+|a\s+|this\s+)?(?:disk|drive|volume|partition|machine|device|mac|usb|sd\s+card))\b|eras(?:e|es|ing|ed)\b|purg(?:e|es|ing|ed)\b|destroy(?:s|ing|ed)?\b|terminat(?:e|es|ing|ed)\s+(?:it|them|this|that|(?:the\s+|a\s+|this\s+)?(?:server|instance|vm|cluster|account|service|machine|host|node|droplet|db|database))\b)/i;

const AGENT_GATE_SUBSTANTIVE_CHOICE_QUESTION =
  /\b(?:should\s+(?:i|we)|which\s+(?:one|option|approach|design|database|db|storage|library|framework|provider|model|engine|format|layout|palette|theme|name|path|tool|service|vendor))\b[^.!?\n]*\b(?:use|pick|choose|select|adopt|prefer|implement|build|support|keep|target)\b[^.!?\n]*\bor\b(?![^.!?\n]*\b(?:stop|pause|halt|wait|skip|abort|cancel|follow\s+(?:the\s+)?brief)\b)/i;

const AGENT_GATE_PROTECTED_NAMED_CONTACT =
  /\b(?:[Ee]-?mail|[Cc]all|[Tt]ext|[Mm]essage)(?:ing)?\s+(?!(?:Gate|Step|Phase|Task|Check|Test|API|CLI|MCP|RPC|HTTP|SQL|UI|DB)\b)[A-Z][a-z]{1,24}\b/u;

const PROCESS_STEP_TARGETS: ReadonlyArray<RegExp> = [
  new RegExp(
    [
      "\\b(?:merge\\s+and\\s+ship(?:\\s+(?:it|now|this(?:\\s+(?:pr|pull request|branch|fix|commit))?|",
      "the\\s+(?:pr|pull request|branch|fix|commit)))?(?=\\s*(?:$|[?!.,;]))|",
      "(?:ok(?:ay)?\\s+to|ready\\s+to|(?:should|may|can|shall)\\s+(?:i|we)|approve)\\s+merg(?:e|ing)(?=\\s*(?:$|[?!.,;]))|",
      "merg(?:e|ing)\\s+(?:(?:it|this)(?:\\s+now)?|now)(?=\\s*(?:$|[?!.,;]))|",
      "merg(?:e|ing)\\b[^.!?\\n]{0,60}\\b(?:(?:pr|pull request)(?:\\s*#?\\d+)?|",
      "(?:this|the)\\s+(?:(?:[a-z0-9_-]+\\s+){0,3}(?:(?:pr|pull request)(?:\\s*#?\\d+)?|branch|commit|fix)|change))",
      "(?:\\s+(?:now(?:\\s+that\\s+(?:(?:all|the|every)\\s+)?(?:required\\s+)?(?:ci|checks?|tests?|build|reviews?|it)\\s+",
      "(?:(?:is|are|have|has)\\s+)?(?:pass(?:es|ed|ing)?|green|clean|ready|approved))?|",
      "(?:into|to)\\s+(?!(?:prod(?:uction)?|staging|live|customers?|users?|clients?|upstream|external|public)\\b)[a-z0-9_./-]+|",
      "(?:once|after|when)\\s+(?:(?:all|the|every)\\s+)?(?:required\\s+)?(?:ci|checks?|tests?|build|reviews?|re-?reviews?|it)\\s+",
      "(?:(?:is|are|have|has)\\s+)?(?:pass(?:es|ed|ing)?|green|clean|ready|approved|complete(?:s|d)?|finish(?:es|ed)?)|",
      "to\\s+release\\s+the\\s+fix|via\\s+squash|using\\s+squash|with\\s+squash)){0,2}",
      "(?:\\s*\\((?:all\\s+)?(?:ci|checks?|tests?|build|lint|reviews?)\\s+(?:(?:is|are)\\s+)?(?:pass(?:es|ed|ing)?|green|clean|ready|approved)\\))?(?=\\s*(?:$|[?!.,;]))|",
      "ship\\b[^.!?\\n]{0,40}\\b(?:(?:pr|pull request)(?:\\s*#?\\d+)?|",
      "(?:this|the)\\s+(?:(?:[a-z0-9_-]+\\s+){0,3}(?:(?:pr|pull request)(?:\\s*#?\\d+)?|branch|commit|fix)|change))",
      "(?:\\s+now)?(?=\\s*(?:$|[?!.,;])))",
    ].join(""),
    "i",
  ),
  /\b(?:(?:code|pr|pull request|adversarial|cross[- ]?family|independent|final|another|second|third|fourth|fifth|\d+(?:st|nd|rd|th)|one\s+more|extra|confirmation)\s+review(?!\s+(?:passed|succeeded|finished|completed|is\s+green)\b)|re-?review|review\s+(?:round|cap|pass)(?:\s+#?\d+)?|(?:(?:another|one\s+more|second|third|fourth|fifth|\d+(?:st|nd|rd|th)|extra|final|next)\s+)?round(?:\s+#?\d+)?\s+of\s+(?:(?:code|pr|pull\s+request|adversarial|independent|final)\s+)?review|round\s+\d+\b[^.!?\n]{0,30}\breview|run\s+(?:a\s+|the\s+|another\s+|one\s+more\s+)?review)\b/i,
  new RegExp(
    [
      "\\b(?:re-?scan|re-?run|retry|run|execute)\\b",
      "(?![^.!?\\n]{0,40}\\bload\\s+test(?:s|\\s+suite)?\\b[^.!?\\n]{0,40}\\b(?:against|on|targeting)\\s+",
      "(?:(?:the|a|an|this|that|our|their)\\s+)?(?!local(?:host)?\\b|dev\\b|test\\b|mock\\b)[a-z0-9_-]+)",
      "[^.!?\\n]{0,60}\\b(?:tests?|suite|checks?|ci|lint|build(?:[- ]+and[- ]+test)?|typecheck|skills?|verification|verify|pass|preflight|npm\\s+test|pnpm\\s+test|vitest|pytest)\\b",
      "(?![^.!?\\n]{0,40}\\b(?:against|on|targeting)\\s+(?:(?:the|a|an|this|that|our|their)\\s+)?",
      "(?:customer|client|partner|external|public|live|prod(?:uction)?|staging|third[- ]party)(?:\\s+[a-z0-9_-]+){0,2}\\b)|",
      "\\b(?:build\\s+and\\s+test|lint\\s+and\\s+test|format\\s+and\\s+lint|typecheck\\s+and\\s+test)",
      "(?:\\s+(?:it|this|steps?|checks?|the\\s+(?:app|repo|project|package|workspace|changes|branch|code)))?(?=\\s*(?:$|[?!.,;]))",
    ].join(""),
    "i",
  ),
  /\b(?:git\s+(?:commit|push|branch|checkout|rebase|tag|config)|commit\b[^.!?\n]{0,40}\b(?:changes|files|work|branch)|create\s+(?:a\s+)?branch|push(?:ing)?\s+(?:(?:the|this|these|my|our)\s+)?(?:branch|changes|commits?|work)\b(?![^.!?\n]{0,30}\bto\s+(?:(?:the|a|an|this|that|our|my)\s+)?(?:prod(?:uction)?|staging|live|customers?|users?|clients?|subscribers?|npm|pypi|(?:public|upstream|external|open[- ]source)\s+(?:repo(?:sitory)?|remote|fork|mirror|branch|github)|upstream)\b)|open\s+(?:a\s+)?(?:pr|pull request)(?![^.!?\n]{0,40}\b(?:to|on|in|against|for)\s+(?:(?:the|an?)\s+)?(?:upstream|external|public|open[- ]source|third[- ]party|client|customer|partner|(?:[a-z0-9_-]+\s+)?(?:repo|repository|project|fork))\b)|post(?:ing)?\s+(?:(?:a|the|this)\s+)?(?:comment\s+|update\s+)?(?:to|on)\s+(?:(?:the|this)\s+)?(?:pr|pull\s+request)\b|author\s+email)\b/i,
  /\binstall(?:ing)?\b[^.!?\n]{0,60}\b(?:locked\s+)?(?:dependencies|deps|packages|node_modules|lockfile)\b/i,
  /\bclean(?:ing)?\s+up\s+(?:the\s+)?(?:temp|temporary)\s+files?\b/i,
  /\b(?:start(?:ing)?|begin(?:ning)?|continu(?:e|ing)|resum(?:e|ing)|proceed(?:ing)?\s+with|clos(?:e|ing)|complet(?:e|ing)|finish(?:ing)?)\b[^.!?\n]{0,60}\b(?:planned work|(?:the|this)\s+plan|(?:the|this)\s+task|(?:the|this)\s+increment|increment\s+\d{4}|\d{4}-[a-z0-9-]+|the implementation|next task|next step)\b|\b(?:clos(?:e|ing)|complet(?:e|ing))\s+(?:increment|\d{4})\b/i,
];

const LEADING_STEP_FRAMING =
  /^(?:(?:should|may|can|shall|would|could)\s+(?:i|we)\s+|(?:do\s+you\s+want\s+me\s+to|would\s+you\s+like\s+(?:me|us)\s+to|want\s+me\s+to|ok(?:ay)?\s+to|ready\s+to|approve(?:\s+me)?|please|just|also|then|now|i(?:'ll|\s+will)|we(?:'ll|\s+will))\s+)*/iu;

const STATUS_OR_CONDITION_CLAUSE =
  /^(?:(?:if|when|since|now\s+that)\s+)?(?:(?:all|both|the|every|our|this|these|remaining)\s+)?(?:(?:\d+(?:\/\d+)?\s+)?(?:ci|checks?|tests?|test\s+suites?|suites?|files?|packages?|build|lint|typecheck|verification|pr(?:\s*#?\d+)?|pull\s+request(?:\s*#?\d+)?|reviews?|findings?|issues?|fixes?|blockers?|work|tasks?|changes?|everything|it)\s+(?:(?:is|are|was|were|have|has|had|looks?|look|came\s+back)\s+)?(?:pass(?:es|ed|ing)?|succeed(?:s|ed)?|complete(?:s|d)?|finish(?:es|ed)?|green|clean|ready|fixed|resolved|done|clear|good|verified)(?:\s+(?:green|clean|ready|fixed|resolved|done|complete|completed|finished|passing|passed|verified|to\s+(?:merge|review|ship|continue|proceed|go)))?|ready\s+(?:for|to)\s+(?:review|re-?review|merge|tests?|checks?|ci|verification|continue|proceed)|no\s+(?:open\s+)?(?:findings?|issues?|errors?|failures?|blockers?)|(?:the\s+)?review(?:er)?s?\s+approved(?:\s+(?:it|this|the\s+(?:pr|pull\s+request)))?)\s*[.!?]*$/iu;

const ROUTINE_CONTINUATION_STEP =
  /^(?:(?:merge|merging|squash|squashing|commit|committing|push|pushing|pull|rebase|rebasing|checkout|stage|add|run|re-?run|re-?scan|retry|retrying|verify|verifying|check|lint|linting|typecheck|format|build|building|test|tests|testing|review|reviewing|re-?review|continue|continuing|resume|resuming|proceed|start|begin|close|closing|complete|completing|finish|finishing)(?:\s+(?:and\s+)?(?:test|tests|lint|typecheck|format|build|push|commit|merge|squash|rebase|verify|review|close|complete|finish|it|them|now))?|(?:the\s+|this\s+|these\s+|all\s+|my\s+|our\s+|another\s+|a\s+)?(?:pr(?:\s*#?\d+)?|pull\s+request(?:\s*#?\d+)?|branch|changes?|commits?|fix|fixes|tests?|test\s+suite|suite|checks?|ci|lint|typecheck|format|build|preflight|verification|review|re-?review|increment(?:\s+\d{4})?|\d{4}-[a-z0-9-]+|task|plan|work|deps|dependencies|lockfile)|(?:commit|push|merge|run|re-?run|verify|open|close|complete)\s+(?:the\s+|this\s+|a\s+)?(?:pr(?:\s*#?\d+)?|pull\s+request(?:\s*#?\d+)?|branch|changes?|commits?|fix|fixes|tests?|checks?|lint|typecheck|build|review|increment(?:\s+\d{4})?))(?:\s+now)?$/iu;

const BARE_SHIP_IT_SENTENCE =
  /^(?:(?:should|may|can|shall)\s+(?:i|we)\s+|(?:ready|ok(?:ay)?)\s+to\s+|(?:would\s+you\s+like\s+(?:me|us)|want\s+me)\s+to\s+)?ship\s+it(?:\s+now)?\s*[?!.]?$/i;

const CODE_SHIP_CONTEXT =
  /\b(?:pr|pull\s+request|branch|commit|fix|patch|change|increment\s+\d{4})\b/i;

const PUBLIC_SHIP_CONTEXT =
  /\b(?:announcement|reel|video|post|tweet|newsletter|article|blog|app\s+store|play\s+store|testflight|release|npm|package|deploy|production|subscribers|launch|uploaded)\b/i;

const GENERIC_PERMISSION_FOLLOWUP =
  /^(?:(?:should|may|can|shall)\s+(?:i|we)\s+(?:proceed|go\s+ahead|continue|do\s+(?:it|that|this)|run\s+it|start|merge\s+it|close\s+it)|(?:do\s+you\s+want\s+me\s+to|would\s+you\s+like\s+(?:me|us)\s+to|want\s+me\s+to|ready\s+to|ok(?:ay)?\s+to)\s+(?:proceed|go\s+ahead|continue|do\s+(?:it|that|this)|run\s+it|start|merge\s+it|close\s+it)|(?:proceed|go\s+ahead|continue|run\s+it))\s*[?!.]?$/i;

// Sentence that proposes actions the agent is about to take (including split-sentence forms).
const PROPOSED_ACTION_SENTENCE =
  /\b(?:i'll|i\s+will|we'll|we\s+will|i'm\s+going\s+to|we're\s+going\s+to|going\s+to|next\s+step\s+is|plan(?:ning)?\s+to|about\s+to|ready\s+to|want\s+to|need\s+to)\b/i;

// Declarative sentence describing an external, visibility, billing, or destructive side effect.
const DECLARATIVE_EXTERNAL_EFFECT =
  /\b(?:makes?|turns?|sets?|switches?|changes?|flips?)\b[^.!?\n]{0,40}\b(?:public|visible|live|external|open[- ]source|private|prod(?:uction)?)\b|\b(?:publishes?|deploys?|releases?|posts?|tweets?|sends?|emails?|messages?|notifies?|charges?|bills?|migrates?|deletes?|destroys?|wipes?|drops?|overwrites?|exposes?)\b/i;

// Step-level external/public/destructive effect that disqualifies a step from being treated as routine
// (without matching routine PR comments or release/deploy test names).
const STEP_DESTRUCTIVE_OR_EXTERNAL_EFFECT =
  /\b(?:makes?|turns?|sets?|switches?|changes?|flips?|opens?|opening)\b[^.!?\n]{0,40}\b(?:public|publicly|visible|live|external|open[- ]source|private|prod(?:uction)?|to\s+(?:everyone|anyone|the\s+public|all\s+users?|customers?))\b|\b(?:hides?|hiding|unpublish(?:es|ing)?|delist(?:s|ing)?|unlist(?:s|ing)?|pulls?|pulling|takes?\s+down|taking\s+down|removes?|removing)\b[^.!?\n]{0,50}\bfrom\s+(?:the\s+)?(?:app\s+store|play\s+store|google\s+play|store|marketplace|catalog|directory|search|public|users?|customers?)\b|\blaunch(?:es|ing)?\b[^.!?\n]{0,40}\b(?:the\s+|this\s+|our\s+)?(?:video|film|reel|episode|campaign|product|site|website|landing\s+page|announcement|post|release)\b|\b(?:drops?|truncates?|alters?)\s+(?:(?:the|a|an|all)\s+)?(?:[a-z0-9_-]+\s+){0,2}tables?\b|\b(?:deletes?|removes?|destroys?|wipes?|drops?|purges?|erases?)\s+(?:(?:the|a|an|all)\s+)?(?:[a-z0-9_-]+\s+){0,2}(?:users?|accounts?|customers?|records?|rows?|data|databases?|dbs?|tables?|orgs?|organizations?|tenants?|profiles?|buckets?|clusters?|domains?)\b|\b(?:moves?|moving|sends?|sending|drags?|dragging|puts?|putting|throws?|throwing)\b[^.!?\n]{0,40}\b(?:to|into)\s+(?:the\s+)?(?:trash|bin|recycle\s+bin)\b|\b(?:publishes?|tweets?|(?<!\b(?:author|git|user|commit|committer)\s+)emails?|notifies?|charges?|bills?|exposes?)\b/i;

/**
 * Anchored decline, defer, or status-quo labels in a binary confirmation card.
 * Real choices that start with "Hold", "Keep", "Wait", or "Skip" followed by a
 * substantive target (e.g. "Hold for beta users first", "Keep the sidebar
 * pinned") do NOT match and stay a card.
 */
const NEGATIVE_OR_DEFER_OPTION_LABEL =
  /^(?:(?:no|nope|nah|not\s+(?:now|yet))\s*[,!.-]*\s*)?(?:(?:no|nope|nah|stop|cancel|abort|decline|deny|reject|never\s*mind)(?:\s*,?\s*(?:thanks|thank\s+you|not\s+(?:now|yet)|for\s+now|don't\s+\w+|do\s+not\s+\w+|leave\s+it|keep\s+it|skip\s+it|stop\s+here|wait))?|stop\s+here|not\s+(?:now|yet)|later|defer(?:\s+(?:it|this|for\s+now))?|pause(?:\s+(?:it|this|here|for\s+now))?|wait(?:\s+(?:for\s+(?:now|ci|checks?|tests?|review|merge|later)|until\s+later|a\s+bit|on\s+(?:it|this|this\s+pr|the\s+pr)))?|hold(?:\s+(?:off|on|it|this|for\s+now))?|skip(?:\s+(?:it|this|for\s+now|this\s+step|(?:the\s+)?(?:review|re-?review|checks?|tests?|merge|run)))?|good\s+enough(?:\s+(?:as[- ]is|for\s+now))?|do\s+nothing|(?:do\s+not|don't)\b.*|leave\s+(?:it|them)(?:\s+(?:open|as[- ]is|unchanged|alone|for\s+now))?|(?:leave|keep)(?:\s+(?:it|them|windows?|(?:the|this)\s+(?:pr|pull\s+request|branch|increment|issue|thread|windows?|files?|changes?)))?\s+(?:open|as[- ]is|unchanged|alone|for\s+now)|(?:merge|ship|run|re-?run|review|close|complete|commit|push|install|do\s+it|decide)\s+later)$/i;

const DELETE_VERB = /\b(?:delete|remove|clean ?up|prune|purge)\b/i;
const VERIFIED_DUPLICATE =
  /\b(?:matching\s+(?:checksums?|hashes?|sha-?256)|same\s+(?:checksums?|hashes?|sha-?256)|checksums?\s+match(?:ed)?|hashes?\s+match(?:ed)?|verified\s+(?:backups?|cop(?:y|ies)|duplicates?)|already\s+backed\s+up\s+and\s+verified|verified\s+identical\s+cop(?:y|ies))\b/i;
const UNVERIFIED_DUPLICATE = new RegExp(
  [
    "\\b(?:not\\s+(?:yet\\s+)?(?:verified|backed\\s+up|checked|compared)|",
    "(?:aren't|are\\s+not|isn't|is\\s+not|weren't|were\\s+not|wasn't|was\\s+not)\\s+(?:yet\\s+)?(?:verified|backed\\s+up|checked|compared)|",
    "(?:without|no)\\s+(?:a\\s+|any\\s+)?(?:verified\\s+)?backups?|",
    "(?:haven't|have\\s+not|didn't|did\\s+not|couldn't|could\\s+not|unable\\s+to|cannot|can't)\\s+(?:yet\\s+)?(?:verified|verify|checked|check|compared|compare)|unverified|",
    "differ(?:s|ing)?\\s+in\\s+(?:size|hash|checksum|content)|different\\s+(?:sizes?|hashes?|checksums?)|mismatch(?:ed|es)?|",
    "(?:checksums?|hashes?)\\s+(?:do\\s+not|don't|didn't|did\\s+not)\\s+match|",
    "not\\s+sure\\s+if\\s+(?:they(?:'re|\\s+are)|it(?:'s|\\s+is))\\s+(?:identical|backed\\s+up|duplicate)|",
    "(?:only\\s+(?:some|a\\s+few|part|one|\\d+)|(?:one|some|part|half|several)\\s+(?:of\\s+(?:them|the\\s+[a-z0-9_-]+)\\s+)?(?:is|are|has|have))",
    "[^.!?\\n]{0,35}\\b(?:duplicate|backed\\s+up|verified\\s+(?:backup|copy))|",
    "(?:failing|failed|dying|corrupt(?:ed)?|damaged|degraded|broken|unreadable|unhealthy|flaky|offline|disconnected|unmounted|suspect|missing|incomplete)\\s+(?:disk|drive|volume|ssd|hdd|nas|storage|raid|backup|copy|media|card|sd\\s+card)|",
    "(?:backup|copy|disk|drive|volume|ssd|hdd|nas|storage)\\s+(?:(?:is|may\\s+be|might\\s+be|looks?|seems?)\\s+(?:failing|failed|dying|corrupt(?:ed)?|damaged|degraded|broken|unreadable|unhealthy|flaky|offline|disconnected|unmounted|suspect|incomplete)|failed))\\b",
  ].join(""),
  "i",
);

function hasPartialDuplicateCoverage(text: string): boolean {
  const deleteCountMatch =
    /\b(?:delete|remove|clean ?up|prune|purge)\s+(?:(?:these|those|the|all)\s+)?(\d+)\b/i.exec(
      text,
    );
  const verifiedCountMatch =
    /\b(\d+)\s+(?:of\s+(?:them|the\s+\d+)\s+)?(?:have|has|are|is)\s+(?:a\s+)?(?:verified\s+(?:backup|copy)|backed\s+up|duplicates?)\b/i.exec(
      text,
    );
  if (deleteCountMatch?.[1] && verifiedCountMatch?.[1]) {
    const total = Number(deleteCountMatch[1]);
    const verified = Number(verifiedCountMatch[1]);
    if (Number.isFinite(total) && Number.isFinite(verified) && verified < total) {
      return true;
    }
  }
  const deletesPlural =
    /\b(?:delete|remove|clean ?up|prune|purge)\s+(?:(?:these|those|the|all)\s+)?(?:\d+\s+)?(?:files|folders|directories|recordings|videos|photos|backups|copies|items|them)\b/i.test(
      text,
    );
  if (
    deletesPlural &&
    /\b(?:one|a\s+few|some|half|several)\s+(?:is|are|holds?|contains?|has|have)\s+(?:a\s+)?(?:duplicate|verified\s+(?:backup|copy))\b/i.test(
      text,
    )
  ) {
    return true;
  }
  return false;
}

const DELETES_BOTH_OR_ORIGINAL =
  /\b(?:(?:delete|remove|clean ?up|prune|purge)\b[^.!?\n]{0,60}\b(?:both\s+copies|all\s+copies|and\s+(?:the\s+)?original(?:s|\s+\w+))|(?:the\s+)?other\s+(?:is|holds?|contains?)\s+(?:the\s+)?(?:source|original|master|raw|primary)|source\s+(?:footage|recordings?|files?|videos?|photos?|backups?|originals?))\b/i;

const MARKDOWN_LINK = /!?\[([^\]\n]{1,240})\]\([^)\n]+\)/gu;
const INLINE_CODE_SPAN = /`([^`\n]+)`/gu;
const FENCED_CODE_BLOCK = /```[\s\S]*?```/gu;

function normalizeSegment(part: string): string {
  return part.replaceAll(/[^\S\n]+/g, " ").trim();
}

/**
 * Strips full Markdown links (e.g. `[Open full-size preview](...)`) and inline
 * code spans for `ordinary_computer_use` checks so UI link captions never
 * trigger window/app-open refusals.
 */
function stripLinksAndCodeForWindowChecks(text: string): string {
  return normalizeSegment(
    text
      .replaceAll(FENCED_CODE_BLOCK, " ")
      .replaceAll(MARKDOWN_LINK, " ")
      .replaceAll(INLINE_CODE_SPAN, " "),
  );
}

/**
 * Unwraps Markdown link URLs and backtick delimiters while preserving their
 * visible text (`[PR #2282](url)` -> `PR #2282`, `` `npm test` `` -> `npm test`)
 * so linked PRs and quoted test commands remain detectable by process rules.
 */
function unwrapLinksAndInlineCode(text: string): string {
  return normalizeSegment(
    text
      .replaceAll(FENCED_CODE_BLOCK, " ")
      .replaceAll(MARKDOWN_LINK, "$1")
      .replaceAll(INLINE_CODE_SPAN, "$1"),
  );
}

/**
 * Joins non-empty segments with `\n` while collapsing only horizontal whitespace
 * inside each segment so `[^.!?\n]` patterns never bleed across headers,
 * options, or separate questions.
 */
function normalizeText(parts: ReadonlyArray<string | undefined>): string {
  return parts
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .map(normalizeSegment)
    .join("\n");
}

function hasMustAskSignal(text: string): boolean {
  return MUST_ASK_SIGNALS.some((pattern) => pattern.test(text));
}

function normalizeApostrophes(text: string): string {
  return text.replaceAll(/[\u2018\u2019]/gu, "'");
}

function cleanOptionLabel(label: string): string {
  return normalizeApostrophes(unwrapLinksAndInlineCode(label))
    .replace(/\s*\([^)]*\)\s*$/u, "")
    .trim();
}

const ROUTINE_PROCESS_OPTION_LABEL =
  /^(?:(?:yes|ok(?:ay)?|go\s+ahead\s+and)\s*[,:-]?\s*)?(?:(?:merge|squash(?:\s+and\s+merge)?|ship)(?:\s+(?:it|now|as[- ]is|(?:the|this)\s+(?:pr|pull\s+request|branch|fix|change)|pr\s*#?\d+))?(?:\s+(?:now|as[- ]is|first))?|(?:run|re-?run|do|start)\s+(?:(?:another|one\s+more|a\s+(?:second|third|fourth|fifth|\d+(?:st|nd|rd|th))|the\s+next)\s+)?(?:review(?:\s+(?:round|pass)(?:\s+#?\d+)?)?|round(?:\s+#?\d+)?(?:\s+of\s+review)?|re-?review|tests?|test\s+suite|checks?|lint|build|verification|verify)(?:\s+(?:first|now|again))?|re-?review(?:\s+(?:first|now))?|review\s+first|(?:close|complete)(?:\s+(?:it|now|(?:the|this)\s+increment|increment\s+\d{4}))?)$/iu;

function hasSubstantiveAlternativeOptions(
  options: AskUserQuestionLike["options"],
  config?: { readonly allowRoutineProcessAlternatives?: boolean | undefined },
): boolean {
  const nonDeclineLabels: string[] = [];
  for (const option of options) {
    const label = cleanOptionLabel(option.label);
    if (label.length > 0 && !NEGATIVE_OR_DEFER_OPTION_LABEL.test(label)) {
      nonDeclineLabels.push(label);
    }
  }
  if (nonDeclineLabels.length < 2) return false;
  if (
    config?.allowRoutineProcessAlternatives === true &&
    nonDeclineLabels.every((label) => ROUTINE_PROCESS_OPTION_LABEL.test(label))
  ) {
    return false;
  }
  return true;
}

function isPlainYesNoOptionPair(options: AskUserQuestionLike["options"]): boolean {
  if (options.length !== 2) return false;
  const labels = options.map((option) => cleanOptionLabel(option.label));
  return (
    labels.some((label) => PLAIN_YES_OPTION_LABEL.test(label)) &&
    labels.some((label) => NEGATIVE_OR_DEFER_OPTION_LABEL.test(label))
  );
}

function splitSentences(text: string): ReadonlyArray<string> {
  return text
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

// Refuse a routine process step only when nothing unrecognized follows the matched target.
const ALLOWED_ROUTINE_STEP_TAIL = new RegExp(
  [
    "^(?:",
    "(?:suite|scripts?|steps?|pass(?:\\s+#?\\d+)?|round(?:\\s+#?\\d+)?|run|checks?|tests?|now|again|today|here|first|next|please|locally|only|yet|",
    "(?:on|in|for|of)\\s+(?:(?:the|this|that|our|my)\\s+)?",
    "(?:pr(?:\\s*#?\\d+)?|pull\\s+request(?:\\s*#?\\d+)?|branch|increment(?:\\s+#?\\d{4}[a-z]?(?:-[a-z0-9-]+)?)?|commit|fix|change|changes|task|worktree|repo|repository|git\\s+config|m\\d+|local(?:host)?)(?:\\s*:\\s*(?:run\\s+it|proceed|go\\s+ahead))?|",
    "to\\s+(?:open|create|update)\\s+(?:a\\s+|the\\s+|this\\s+)?(?:pr|pull\\s+request)|",
    "(?:(?:-u|--set-upstream)\\s+)?origin\\s+(?!(?:main|master)\\b)[a-z0-9][a-z0-9_./-]*|",
    "(?:as|via|using|with)\\s+(?:a\\s+)?(?:squash|rebase|merge)|",
    ":\\s*(?:run\\s+it|proceed|go\\s+ahead)|",
    "\\((?:all\\s+)?(?:ci|checks?|tests?|build|lint|reviews?)\\s+(?:(?:is|are)\\s+)?(?:green|passing|passed|clean|ready|approved)\\)",
    ")(?:\\s+|$))+$",
  ].join(""),
  "iu",
);

function hasProcessStepTarget(text: string): boolean {
  for (const pattern of PROCESS_STEP_TARGETS) {
    const match = pattern.exec(text);
    if (match === null) continue;
    const tail = text
      .slice(match.index + match[0].length)
      .replace(/[?!.,;]+$/u, "")
      .trim();
    if (tail.length === 0 || ALLOWED_ROUTINE_STEP_TAIL.test(tail)) {
      return true;
    }
  }
  return false;
}

/**
 * Splits a proposed-action sentence into individual steps (at "and", "then",
 * semicolons, and action-introducing commas) while keeping fixed single-step
 * phrases like "merge and ship", "build and test", and "vskill and specweave"
 * intact. Refusing only when EVERY step is a recognized routine process step
 * prevents any unrecognised external action (npm publish, messaging, making a
 * repo public, running a release script) paired with a routine step from ever
 * being refused.
 */
function splitActionSteps(text: string): ReadonlyArray<string> {
  const protectedText = normalizeApostrophes(text)
    .replaceAll(/\bgo\s+ahead\s+and\s+/giu, "")
    .replaceAll(/\bmerge\s+and\s+ship\b/giu, "merge_AND_ship")
    .replaceAll(/\bbuild(?:[- ]+and[- ]+)test\b/giu, "build_AND_test")
    .replaceAll(/\bvskill\s+and\s+specweave\b/giu, "vskill_AND_specweave")
    .replaceAll(/\blint\s+and\s+test\b/giu, "lint_AND_test")
    .replaceAll(/\bformat\s+and\s+lint\b/giu, "format_AND_lint")
    .replaceAll(/\bminimize\s+and\s+restore\b/giu, "minimize_AND_restore")
    .replaceAll(/\bminimise\s+and\s+restore\b/giu, "minimise_AND_restore");
  return protectedText
    .split(
      /(?:,\s*(?:and\s+(?:then\s+)?|then\s+)?|;\s*|\s+(?:and(?:\s+then)?|then|after|before|once|plus|as\s+well\s+as)\s+|\s*[&+]\s*)/iu,
    )
    .map((part) => part.replaceAll("_AND_", " and ").trim())
    .filter((part) => part.length > 0);
}

function isStatusOrConditionStep(step: string): boolean {
  return STATUS_OR_CONDITION_CLAUSE.test(step.trim());
}

const BARE_SHIP_STEP = /^ship(?:\s+it)?(?:\s+now)?$/iu;
const BARE_EXTRA_ROUND_STEP =
  /^(?:run|do|start|trigger)\s+(?:another|one\s+more|an?\s+extra|a\s+(?:second|third|fourth|fifth|\d+(?:st|nd|rd|th)))\s+round$/iu;
const ROUTINE_PR_MERGE_STEP =
  /\b(?:merge|squash)\b[^.!?\n]{0,60}\b(?:pr|pull\s+request|branch|fix|change|commit)\b|\bmerge\s+(?:it|this|now)\b/i;

function stripLeadingStepFraming(step: string): string {
  return step
    .trim()
    .replace(LEADING_STEP_FRAMING, "")
    .replace(/[?!.]+$/u, "")
    .trim();
}

function isRoutineContinuationStep(step: string): boolean {
  const core = stripLeadingStepFraming(step);
  return core.length > 0 && ROUTINE_CONTINUATION_STEP.test(core);
}

function allStepsAreRoutine(text: string, combinedQuestionText?: string): boolean {
  const steps = splitActionSteps(text);
  if (steps.length === 0) return false;
  const allowBareShipWithPrMerge =
    steps.some((step) => ROUTINE_PR_MERGE_STEP.test(step)) &&
    !PUBLIC_SHIP_CONTEXT.test(combinedQuestionText ?? text);
  const allowBareRoundWithReviewContext = /\breview\b/i.test(combinedQuestionText ?? text);
  let routineTargetCount = 0;
  for (const step of steps) {
    if (STEP_DESTRUCTIVE_OR_EXTERNAL_EFFECT.test(step)) {
      return false;
    }
    if (
      hasProcessStepTarget(step) ||
      (allowBareRoundWithReviewContext && BARE_EXTRA_ROUND_STEP.test(stripLeadingStepFraming(step)))
    ) {
      routineTargetCount += 1;
    } else if (
      !isStatusOrConditionStep(step) &&
      !isRoutineContinuationStep(step) &&
      !(allowBareShipWithPrMerge && BARE_SHIP_STEP.test(stripLeadingStepFraming(step)))
    ) {
      return false;
    }
  }
  return routineTargetCount > 0;
}

function allStepsAreStatus(text: string): boolean {
  const steps = splitActionSteps(text);
  return steps.length > 0 && steps.every((step) => isStatusOrConditionStep(step));
}

const FAILING_CI_OR_CONFLICT_STATUS =
  /\b(?:ci|checks?|tests?|build|pipeline|lint|typecheck)\s+(?:is|are|remain|still)\s+(?:red|failing|failed|broken|errored)\b|\b(?:failing|failed|red)\s+(?:ci|checks?|tests?|build)\b|\b(?:checks?|tests?|jobs?|steps?|builds?|lint|typecheck|ci)\s+(?:failed|errored|broke)\b|\b(?:one|two|three|\d+|a|some|several|multiple|required)\s+(?:[a-z0-9_-]+\s+){0,2}(?:checks?|tests?|jobs?)\s+(?:failed|is\s+failing|are\s+failing|is\s+red|are\s+red)\b|\bmerge\s+conflicts?\b|\bhas\s+conflicts?\b|\b(?:changes?\s+requested|requested\s+changes?|review(?:er)?s?\s+(?:requested|asked\s+for)\s+changes?|blocking\s+(?:review|comments?|findings?)|unresolved\s+(?:review|comments?|findings?)|(?:p0|p1|sev[- ]?[01]|critical|high[- ]?severity|high[- ]?risk|high[- ]?priority|blocking|blocker|security)\s+(?:findings?|issues?|bugs?|defects?|vulnerabilit(?:y|ies)|regressions?|items?)\s+(?:(?:is|are|remain|remains|still)\s+)?(?:open|unresolved|unfixed|unaddressed|pending|remaining)|(?:open|unresolved|unfixed|unaddressed|remaining)\s+(?:p0|p1|sev[- ]?[01]|critical|high[- ]?severity|high[- ]?risk|high[- ]?priority|blocking|blocker|security)\s+(?:findings?|issues?|bugs?|defects?|vulnerabilit(?:y|ies)|regressions?|items?)|(?:has|have|with)\s+(?:(?:one|two|three|\d+|a|an|some|several|multiple|open|unresolved)\s+)?(?:p0|p1|sev[- ]?[01]|critical|high[- ]?severity|blocking|blocker)\s+(?:findings?|issues?|bugs?|defects?|regressions?))\b|\b(?:review(?:er)?|audit|scan|analysis)\s+(?:found|flagged|reported|caught|identified)\b[^.!?\n]{0,60}\b(?:bugs?|defects?|regressions?|vulnerabilit(?:y|ies)|data\s+loss|corruption|crashes?|critical|high[- ]?severity|high\s+(?:risk|priority|severity|issues?|findings?)|blockers?|blocking)\b|\b(?:(?:has\s+not|hasn't|have\s+not|haven't|is\s+not|isn't|not\s+yet|still\s+not)\s+(?:been\s+)?(?:approved|reviewed|signed\s+off)|not\s+(?:approved|reviewed)|unapproved|unreviewed|missing\s+(?:an?\s+)?(?:approval|review)|no\s+(?:approvals?|reviews?)\s+yet|needs?\s+(?:an?\s+)?(?:approval|review)|(?:pending|awaiting)\s+(?:approval|review))\b/i;

// Qualifiers that turn a routine merge/close verb into a scope or product decision
// ("close 2143 even though AC-03 is not met", "close without the iOS part",
// "merge the change that raises the price", "merge the branch that drops Windows support").
const SCOPE_OR_PRODUCT_DECISION_QUALIFIER =
  /\b(?:without\s+(?:the\s+|a\s+|an\s+|any\s+|implementing|finishing|completing|fixing|adding|passing|verifying|running|waiting\s+for\s+(?!my\s+approval\b))|even\s+though|despite\b|(?:is|are|was|were|still)\s+(?:(?:not|never)\s+(?:met|satisfied|done|finished|complete|completed|implemented|verified|passing|built|covered|tested)|unmet|incomplete|unfinished|missing|broken|failing|skipped)|never\s+(?:implemented|met|satisfied|finished|completed|verified|built|tested)|(?:ac-\d+|t-\d+|task\s+\d+|requirement\s+\d+|acceptance\s+criteri(?:on|a))[^.!?;,\n]{0,40}\b(?:unmet|never|not\s+(?:met|satisfied|done|finished|complete|completed|implemented|verified|passing|yet)|missing|incomplete|unfinished|skipped|unimplemented|unverified|failing|broken)|(?:unmet|missing|incomplete|unfinished|skipped|unimplemented|unverified|open|pending)[^.!?;,\n]{0,40}\b(?:ac-\d+|t-\d+|task\s+\d+|acs?|acceptance\s+criteri(?:on|a)|requirements?|tasks?|specs?|parts?|platforms?|features?)|(?:drops?|dropping|removes?|removing|cuts?|cutting|deprecates?|deprecating|disables?|disabling|breaks?|breaking|reverts?|reverting)\s+(?:[a-z0-9_-]+\s+){0,3}(?:support|compat(?:ibility)?|feature|platform|ios|android|windows|macos|linux|web|api|endpoint|tier|plan|access)|(?:tasks?|steps?|items?|acs?|requirements?|work)\s+(?:is|are)\s+(?:left|remaining|still\s+open|open|pending)|(?:t-\d+|task\s+\d+|ac-\d+)\s+(?:is|are)\s+(?:still\s+)?(?:open|pending|left|remaining|incomplete|unfinished)|(?:verification|verify|tests?|checks?|ci|build|lint|typecheck)\s+(?:did\s+not|didn't|has\s+not|hasn't|have\s+not|haven't)\s+pass(?:ed)?|(?:raises?|raising|increases?|increasing|changes?|changing|lowers?|lowering|sets?|setting)\s+(?:the\s+|our\s+)?(?:prices?|pricing|fees?|rates?|cost|costs|limits?|quotas?|caps?)|(?:as\s+|mark(?:ed|ing)?\s+(?:as\s+)?)?(?:abandoned|abandon(?:ing)?|won't[- ]?do|wont[- ]?do|cancel(?:l)?ed|cancel(?:l)?ing|superseded|supersed(?:e|ing)|obsolete|rejected|deferred)|(?:drop(?:ped|ping)?|abandon(?:ed|ing)?)\s+(?:the\s+|this\s+)?(?:increment|task|feature|work|scope))\b/i;

const KNOWN_HARMLESS_RERUN_CONTEXT = new RegExp(
  [
    "^(?:(?:the\\s+)?(?:review\\s+)?cap(?:\\s+of\\s+\\d+)?\\s+(?:(?:is|was|has\\s+been)\\s+)?(?:reached|hit)|",
    "round\\s+(?:one|two|three|four|five|\\d+)\\s+found\\s+(?:a\\s+|an\\s+|one\\s+|two\\s+|three\\s+|\\d+\\s+)?",
    "(?:minor\\s+|medium\\s+|low\\s+)?(?:issues?|findings?|nits?)|",
    "(?:one|a|\\d+)\\s+tests?\\s+(?:failed|errored)\\s+(?:from|due\\s+to|with)\\s+(?:a\\s+)?(?:timeout|flake|flaky)|",
    "(?:the\\s+)?(?:build|ci|tests?|test\\s+suite|suite|checks?|lint|typecheck|verification|verify|job|step|run|install|command)\\s+",
    "(?:failed|errored|timed\\s+out|flaked)(?:\\s+(?:once|again|(?:with|from|due\\s+to)\\s+(?:a\\s+)?",
    "(?:timeout|flake|flaky|transient\\s+error|network\\s+glitch)))?)\\s*[.!]*$",
  ].join(""),
  "i",
);

function sentenceAsksForProcessStep(
  questionOnly: string,
  header: string | undefined,
  combinedQuestionText: string,
  allowOpenQuestionFraming: boolean,
): boolean {
  if (
    FAILING_CI_OR_CONFLICT_STATUS.test(combinedQuestionText) &&
    /\b(?:merg(?:e|ing)|squash|ship)\b/i.test(questionOnly)
  ) {
    return false;
  }
  const sentences = splitSentences(questionOnly);
  const unwrappedHeader = header ? unwrapLinksAndInlineCode(header) : "";
  if (SCOPE_OR_PRODUCT_DECISION_QUALIFIER.test(combinedQuestionText)) {
    return false;
  }
  // Fail closed: every sentence in a refused process-step card must be a
  // recognized routine step, clean status, generic permission framing, or
  // narrow harmless review/test-rerun context. Any unrecognized sentence
  // (e.g. a hold, unfinished work, or user-impacting caveat) keeps the card.
  const hasMergeShipOrCloseVerb =
    /\b(?:merg(?:e|ing)|squash|ship|close|complete|delete|remove|push)\b/i.test(questionOnly);
  for (const sentence of sentences) {
    if (GENERIC_PERMISSION_FOLLOWUP.test(sentence)) continue;
    if (BARE_SHIP_IT_SENTENCE.test(sentence)) continue;
    if (allStepsAreRoutine(sentence, combinedQuestionText) || allStepsAreStatus(sentence)) continue;
    if (!hasMergeShipOrCloseVerb && KNOWN_HARMLESS_RERUN_CONTEXT.test(sentence)) {
      continue;
    }
    return false;
  }
  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = sentences[i]!;
    if (
      (PERMISSION_FRAMING.test(sentence) ||
        (allowOpenQuestionFraming && OPEN_QUESTION_FRAMING.test(sentence)) ||
        IMPERATIVE_PROCESS_START.test(sentence)) &&
      allStepsAreRoutine(sentence, combinedQuestionText)
    ) {
      return true;
    }
    if (
      BARE_SHIP_IT_SENTENCE.test(sentence) &&
      CODE_SHIP_CONTEXT.test(combinedQuestionText) &&
      !PUBLIC_SHIP_CONTEXT.test(combinedQuestionText)
    ) {
      return true;
    }
    if (GENERIC_PERMISSION_FOLLOWUP.test(sentence)) {
      const priorSentence = i > 0 ? sentences[i - 1]! : "";
      if (priorSentence.length > 0) {
        if (allStepsAreRoutine(priorSentence, combinedQuestionText)) {
          return true;
        }
      } else if (
        unwrappedHeader.length > 0 &&
        allStepsAreRoutine(unwrappedHeader, combinedQuestionText)
      ) {
        return true;
      }
    }
  }
  return false;
}

function refusalMessage(
  category: FullAccessAskRefusalCategory,
  body: string,
): FullAccessAskRefusal {
  return {
    category,
    message: `${FULL_ACCESS_POLICY_REFUSAL_PREFIX}${body}`,
  };
}

function isComputerUseStep(step: string): boolean {
  return (
    ORDINARY_WINDOW_ACTION.test(step) ||
    ORDINARY_WINDOW_BLOCKER.test(step) ||
    ORDINARY_OPEN_OR_SWITCH.test(step)
  );
}

function allStepsAreRoutineComputerUse(
  questionForWindowChecks: string,
  combinedForWindowChecks: string,
): boolean {
  const sentences = splitSentences(questionForWindowChecks);
  if (sentences.length === 0) return false;
  let computerUseTargetCount = 0;
  const headerOnlyBlocker =
    sentences.every((sentence) => GENERIC_PERMISSION_FOLLOWUP.test(sentence)) &&
    ORDINARY_WINDOW_BLOCKER.test(combinedForWindowChecks);
  for (const sentence of sentences) {
    if (GENERIC_PERMISSION_FOLLOWUP.test(sentence)) continue;
    const steps = splitActionSteps(sentence);
    if (steps.length === 0) continue;
    const isActionOrQuestionSentence =
      sentence.endsWith("?") ||
      PROPOSED_ACTION_SENTENCE.test(sentence) ||
      PERMISSION_FRAMING.test(sentence) ||
      IMPERATIVE_PROCESS_START.test(sentence) ||
      DECLARATIVE_EXTERNAL_EFFECT.test(sentence);
    for (const step of steps) {
      if (STEP_DESTRUCTIVE_OR_EXTERNAL_EFFECT.test(step)) {
        return false;
      }
      if (
        isComputerUseStep(step) ||
        ((computerUseTargetCount > 0 || ORDINARY_WINDOW_BLOCKER.test(combinedForWindowChecks)) &&
          ORDINARY_WINDOW_PRONOUN_ACTION.test(step))
      ) {
        computerUseTargetCount += 1;
        continue;
      }
      if (
        isActionOrQuestionSentence &&
        !hasProcessStepTarget(step) &&
        !isStatusOrConditionStep(step) &&
        !isRoutineContinuationStep(step)
      ) {
        return false;
      }
    }
  }
  return computerUseTargetCount > 0 || headerOnlyBlocker;
}

function classifyAvoidableQuestion(question: AskUserQuestionLike): FullAccessAskRefusal | null {
  const questionForWindowChecks = stripLinksAndCodeForWindowChecks(question.question);
  const combinedForWindowChecks = normalizeText([
    question.header ? stripLinksAndCodeForWindowChecks(question.header) : undefined,
    questionForWindowChecks,
    ...question.options.flatMap((option) => [
      stripLinksAndCodeForWindowChecks(option.label),
      option.description ? stripLinksAndCodeForWindowChecks(option.description) : undefined,
    ]),
  ]);

  const questionOnly = unwrapLinksAndInlineCode(question.question);
  const combinedQuestionText = normalizeText([
    question.header ? unwrapLinksAndInlineCode(question.header) : undefined,
    questionOnly,
    ...question.options.flatMap((option) => [
      unwrapLinksAndInlineCode(option.label),
      option.description ? unwrapLinksAndInlineCode(option.description) : undefined,
    ]),
  ]);

  if (questionOnly.length === 0) {
    return null;
  }

  const allowOpenQuestionFraming = isPlainYesNoOptionPair(question.options);
  const hasComputerUseFraming =
    FIRST_PERSON_PERMISSION_FRAMING.test(questionOnly) ||
    IMPERATIVE_PROCESS_START.test(questionOnly);
  const hasFraming =
    PERMISSION_FRAMING.test(questionOnly) ||
    (allowOpenQuestionFraming && OPEN_QUESTION_FRAMING.test(questionOnly)) ||
    IMPERATIVE_PROCESS_START.test(questionOnly);
  const hasRealAlternatives = hasSubstantiveAlternativeOptions(question.options);

  if (
    hasComputerUseFraming &&
    !hasRealAlternatives &&
    !PRODUCT_WINDOW_BEHAVIOR_QUESTION.test(questionForWindowChecks) &&
    allStepsAreRoutineComputerUse(questionForWindowChecks, combinedForWindowChecks)
  ) {
    return refusalMessage(
      "ordinary_computer_use",
      "This thread has Full access: do ordinary computer use (minimize, move, resize or restore windows including Finder, switch apps, open files and players) without asking the user, then put windows back and never close unsaved work. Only ask for protected system prompts, passwords, System Settings, macOS permissions, or unsaved work.",
    );
  }

  if ((hasFraming || questionOnly.includes("?")) && AGENT_WRITTEN_GATE.test(combinedQuestionText)) {
    if (
      AGENT_GATE_PROTECTED_ACTION.test(combinedQuestionText) ||
      AGENT_GATE_PROTECTED_NAMED_CONTACT.test(combinedQuestionText) ||
      AGENT_GATE_SUBSTANTIVE_CHOICE_QUESTION.test(questionOnly)
    ) {
      return null;
    }
    return refusalMessage(
      "agent_written_gate",
      "This thread has Full access: an agent-written brief gate or prohibition (not set by the user) must not become a user question card. Take the sensible reversible option and keep going, or send it back to the agent that wrote the brief with studio_thread_send.",
    );
  }

  if (
    hasFraming &&
    DELETE_VERB.test(questionOnly) &&
    VERIFIED_DUPLICATE.test(combinedQuestionText) &&
    !UNVERIFIED_DUPLICATE.test(combinedQuestionText) &&
    !DELETES_BOTH_OR_ORIGINAL.test(combinedQuestionText) &&
    !hasPartialDuplicateCoverage(combinedQuestionText)
  ) {
    return refusalMessage(
      "verified_duplicate_cleanup",
      "This thread has Full access: removing local files whose second copy is already verified needs no user question card. Proceed if part of the task, or list optional cleanup under **Recommended follow-ups:** in the final report.",
    );
  }

  const hasRealProcessAlternatives = hasSubstantiveAlternativeOptions(question.options, {
    allowRoutineProcessAlternatives: true,
  });
  if (
    !hasRealProcessAlternatives &&
    sentenceAsksForProcessStep(
      questionOnly,
      question.header,
      combinedQuestionText,
      allowOpenQuestionFraming,
    )
  ) {
    return refusalMessage(
      "process_step_approval",
      "This thread has Full access: do not ask the user to approve routine process steps (merging a green PR, reviews or re-reviews, rescans, tests, scoped Git work, locked dependency installs, or starting, continuing, retrying or closing assigned work). Take the recommended option and keep going.",
    );
  }

  return null;
}

/**
 * Enforces the Full access decision policy at the user-question card boundary.
 * Returns null when the thread is not on Full access outside plan mode, when
 * any safety boundary applies, or when any question in the card is legitimate.
 */
export function fullAccessAskRefusal(input: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly questions: ReadonlyArray<AskUserQuestionLike>;
}): FullAccessAskRefusal | null {
  if (
    !takesRecommendedOptions({
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
    })
  ) {
    return null;
  }

  if (input.questions.length === 0) {
    return null;
  }

  const combinedText = normalizeText(
    input.questions.flatMap((q) => [
      q.header,
      q.question,
      ...q.options.flatMap((option) => [option.label, option.description]),
    ]),
  );

  if (combinedText.length === 0 || hasMustAskSignal(combinedText)) {
    return null;
  }

  let firstRefusal: FullAccessAskRefusal | null = null;
  for (const question of input.questions) {
    const refusal = classifyAvoidableQuestion(question);
    if (refusal === null) {
      return null;
    }
    firstRefusal ??= refusal;
  }

  return firstRefusal;
}
