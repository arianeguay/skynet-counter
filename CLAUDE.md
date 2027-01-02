# skynet-counter

A Studio pipeline scores AI-risk news against a closed keyword list and writes a 0–100
counter to SQLite; the Next.js app reads that snapshot and never triggers a run.
[README.md](README.md) has the setup, the commands and the counter formula — this file
has what to know before changing anything.

Issues live in the [skynet-counter Linear project](https://linear.app/studioag/project/skynet-counter-1866aa1101c8/overview);
every issue for this repo belongs in it.

## Pipeline

[.studio/pipelines/skynet-counter.pipeline.yaml](.studio/pipelines/skynet-counter.pipeline.yaml)
is the whole flow.

| Step | Executor | Where it lives |
|---|---|---|
| `fetch` (map over `input.feeds`) | script, one child run per feed | [.studio/pipelines/fetch-feed.pipeline.yaml](.studio/pipelines/fetch-feed.pipeline.yaml), [.studio/scripts/fetch-feed.ts](.studio/scripts/fetch-feed.ts) |
| `dedupe` | script | [.studio/scripts/dedupe.ts](.studio/scripts/dedupe.ts) |
| `scoring` (group, 3 iterations) | agent + script | [.studio/agents/scorer.agent.yaml](.studio/agents/scorer.agent.yaml), [.studio/scripts/validate-scores.ts](.studio/scripts/validate-scores.ts) |
| `aggregate` | script | [.studio/scripts/aggregate.ts](.studio/scripts/aggregate.ts) |

One stage calls a model: `score`. `validate-scores` is a script that recomputes every
score from the keyword table and checks each claimed keyword appears literally in the
article — deliberately not a second model, because a script cannot be talked into
approving a score. A rejection restarts the `scoring` group with the issue list as
feedback, up to three iterations.

The scorer is handed its keywords rather than asked to find them: `dedupe` attaches
`candidate_keywords` to every article it emits, from the same `matchedKeywords()`
scan the validator runs, and the prompt's whole job is to keep or drop each one.
Making the model do that scan itself — 24 keywords over 4000 characters of hydrated
page text per article, 25 articles — is what had the group rejecting on its first
iteration nearly every sweep, at full price each time (STU-1212). The validator does
not read the field; it recomputes from the domain's own module, so handing the list
over costs nothing in traceability.

`score` includes `previous_stage_output`, not `all_stage_outputs`. The second one adds
the raw `fetch` map output, 91% of a measured prompt's characters, none of which the
scorer may use (STU-2123). `validate-scores` keeps it because it reads `dedupe` and `score`.

The scoring group is skipped when `dedupe` finds nothing new
(`condition: stages.dedupe.output.new_count > 0`), so most hourly sweeps cost zero
tokens. Making that group run unconditionally is a cost regression, not a cleanup.

### Adding a feed

Add two lines to `feeds:` in `.studio/inputs/<domain>.input.yaml` —
[cybersecurite](.studio/inputs/cybersecurite.input.yaml) or
[environment](.studio/inputs/environment.input.yaml). Nothing else: `fetch` is a map stage
over that list, so a domain's feed table lives in exactly one place. It used to live
in two — five near-identical stages whose names had to match a table in
`fetch-feed.ts` — and every hourly sweep failed the once they diverged (STU-1191).

**Adding a feed moves the domain's divisor.** `divisor` is picked from a feed set's
measured score per day, so widening the set raises the counter on the feed list
rather than on the news — the STU-1171 failure with the sign flipped. Three security
newsrooms were added to `cybersecurite` on 2026-09-11 against a divisor calibrated on
the three feeds before them, so that number is now knowingly too small until
`bun run calibrate` runs on the host over real stored history. Do the same
arithmetic, out loud, whenever a feed goes in: a feed that publishes at the rate of
the ones already there is a doubling, not a rounding error. The saturation check
under "The database" is the backstop, not the method — it stays silent for the two
weeks the new feed needs to have a rate at all, which is exactly the window the
arithmetic has to cover.

Every feed is scored against its linked page rather than its RSS summary. That is
unconditional, and there is no per-feed opt-out: measuring all five feeds on 2026-09-01
(STU-1200) found the summary worse everywhere, from 3.3x on the mildest feed to hnrss,
whose "Article URL / Comments URL / Points" boilerplate scores a structural zero
(STU-1192). A feed added later that should *not* be hydrated needs the flag put back,
not a threshold — Ars Technica's summaries run 9-15 words, the same range as HN's
boilerplate, so no word count separates them.

Only the article's **paragraphs** are scored. Stripping `nav`/`header`/`footer`/`aside`
removes site chrome but leaves the rails publishers put *inside* the body, and those
carry the keyword table without describing the article: measured over 35 live pages,
BleepingComputer's author bio ("covering ... data breach incidents") scored `breach` on
every article by that writer, a tag strip supplied `remote code execution`, and The
Hacker News' category label above the body supplied `vulnerability` (STU-1274).

The cut is `<p>` rather than a list of class names — those differ per publisher and
change without notice, while prose is in paragraphs and rails are links and headings.
It cost nothing on that sample: no page lost its article, and the only matches it
removed were those three. A page with no `<p>` yields nothing and is held back like one
that failed to load, so a publisher that stops using paragraphs shows up in that feed's
`pages_unread` rather than silently scoring its markup.

**`dedupe` does the hydrating, not `fetch`.** It runs after the seen-index filter and
the `MAX_PER_RUN` cap, so a page is fetched once rather than once an hour for as long
as its item stays in the publisher's window — `fetch` pulls ~110 items a sweep and all
but a handful are already scored (STU-1206). The hydrated text is what gets stored, so
a row re-offered from the backlog needs no second fetch.

A fetch run never throws on a dead feed; it emits an empty batch with the reason instead,
and `on_item_failure: collect-all` keeps the other feeds' runs going.

Hydration fails differently. A linked page that does not answer, or is not HTML, **holds
its article back** rather than letting it through on the feed summary — that summary is
hnrss boilerplate, so scoring it writes a 0, and the URL then joins the `score IS NOT NULL`
seen-index for good. A one-minute outage cost an article its score permanently (STU-1204).
Held back means never inserted, so the next sweep pulls the same item off the feed and
tries the page again.

`unread_pages` is what stops that retry being forever. It counts refusals per URL, and
after `UNREADABLE_AFTER_ATTEMPTS` `dedupe` stops asking — HN links PDFs constantly and
`pageText` refuses a non-HTML response by design, so the same dead link was being fetched
every hour until its item rolled off, with nothing recording that the article was lost
(STU-1271). A page that answers again clears its row, so a transient failure never
accumulates toward being given up on.

`dedupe` emits both counts per feed — `pages_unread` for what it tried and lost,
`pages_unreadable` for what it has stopped trying — and writes a line to stderr for each.

A map child does **not** receive its input as an object. The engine YAML-dumps the item
into `additional_context`, so `fetch-feed.ts` reads it back through `readInput()` in
`rss.ts` rather than `readContext()`.

`dedupe` reads `stages.fetch.output.outputs` — a map stage propagates one collected
output (`{ total, succeeded, failed, resumed, results[], outputs[] }`), not one output
per feed.

[.studio/invariants.md](.studio/invariants.md) is injected into every agent's system
prompt automatically; it is the place for a rule the scorer must obey, not a comment.

### Script stage protocol

A script stage reads its context as JSON on **stdin** and writes its contract output as
JSON on **stdout** (`readContext` / `emit` in
[.studio/scripts/rss.ts](.studio/scripts/rss.ts)). Stdout *is* the contract: a stray
`console.log` corrupts the stage output and fails validation. Log to stderr, the way
`fetch-feed.ts` reports a dead feed.

Script stages declare `runtime: node` but import `bun:sqlite`, so `STUDIO_NODE_BIN` must
point at the bun binary or every one of them dies on that import. The same reason puts
`bun --bun` in front of every Next.js script in `package.json`.

### Where a test file goes

`src` tests sit next to the code they cover; **script tests live in
[tests/studio/](tests/studio/), not beside the script**, the scheduler's live in
[tests/docker/](tests/docker/), and **widget tests live in
[tests/widgets/](tests/widgets/)** — Übersicht loads every `.jsx` in its widget
directory as a widget, so a test beside `skynet-counter.jsx` installs as a second,
broken one. That test is a `.jsx` rather than a `.tsx` on purpose: `tsconfig.json`
sets `allowJs: false` and includes only `.ts`/`.tsx`, so a typed test importing the
untyped widget fails `bun run typecheck`. A component test renders with
`renderToStaticMarkup` from `react-dom/server` and asserts on the markup — there is no
DOM testing library here, and a presentational server component needs none. Bun's test discovery never
descends into dot-directories, so a `.test.ts` under `.studio/` is skipped in silence —
`bun test` reports the remaining files green and exits 0. A test placed there does not
fail, it disappears.

## Domains

A domain is the unit the whole pipeline is partitioned by: its own feeds, its own
keyword table, its own scoring guidance, its own divisor, its own rows and its own
counter. `SKYNET_DOMAIN` tells a sweep which one it is running; unset means
`DEFAULT_DOMAIN`, and an unknown slug throws rather than falling back, because a typo
that silently swept into an unread domain would look exactly like a counter that
stopped moving.

Config lives in two places, and the split is forced rather than chosen:

- **`src/lib/domains/<slug>.ts`** — keyword weights, the optional `subject` list,
  `guidance`, `divisor`, label. One file per domain; `domains/index.ts` is the
  registry that lists them.
- **`.studio/inputs/<slug>.input.yaml`** — the feed list, and only the feed list. The
  `fetch` map stage fans out over `input.feeds`, and Studio reads YAML, not TypeScript.

Do not mirror the feed list into the domain module. Two copies that have to agree is
what STU-1191 already cost a sweep.

Adding a domain is: a module under `src/lib/domains/`, an entry in its `DOMAINS`
array, an input file named for the slug, and a `slug:seconds` pair in
`docker-compose.yml`'s `SKYNET_SCHEDULE` default. Nothing in `db.ts`, `dedupe.ts`,
`aggregate.ts` or the frontend needs touching — the scripts read `currentDomain()`
and the site reads the registry. The schedule is the one that is easy to forget and
silent when forgotten: `frontend` shipped without it and sat at `BASE` because
nothing ever swept it, which is why
[tests/docker/schedule-default.test.ts](tests/docker/schedule-default.test.ts) reads
the compose file and fails on a registered domain that is missing from it
(STU-1282).

### Routes

`/<slug>` is the counter, `src/app/[domaine]/page.tsx`, and `/` redirects to
`DEFAULT_DOMAIN` rather than being a second copy of it. A slug no module defines is a
404: an unknown domain rendering an empty gauge would publish 0, which is what a quiet
week looks like.

That route must stay `force-dynamic` and must **not** gain a `generateStaticParams`.
Adding one makes Next prerender each domain at build time, so the site serves the
counter as it stood when the image was built — and a frozen counter looks exactly like
a working one until someone reads the timestamp. `page.test.tsx` asserts the export.

A domain may carry an `embed` — one third-party panel drawn under the counter,
rendered by [DomainEmbed](src/components/DomainEmbed.tsx). `environment` carries
TheAIMeters' live totals: the gauge measures how loudly the press is reporting the
cost, the meters measure the cost itself, and neither derives from the other. It
is a field on the domain rather than a `slug === '...'` branch in the page for the
same reason the feed list and the divisor are — the page renders whatever domain
it is handed and nothing in it knows which. The frame is sandboxed to
`allow-scripts allow-same-origin`, which is what a stats widget needs and nothing
more: an embed cannot navigate the page it sits in, open a window or start a
download. Those two together are only dangerous on a same-origin frame, and this
is not one.

[DomainNav](src/components/DomainNav.tsx) is driven by `DOMAINS` and renders no domain
tabs below two domains, so the switcher stays out of the way until there is something to
switch to and needs no edit when there is. The AIID tab (below) is independent of that
count and always renders.

A slug is a published URL, so renaming one leaves the old path answering: `RETIRED_SLUGS`
in [next.config.ts](next.config.ts) maps it to the new one as a permanent redirect.
`ecologie` -> `environment` is the entry that exists, from the rename that put the tabs
in English. [next.config.test.ts](next.config.test.ts) holds the two ways that table goes
wrong — a retired slug that is *also* registered shadows a real counter, and one pointing
at a domain that does not exist redirects into a 404.

Renaming a slug is never only a redirect, because the slug is also the `domain`
column's value: the rows keep the old one, and since every read filters on the new one
they go **invisible** rather than wrong — no error, just a counter that has forgotten
its history. `renameRetiredDomains()` in [db.ts](src/lib/db.ts) moves them across all
four domain-keyed tables. It and `RETIRED_SLUGS` in `next.config.ts` are the two halves
of one rename and are edited together.

### The schedule

[docker/run-loop.sh](docker/run-loop.sh) is the only scheduler — no cron, no systemd
timer. `SKYNET_SCHEDULE` is `slug:seconds` pairs, and each domain keeps its next-due
timestamp under `/data/schedule` so a container bounce does not re-sweep everything at
once.

The domains sweep **in turn, in one container**, not one container each. That is a
deliberate trade: four concurrent sweeps would be four `claude` sessions sharing one
login through one read-write Claude config directory, refreshing the same token against each
other, and four scoring stages billing at the same moment. Taking turns gives that up
in exchange for losing process isolation, so both ways a domain could hold up another
are closed inside the loop instead — a failing sweep cannot stop it, and a hanging one
is bounded by `SWEEP_TIMEOUT`. Splitting into a service per domain means solving the
shared-credential problem first.

The loop refuses to start without `SKYNET_SCHEDULE` rather than defaulting to a slug:
a default in shell is a second copy of `DEFAULT_DOMAIN` that cannot be read from
TypeScript, and a stale one would sweep a domain nothing serves.
[tests/docker/run-loop.test.ts](tests/docker/run-loop.test.ts) drives the script with a
stub `studio` on PATH, so the cadence is provable without Docker or a paid run.

A failed sweep is only a log line, and nothing read it: scoring failed every sweep for
three days before anyone noticed (HOM-1808). So each **successful** sweep pings the
Healthchecks slug `skynet-<domain>` under `SKYNET_HC_PING_URL`, and a failure pings
nothing. Pinging `/fail` instead would page on the one flaky sweep this loop is built to
shrug off; a missing success page only on a run of them. The ping goes through
`bun -e` because the image has no curl, and a ping that fails is logged and dropped.

### Deploying, and why the server pulls

CI does not connect to the server; the server fetches from GitHub. A push-based deploy
needs sshd reachable from GitHub's runners or a tunnel credential living in a GitHub
secret, and neither is worth buying a five-minute-shorter deploy with on a homelab box.

The two halves are `ci.yml`'s `green` job and
[docker/deploy-watcher.sh](docker/deploy-watcher.sh). The job force-moves a `green`
branch to the SHA it just tested, on a push to `main` that passed `check`. `green` is
therefore main's history minus the untested commits, which is what lets the watcher
fast-forward to it **blind** — no API call, no token, and no JSON for a parse bug to
read a red run as green. Deploying `main` directly stays available as `make deploy`,
because a human asking for an untested commit is a different act from the loop doing it.

Every failure path in the watcher returns 0 and costs one poll, the same shape as
`run-loop.sh` — it is the only thing keeping the server current, so nothing may take it
down. Three of those paths are deliberate rather than defensive:

- It merges `--ff-only` and **never resets**. A checkout that has diverged is someone
  debugging on the server, and a reset would delete that silently.
- A failed build is **not recorded**, so the next pass retries the same commit. Writing
  the SHA before the build succeeded would leave the old image serving while the state
  file claimed the server was current. The merge has already happened by then, so the
  SHA is kept in `pending`, or the next pass would take it for the `make deploy` case
  below.
- A commit already in the checkout (a `make deploy` got there first) *is* recorded
  without a rebuild, so the log does not repeat every five minutes.

A commit that changes the watcher itself is merged, kept in `pending`, and then built by
the new version: the script `exec`s itself, because a running shell keeps the functions
it parsed at startup.

**It holds off while a sweep is running.** `docker compose up` recreates the `pipeline`
container, and a scoring stage that gets SIGTERM has already been billed for tokens it
will never write. `run-loop.sh` stamps `$STATE/sweeping` with the epoch at sweep start
and clears it after — and clears it *at startup* too, because a container killed
mid-sweep leaves the stamp behind and nothing inside a stopped container can remove it.
The watcher reads the stamp through `docker compose exec` (the volume is root-owned on
the host) and ignores one older than `SWEEP_LOCK_MAX_AGE`, so a marker nothing cleared
defers one deploy rather than every deploy from then on.

systemd runs the watcher, not compose — [docker/skynet-deploy.service](docker/skynet-deploy.service)
is the template `make install-watcher` fills in. A compose service would be running
`docker compose up -d --build` over its own project and would get SIGTERM in the middle
of the command doing it.

### Picking a domain's keywords

Both tables were picked by measuring, and the écologie one is why the method is
written down: the words that first suggest themselves are the worst ones.

A keyword earns its place by marking a *story*, not a *subject*. "zero-day" appears
in cybersecurity writing when something happened; "emissions" appears in climate
writing always. A list built from the second kind scored 66% of a 70-article sample
and pinned the gauge at 100 on every divisor — so `emissions`, `data center`,
`fossil fuel` and `cooling` are deliberately absent from
[environment.ts](src/lib/domains/environment.ts), and
[its test](src/lib/domains/environment.test.ts) fails if one comes back.

Repeat the probe before adding a domain or a feed: fetch the candidates, hydrate them
the way `dedupe` does, run `matchedKeywords` over the result and read the per-keyword
hit counts. A keyword firing on 40%+ of articles is measuring the beat. A keyword
firing zero times is dead weight, and a table of those is a counter stuck at its
floor.

`bun run probe` ([scripts/keyword-probe.ts](scripts/keyword-probe.ts)) is that probe
over the **stored** corpus, which is where it belongs once a domain is sweeping: the
rows are already hydrated the way `dedupe` hydrates them, so the measurement needs no
egress and re-reads the same text the scorer saw. The counting is a pure function in
[keyword-probe.ts](src/lib/keyword-probe.ts) rather than in the script, for the reason
the counter formula is not in `aggregate.ts` — the script needs a database and the
proof does not. Terms passed as arguments are measured beside the table without being
in it, so a proposed entry is a number before it is a commit; `rescues` is the column
that decides one, since a term landing only on articles that already score adds weight
rather than reach. Reaching for live feeds is still the right probe for a domain or a
feed that does not exist yet — there is no stored corpus to read for either — and
`bun run probe:live` ([scripts/live-probe.ts](scripts/live-probe.ts)) is that probe:
same counting, plus `sourceSignal()` for the concentration check `smarthome` failed
on its first pass. Its behaviour is settled by
[tests/studio/live-probe.test.ts](tests/studio/live-probe.test.ts) against a local
server; its numbers need egress, so apollon.

The probe is provable on any host and `host:apollon` to *run*: the corpus it wants
exists only on the host, so the script's behaviour is settled by
[tests/studio/keyword-probe.test.ts](tests/studio/keyword-probe.test.ts) against a
scratch database, and its numbers are settled by apollon.

**The table can have a hole no keyword in it names.** A probe reads the entries it is
given; it cannot report a story shape the vocabulary never had. `cybersecurite`'s four
heaviest entries all name a system losing control of itself, and nothing in it names
the cost of offensive capability falling — a team chaining a heap overflow to an SSO
flaw in 72 hours with a model doing the weaponising scores as an ordinary RCE story.
[scripts/candidates/ai-uplift.txt](scripts/candidates/ai-uplift.txt) is that hypothesis
as a candidate list, unmeasured, to be run through the probe rather than adopted: the
trap waiting for half of it is STU-1219's, where on a beat that is entirely about AI a
term like `ai-generated` carries subject matter and no severity at all.

The same shape outside security has no table at all: software that took a team years
reproduced by one person and a model in weeks — a solo developer's clean-room rewrites
of seven Adobe apps is the case that raised it. No domain scores that, and it is a
candidate for a sixth rather than entries in an existing one.
[scripts/candidates/capability-compression.txt](scripts/candidates/capability-compression.txt)
carries the vocabulary and the kill criteria, `capability-compression.feeds` the
unmeasured feed list; nothing becomes a domain until `probe:live` has run over both.

### A domain can carry more than one language

`environment` does, since Radio-Canada's fils environnement and techno were added
(STU-1292). Nothing in the pipeline is language-aware — the matcher, the gate and
the validator all run the same way — so a second language is entirely a matter of
what the two lists carry, plus the two normalisation rules the section below
records: accents fold, and a capitalised subject term is matched case-sensitively.

The French keyword entries are **mirrors at the same weight**, not a separately
measured table: the same story is the same score whichever language reported it,
and `environment.test.ts` asserts each pair. Only terms with an exact equivalent
are there. `ratepayer` has no clean Québécois counterpart and `grid strain` no
settled phrase, so both are simply missing on the French side rather than guessed
at — a hole is cheaper than a word that has not been measured, which is the whole
lesson of STU-1218. `délestage` is the one entry to check first when the probe
runs: Québec press uses it for hospital scheduling far more than for the grid,
and it only stays defensible because the subject gate runs before it.

### The subject gate: what a counter is about, not what goes wrong in it

A keyword table measures **severity**, and it can only do that inside a subject it
is allowed to assume. `cybersecurite`'s feeds are all incident press, so every
article reaching the table is already on its beat and severity is the only open
question. `environment` is not built that way: four of its six feeds are general
climate press, and its table names quantities in the physical world — `aquifer`,
`ratepayer`, `energy demand`, `gas turbine` — which those feeds say constantly
about things that have nothing to do with computing. Measured on the reported
cases: an oil spill reaching an aquifer scored **23**, and farms going under on
fuel prices scored **20**, on a counter whose tagline is what AI compute takes
(STU-1291). Both are real stories. No weight separates them from the beat, because
in both the keyword is doing exactly the job it was picked for.

So a domain may declare `subject`, a list of terms naming what the counter is
about. An article containing none of them has no keywords available to it and
scores nothing, whatever else its text holds.

**The subject list wants the opposite property from the keyword table**, which is
why it is a second list rather than more entries in the first. STU-1218 threw
`data center` out of `environment`'s keyword table for appearing in nearly every
article on the beat; that is precisely what makes it the best possible subject
term. A term that fires on 40%+ of on-topic articles is dead weight as severity
and ideal as topicality. Read the same measurement twice, for the two purposes.

`mentionsSubject()` matches **whole tokens**, unlike `matchedKeywords()`'s
substring scan — the list carries short words that live inside unrelated long
ones, and `ai` as a substring matches aircraft, said, available and rain. The cost
is inflections: a subject list spells its plurals out (`data center` *and* `data
centers`), and `keywords.test.ts` holds that cost as a test rather than leaving it
to be discovered on a sweep.

**A subject term carrying a capital is matched case-sensitively**, and `AI` is the
term the rule exists for. French elides — *j'ai*, *n'ai*, *qu'ai* — and
normalisation flattens every one of those to the token `ai`, so a case-insensitive
`ai` opens the gate on any article carrying a first-person quote, which is most
reporting. Adding Radio-Canada's fils had the gate running exactly backwards: a
déversement passed on "j'ai vu", and a story about *l'IA* and *les centres de
données* failed (STU-1292). Nothing but the capitals separates the acronym from
the verb. The residual cost is an ALL-CAPS headline, where "J'AI" reads as the
acronym — bounded, because the gate reads 4000 characters of body prose and a
headline is a few tokens of it.

Normalisation also **folds accents** rather than dropping them. They used to fall
through the punctuation class, so "demande énergétique" became "demande nerg
tique" — which worked only because both sides of a comparison were mangled
identically, and stopped working the moment a French feed spelled a word
unaccented in the headline and accented in the body. Write French terms
unaccented; an accented article still reaches them.

**The half that answers "is this about AI?" is shared.** `AI_SUBJECT` in
[ai-subject.ts](src/lib/domains/ai-subject.ts) carries it once, and both gated
domains spread it into their own list rather than copying it: two lists answering
literally the same question are two rules that have to agree, and a lab added to one
and not the other makes the same article on-subject on one counter and invisible on
the other — silently, the way the duplicated feed table failed in STU-1191. What a
domain does *not* share is the rest of its gate. `environment` extends the shared
list with the physical plant — `data center`, `gpu`, `training run` — because a
buildout story can name the campus and never the technology. `ai-business`
deliberately does not extend it at all: the same terms would pass every data-centre
REIT on the funding wire, which is a real story on the wrong beat. The same term is
load-bearing for one counter and a hole in the other, which is the "read the
measurement twice, for the two purposes" rule applied to the gate itself.

The gate runs in two places, from one definition in
[keywords.ts](src/lib/keywords.ts):

- **When the article is scored.** `dedupe` builds `candidate_keywords` through
  `candidateKeywords()`, so an off-subject article reaches the scorer with an empty
  list and rule 6 makes it a 0 nothing had to reason about — the stage that costs
  tokens is the one that stops seeing those articles. `validate-scores` recomputes
  the same gate from the domain module, so a score claimed on an off-subject
  article is rejected as not present.
- **When the counter is read.** `scoredHistory()` in [db.ts](src/lib/db.ts) is the
  one query behind `aggregate`, `readBalance`, `readCounterTrend` and
  `calibrate`, and `readSnapshot` filters the signal log the same way. This is
  there for the reason `counterHistory` recomputes rather than storing a daily
  snapshot: the gate is a pure function of text the row already carries, so
  correcting the list corrects every past reading at once. Gating only at scoring
  time would have left those oil spills in the counter for the whole
  `HORIZON_DAYS` after the fix that names them — and would bake each revision of
  the list into a month of history.

A domain with no `subject` pays nothing: `scoredHistory` takes the query it always
took and never reads a summary it does not need.

**What the gate costs.** A story genuinely about the AI buildout that never names
it — "regulators approve three gas turbines for a load the utility would not
identify" — is held back, and nothing downstream recovers it.
`environment.test.ts` holds that case so the trade stays visible. It is the right
trade only while the alternative is counting every oil spill; a subject list that
starts costing real stories is a list to widen, not a mechanism to remove.

**`environment`'s list is reasoned, not measured.** The keyword table was picked
by running the probe in "Picking a domain's keywords" over 70 hydrated articles;
the subject list was not, because the sandbox the fix was written in has no egress
to the feeds. Run that probe when live feeds are reachable — `calibrate` reports
what fraction of the stored corpus the gate holds back, and `divisor: 8` (STU-1275)
is already picked from the **gated** score per day, so widening this list moves
severity weighting, not the counter's overall scale.

### The one table that was reasoned instead of measured

`ai-business` (STU-1293) is the exception to "Picking a domain's keywords", and it is
marked as one in its own module so nothing downstream mistakes it for a measured
table. The probe needs live feeds; the sandbox it was written in had no egress to
them, the same constraint that shipped `environment`'s subject list and
Radio-Canada's fils unverified. So its weights and its subject gate are a first
pass; run the probe over a week of stored rows before trusting them. Its divisor
has since been measured (STU-2357, below).

Three things about it are decisions rather than guesses, and are worth not
re-litigating:

- **It reads as risk.** The other two domains that failed as risk failed because
  their beat publishes no events (STU-1217, STU-1219). Business press has the
  opposite problem — it publishes almost nothing *but* events, so the work is
  keeping the beat's own vocabulary (`startup`, `investor`, `billion`, `funding`)
  out of a table full of transactions. Money concentrating behind AI is what this
  site was built to watch getting louder, so rule 2 points one way: the pile
  growing scores, the market re-pricing it does not. A down round, a write-down, a
  deal called off and layoffs at a lab are all the correction, not more of the thing.
- **`valuation` cannot be a keyword.** The matcher scans by substring and
  *evaluation* contains it — on a beat where half the corpus is about model evals,
  that is not a rare collision but most of the sample. `valued at` says the same
  thing and is unreachable from "evaluated". This is the `vulnerabilit` lesson
  (STU-1223) from the other side: substring matching reaches inflections for free
  and reaches unrelated words for free too.
- **`ipo` is a known hazard, kept on purpose.** Three letters, no word boundaries,
  and "tripod" contains it — [its test](src/lib/domains/ai-business.test.ts) asserts
  that it does, so the cost is written down rather than discovered. It stays because
  the headline form is what funding coverage uses and none of the colliding words
  belong to this beat. It is the first entry to check when the probe runs, the way
  `délestage` is in `environment`.

The divisor started as an unmeasured /64, biased high so a wrong guess would fail
quiet rather than peg at 100 (STU-1171). `bun run calibrate` over 30 days of stored
history (STU-2357) measured 34.1 points a day, about a sixth of the 200 the guess
assumed, so /64 read 17 on an ordinary week, barely above BASE. It is now
`divisor: 12`: 39 on an ordinary week, 64 on a doubled one and 79 on a tripled one,
the same shape as `cybersecurite`.

### Polarity: not every counter reads the same way

A domain carries `polarity: 'risk' | 'progress'`. It changes nothing in the counter
formula — the same signal, decay and divisor produce the number either way — it only
says which direction is bad news. `statusLine(counter, polarity)` picks the band
vocabulary (`STALLED` … `GROUND GAINED` instead of `NOMINAL` … `CONTAINMENT
DEGRADED`), the domain's `question` replaces the hardcoded Singularity line, and
`.polarity-progress` on the page wrapper remaps `--color-signal` from red to green —
every component that draws with `var(--color-signal)` follows without knowing which
kind of counter it is inside (STU-1279).

This exists because two of the four domains this project set out to build had no risk
signal at all. STU-1219 and STU-1217 measured design and domotique from opposite
directions and found the same shape: real harm, never published as news. What *is*
published, weekly, is the good news — a capability landing in every browser, a device
gaining local control. `frontend` is the first domain that ships on this: three risk
framings for design failed (see below); read as progress, the same beat scores.

**The two effects are polarity's, too.** `.glitch` is a risk counter's fault — an RGB
split and a clip-path tear, corruption. `.glow` is a progress counter's — a single
soft bloom (scale + `text-shadow` glow, no split, no clip), arrival rather than a
fault. Same trigger, same beat (`CounterHero`'s one random timer drives both), and the
hold duration follows whichever is active — `.glow`'s 900ms breath is a different
shape from `.glitch`'s 220ms snap, so the class is never yanked mid-animation.

Reach for `getAnimations()[0].pause(); anim.currentTime = <ms>` when checking either
effect in a browser — a screenshot taken on a guessed delay lands past the window,
paused-and-seeked does not.

### The hero line, and the slot the animation lands in

`CounterHero` draws each domain's `question` as one sentence with one animated
element: `{prefix} <glitch|glow>{subject}</glitch|glow>?`. The slot is **terminal by
construction**, so the sentence has to be written around it rather than the other way
round.

Every domain therefore shares the prefix `How close are we to` and differs only in
`subject`, which names **an arrival this domain can approach** — one capitalised noun,
`The X`. Two domains used to break that and the animation is what exposed both:
`environment` read "What is the machine drinking?", which glitched a verb while the
actual subject sat stranded in the prefix, and `ai-business` read "Who is funding The
Machine?" — an entity, and nothing is ever *close to* a machine. The subject also
carries no valence of its own, because `.polarity-progress` is what paints it red or
green; "The Singularity" is dreaded and "The Convergence" is wished for, and the
identical sentence carries both.

The word is picked against what the domain's table actually measures, not its vibe.
`cybersecurite` keeps `The Singularity` because its four heaviest keywords, `loss of
control`, `self-replicating`, `self-improving` and `shutdown resistance` (15/15/15/14),
are a deliberate tripwire: rare by nature, and loud when one fires. They are not what
moves the counter day to day. The 2026-09-20 probe (383 scored articles over 75.7 days)
found them at 2, 0, 1 and 0 hits; the movement came from `remote code execution` (10%
share, mean score 24.5), `privilege escalation`, `zero-day` and `vulnerabilit` (42%
share, 161 hits, the beat, which is why it sits at 5). The subject names what the
heaviest signal would mean, not what the average day reports. The weights stay as they
are because the divisor of 64 was measured against them on 2026-10-06; lowering the
tripwire would mean measuring it again (STU-1585). `ai-business` is `The Takeover` and
deliberately not `The Bubble`, which would name the pop the table does not score.
`environment` is `The Brownout` and deliberately not `The Drawdown`, a term Hawken's
*Drawdown* made mean the opposite in climate writing.

There is no site-wide Singularity gauge and there should not be one: summing or
subtracting counters across divisors is the error "The balance band" below exists to
refuse, and the band is a comparison rather than a level.

`tagline` sits under that line in a fixed `max-w-md` column and is capped at **58
characters**. `ai-business` and `environment` both ran to 68 and wrapped to a second
line holding one orphaned word. `text-balance` on that paragraph is the backstop, not
the licence — it splits a long tagline evenly, it does not stop the wrap.
[index.test.ts](src/lib/domains/index.test.ts) holds the prefix, the subject shape,
their uniqueness and that cap, because no per-domain test can see the registry.

### The balance band, and the trap it exists to avoid

Once domains point both ways, the site needs to say which side is winning — and the
obvious way to answer that is wrong. Cybersecurity reads 41.4, environment reads
17.0; that gap is mostly a statement about how many articles each feed set publishes
per day, not about which domain is worse. Summing the two counters, or subtracting
one from the other, would produce a number that moves confidently and describes
nothing. This is the same error as bounding a resource by a proxy that swings
fifty-fold — if the quantity is a comparison, the axis has to be one every term
actually shares (STU-1280).

The axis every domain shares is **itself**: how far today's counter sits from that
domain's own recent normal. `counterHistory()` in [counter.ts](src/lib/counter.ts)
recomputes what the counter genuinely read on each of the last `HISTORY_WINDOW_DAYS`
(14) days, reusing the exact same formula rather than approximating it — no new
table, no daily snapshot job, because `articles` and the pure formula already carry
enough to reconstruct any past reading. `normalizedDeviation()` in
[balance.ts](src/lib/balance.ts) then turns that trajectory into a z-score: `(today
- mean) / spread`, clamped to `[-1, 1]`.

**Why a z-score and not the raw gap from the mean.** `counterHistory` is `BASE +
signal/divisor`. A divisor cuts both the deviation *and* the domain's own day-to-day
spread by the same factor, so it cancels out of the ratio exactly — affine-invariant
by construction, which `balance.test.ts` asserts directly (scaling and shifting a
history leaves its deviation unchanged). A domain reading loud purely because its
divisor is small cannot swing the balance more than a quiet domain having an equally
unusual day; the two verification criteria the issue names — a small-divisor domain
not dominating, and a domain at its own average contributing nothing — are both this
one property.

`MIN_SPREAD` floors the denominator so a domain that has barely moved does not spike
off the smallest wobble, and `CLAMP_STD_DEVS` caps how far one domain's day can push
its own side, so no single loud week runs away with the shared line.

`balanceOf()` averages each side's clamped deviations and subtracts progress from
risk — average, not sum, so a fourth domain on one side dilutes rather than doubles
that side's pull. It returns `null`, not `0`, when either side has no domain: zero
would silently claim "evenly matched" about a state with no such evidence.
[`BalanceBand`](src/components/BalanceBand.tsx) renders nothing on `null`, the same
"nothing to compare yet" behaviour `DomainNav` already has below two domains.

The band reads the **whole registry** on every render, not the domain the page
happens to be showing — `readBalance()` in `db.ts` queries every domain in `DOMAINS`
and is called once in `[domaine]/page.tsx`, so `/frontend` and `/cybersecurite` print
the identical verdict. It draws with `--color-blood`/`--color-verdant` directly
rather than `--color-signal`, because it is the one place both polarities are shown
at once — remapping it would make it agree with whichever domain's page it happened
to render on, which is exactly the thing it exists to be independent of.

**A domain must be mature before it can be compared to itself.** Shipped without
this and caught it on the live site the same day (STU-1283): `environment`,
`frontend` and `smarthome` all clamped to the maximum deviation simultaneously,
which should be rare. Their `counterHistory` trajectories were mostly flat `BASE`
followed by one real point — not because those domains were quiet, but because
nothing had swept them yet, and the first real reading after an artificial flat
run always measures as a wild swing.

The obvious fix — require a domain's oldest article to be `BALANCE_MATURITY_DAYS`
(`HORIZON_DAYS + HISTORY_WINDOW_DAYS`, 44) old — is also wrong, and for a reason
worth remembering before reaching for `published_at` as an age proxy anywhere in
this codebase: a domain's first sweep can carry in a backlog of months-old items
(the same stranded-row carry STU-1206 built), so `published_at` says how old the
*news* is, not how long this pipeline has actually been watching for it. Checked
directly: on 2026-09-03, every domain's first `scored_at` was within the last
three days — `cybersecurite` included — despite three of the four having
`published_at` histories reaching back months.

`readBalance()` gates on `MIN(scored_at)` instead, the one field a backlog cannot
antedate because it is written at sweep time regardless of when the article was
published. On that date, **no domain in the registry passed the gate** — the
whole site was too young, `cybersecurite`'s two operational days included — so
the band correctly showed nothing rather than a confident, artifact-driven
verdict. That is the cost of the fix, not a bug in it: expect it to stay empty
for `BALANCE_MATURITY_DAYS` from each domain's actual first sweep, which is
longer than any divisor's own "provisional" warm-up.

### Direction, and why it is the scorer's call

A keyword names a thing going wrong, and an article can be about that thing being
fixed. "Reducing on-site water usage" and "the best protection yet against account
takeovers" both matched and both scored, which is the counter reading vocabulary
rather than direction (STU-1277).

The obvious deterministic fix — reject a match with a mitigation word just before it —
was measured against the live corpus and is **wrong**. Eight of 70 scored articles had
one within five words of a kept keyword, and only two were genuinely about a remedy. A
vulnerability that was silently mitigated was still a vulnerability; refusing to pay a
ransom is still a ransomware story. Suppressing on that signal would have cost six real
incidents to catch two false ones — and those six are the stories the counter exists
for.

So direction is rule 2's job, named explicitly in the prompt and in each domain's
`guidance`. The discriminator is not the phrase but the article: *is it reporting the
problem, or the remedy?*

`mitigatedMatches()` in [keywords.ts](src/lib/keywords.ts) keeps the measurement
useful without acting on it — `validate-scores` emits a note listing kept keywords that
read as mitigated, so a wrong judgement shows up in the run log instead of being
silent. It reports and must never reject;
[mitigation.test.ts](src/lib/mitigation.test.ts) holds all eight measured cases,
including the six that must still score.

### Why domotique has no *risk* counter — and what it has instead

Measured on 2026-09-02 (STU-1217). The domain fails differently from the ones that
work: the incident vocabulary exists and matches fine, but no feed publishes
home-automation incidents.

Against smart-home-proper sources — the Home Assistant blog, an HN smart-home filter
and The Verge's smart home feed — vocabulary naming a device in a house going wrong
scored **0.0 per day**. Thirteen of fifteen such keywords were dead across 80
articles: `bricked`, `cloud shutdown`, `default credentials`, `always listening`,
`camera feed`, `no longer receive updates`, `end of life`, `recall`. That press is
product press. It reviews, announces and prices; it does not report incidents.

Widening to general security feeds does produce signal, and the signal is wrong. The
top scorers were SonicWall SMA 1000, Switchvox, Langflow and a WordPress backup
plugin — a second cybersecurity counter, which is the trap the issue names when it
warns off feeds that will score for the wrong reason.

The one feed carrying device-security vocabulary at volume is **CISA's ICS
advisories**: 17.5 score/day, 8 of 12 sampled articles scoring, on real device
findings. But they are *industrial* — Rockwell Automation, Mitsubishi CNC, embedded
radio modules. A counter built on them and labelled domotique would be an advisory
feed wearing a label about someone's house.

So no domain scores domotique as *risk*. What reopened it was the same mechanism that
reopened design: `smarthome` reads the identical subject as **progress** — a device
gaining local control rather than a device getting bricked. Measured 2026-09-03 across
five feeds (Home Assistant, The Verge's smart home feed, Zigbee2MQTT's GitHub
releases, SmartHomeScene, an HN filter): 34% score, and no source supplies more than
~40% of it. The first pass used three sources and was 70% one blog — the same
concentration this section already found for CISA — so the fix was breadth, the same
fix `environment`'s divisor needed.

Two keywords were cut after measuring, not before: `self-hosted` pulled in unrelated
HN stories once the feed query carried the bare word (a ticketing system, an ebook
library — nothing about a house), and `new integration` matched loosely on stories
that were not really about one. See [smarthome.ts](src/lib/domains/smarthome.ts) and
its measurement.

Two things found while measuring, worth not rediscovering: `staceyoniot.com/feed`
parses fine but its newest item is over three years old, and
`theverge.com/smart-home/rss/index.xml` 404s while
`theverge.com/rss/smart-home/index.xml` works.

Reddit is not the fix either. Measured 2026-09-03: 50 posts pulled from
r/homeautomation's RSS (`.rss` needs a browser `user-agent` — the default and the JSON
endpoint both get a login wall or a 403), same incident-vocabulary style scored **0 of
50 posts, 30 of 30 candidate keywords dead** — worse than the blog feeds above. The
subreddit's "hot" sort is DIY showcases and buying advice ("Yale Smart fingerprint
keypad any good?", "Bond Bridge device not reachable"), not incident reports, and
whatever incident signal a subreddit does carry lives in comment threads reacting to a
post, a shape this pipeline's paragraph-scraper can't reach regardless.

### Why design has no *risk* counter — and what it has instead

Measured on 2026-09-02 against 89 hydrated articles from eight live design and
frontend feeds — Smashing Magazine, CSS-Tricks, A List Apart, NN/g, UX Collective,
web.dev, Chrome Developers, and an HN filter (STU-1219).

A broad list scores the wrong things. Its top result was NN/g's *Artificial
Intelligence: Glossary* at 36 points, because a glossary page contains the whole
vocabulary by definition, and Chrome's *WebMCP origin trial* and *agent-ready
toolkit* announcements at 8 each. A tight list scores nothing: the displacement
vocabulary the domain would need — "replaces designers", "text to design", "prompt
to app", "without a designer" — fires **zero** times in 89 articles, leaving 2 hits,
one of which is that same glossary.

There is no setting in between, and that is not a tuning failure. In cybersecurity
"zero-day" appears in stories *about incidents* and rarely elsewhere, so its presence
carries severity. In design "ai-generated" and "agentic" appear in any story *about
the topic*, so their presence carries subject matter and nothing more. Keyword
weighting measures severity only where the vocabulary is incident vocabulary, and
design has no incident genre to supply one.

Redefining risk for the domain is the other fork, and it costs more than it looks.
Scoring on judgement rather than literal matches gives up the property that makes the
counter worth publishing — that `validate-scores` can recompute every score from a
closed table without asking a model. Scoring *velocity* instead of severity is
deterministic and would work, but it makes the same gauge mean "how dangerous" on one
route and "how fast is the ground moving" on another.

So no domain scores design as *risk*. What reopened it was not a better list but the
mechanism above: `frontend` is the same subject read as **progress** instead — a
capability landing everywhere, not a designer's mistake. Its table shares this
section's finding rather than contradicting it. `newly available`, `cross-browser`,
`widely available` all name an *event*, the same property "zero-day" has that
"ai-generated" never did; the difference is that a progress domain's events are the
platform doing well, not doing harm. See [frontend.ts](src/lib/domains/frontend.ts)
and its measurement, and Polarity above for the mechanism that let it ship.

### The keyword table

Each domain's table lives in its own module and the matcher in
[src/lib/keywords.ts](src/lib/keywords.ts) is handed one rather than importing a
global. The matcher flattens punctuation and matches on substring, so hyphen variants
and any inflection that only *adds* to the word land on the same keyword: `breaches`
finds `breach`, `zero-days` finds `zero-day`, `exfiltrated` finds `exfiltrate`.

An inflection that **changes the stem does not** — `vulnerabilities` does not contain
`vulnerability`, and that plural is the form security headlines use; three articles in
the 2026-09-01 corpus lost 15 points to it, one scoring 0 instead of 5 (STU-1223).
Where a keyword inflects that way its entry carries the stem, the way `misalign` and
`vulnerabilit` do, rather than a second entry for the plural — two entries for one word
pay twice on an article using both forms, which is what the no-keyword-is-a-substring-
of-another rule exists to stop. This is one demonstrated miss, not a licence to stem the
table: `autonomous` measured three false positives out of three, which is why the entry
is `autonomous agent`.

Word order is literal too, and deliberately left that way: `credentials leaked` does not
match "leaked credentials". That is a different mechanism from stemming and it produced
no miss in the corpus.

The scorer's prompt used to carry a **hand-maintained second copy** of the table. It
does not any more, and must not grow one back: the prompt is one static file shared by
every domain, so a copy there would be four tables to keep in step instead of one.
`dedupe` emits `keyword_weights` and `domain_guidance` in its output and the prompt
reads them from there. The validator still recomputes from the domain module and never
from that output, so a batch cannot be approved by trusting what it was handed.

Changing a keyword, a weight or a subject term means editing, in this order:

1. `src/lib/domains/<slug>.ts` — the only copy that decides anything
2. `README.md` — the published weights table, for the cybersecurity domain

A subject list is not a keyword table with the weights left off; the two want
opposite properties. See "The subject gate" above before adding to either.

## The AIID trend page

[/aiid](src/app/aiid/page.tsx) is not a domain. It has no gauge, no keyword table,
no divisor, no 0-100 range: it plots the [AI Incident Database](https://incidentdatabase.ai)'s
yearly count of reported AI incidents as a raw bar per year (STU-1399). The five
gauges are relative-anomaly detectors, calibrated against their own recent feed
history; a genuine multi-year structural trend does not show up on any of them,
however loud it gets, because the divisor always recalibrates back to the same
relative range.

`aiid_incidents` (`src/lib/db.ts`) is its own table, not domain-partitioned: one
instance total, keyed on AIID's own `incident_id`. Two ingestion mechanisms, both
outside the hourly `fetch`/`dedupe`/`score`/`aggregate` pattern, because there is
nothing to score here:

- **Backfill (one-time, by hand):** `scripts/aiid-backfill.ts`, run via
  `make backfill-aiid`. AIID publishes a weekly point-in-time snapshot at
  [incidentdatabase.ai/research/snapshots](https://incidentdatabase.ai/research/snapshots)
  as a `backup-<14-digit timestamp>.tar.bz2` archive; the timestamp sorts
  correctly as a plain string, so picking the newest link needs no date parsing.
  `mongodump_full_snapshot/incidents.csv` inside it carries the incident's own
  `date` field (not a report date), extracted with `tar -xjf <archive> -O
  <path>` rather than unpacking the whole 100+ MB archive (which also holds a
  full mongodump) to disk. Every row is upserted on `incident_id`, so a rerun
  refreshes AIID's own corrections rather than duplicating rows.
- **Sync (ongoing, weekly):** `scripts/aiid-sync.ts`, run by
  [docker/run-loop.sh](docker/run-loop.sh) on its own schedule
  (`AIID_SYNC_INTERVAL`, default 604800s), sharing that loop's existing
  due-file bookkeeping without going through `studio run`: it is a plain
  script, not a Studio pipeline stage. AIID's GraphQL API is origin-gated, so
  this reads their public RSS feed instead: one item per *report*, not per
  incident, and a single incident can gain several reports in one poll (three
  items citing the same incident were live in the feed while this was built).
  Each item's `<description>` ends with a citation like
  `(https://incidentdatabase.ai/cite/1684#7927)`; it's the incident id in that
  citation, not the RSS item itself, that decides whether a row is new.
  `extractCiteIncidentId()` and `yearlyIncidentCounts()` live in
  [src/lib/aiid.ts](src/lib/aiid.ts), pure and unit-tested, so the parsing and
  the year bucketing are provable without a network call.

**Two bugs only showed up running this against the real site, never in a unit
test.** The URL-matching regex passed a small fixture instantly but backtracked
quadratically over the real snapshots page's actual size, burning minutes of CPU
with nothing written to disk before it was caught. And `Bun.write(path,
response)`, handing `Bun.write` a fetch `Response` directly, hung indefinitely
against the real 111 MB archive on the Bun version this shipped on (1.3.14),
despite working against smaller bodies; buffering the response with
`await res.arrayBuffer()` first fixed it, and the same 111 MB file then writes in
under 4 seconds. Both are why `scripts/aiid-backfill.ts` and `scripts/aiid-sync.ts`
were run live against the real site, twice each for idempotency, rather than only
typechecked and unit-tested: this is exactly the class of bug a fixture cannot
catch, because a fixture is never as big or as real as the thing it stands in for.

**A newly-discovered incident is dated by the report that surfaced it, not
AIID's own incident date**: that field is unreachable from RSS without the
gated GraphQL API or a second page fetch per incident. This only affects
incidents first seen between sync runs; everything the backfill loads keeps
its exact date. The trailing holdback window below absorbs the difference, so
it never surfaces as a number the chart claims is exact.

**The trailing `AIID_HOLDBACK_DAYS` (183, roughly six months) are always excluded
from the chart**, the same shape as `HORIZON_DAYS` elsewhere in this codebase but
for the opposite reason: AIID backfills past years continuously as reports come
in, so the most recent stretch always reads artificially low while that backfill
is ongoing: not because incidents stopped, but because reporting on them hasn't
caught up yet. `yearlyIncidentCounts()` applies the cutoff on read, the same
reason `counterHistory` recomputes rather than storing a daily snapshot: a
correction to the window corrects every past reading at once.

[DomainNav](src/components/DomainNav.tsx) gets one fixed tab to `/aiid`, appended
after the registry-driven domain switcher rather than folded into it: this page
is not in `DOMAINS` and never will be, so nothing about it belongs in that
registry's iteration.

## The database

`data/skynet.db`, overridable with `SKYNET_DB`. `openDb()` in
[src/lib/db.ts](src/lib/db.ts) creates the schema on open.

Every table is keyed by `domain` first: `articles` and `unread_pages` on
`(domain, url)`, `feed_sweeps` on `(domain, source, swept_at)`, `counter` on `domain`
alone. Every read takes a domain and every write supplies one — a query that forgets it
pools four domains into one number.

`articles` is the full history and doubles as the dedupe index, but only its *scored*
rows: a URL with a score is never offered again, and a row left with `score IS NULL` is
the scorer's backlog. `dedupe` carries that backlog back into its own output ahead of
the fresh batch, oldest first, and the `MAX_PER_RUN` cap applies to the two together.
That is what keeps a row from sitting unscored forever once its feed item rolls off the
publisher's window — re-offering only what `fetch` pulled recovers a missed article for
a few days and then loses it. A stranded row is invisible to `readSnapshot()`, which
filters on `score IS NOT NULL`, and absent from the counter's decayed sum, so it costs
the number as well as the log. `counter` is one row per domain, recomputed from
`articles` on every run and never asserted by a stage. The frontend only calls
`readSnapshot(domain)`.

**A domain's first sweep can score articles the counter still ignores.** `dedupe`'s
backlog carries in whatever `fetch` returned, and an RSS feed with a monthly cadence
(a "Baseline digest") can hand back items from months back on the very first run —
[readSnapshot()](src/lib/db.ts) has no horizon filter, so the signal log shows them
with real scores. `aggregate.ts`'s history query does filter, on
`published_at >= now - HORIZON_DAYS`, so an article outside the last 30 days
contributes nothing to the counter however it scored.

Verified on `frontend`'s first-ever sweep (2026-09-03): four articles scored — 26, 38,
14 and 37 — all four published in April/May, all outside the horizon. Every article
published in the last 30 days scored 0. Signal was genuinely zero, so the counter
read exactly `BASE` and the STALLED band was correct — not a bug, and not specific to
a progress domain: cybersecurity has the same horizon-vs-log gap, just never visible
this starkly because its history built up sweep by sweep instead of arriving as one
multi-month backlog. Read the article log's dates before trusting "there are scored
articles but the counter hasn't moved" as a bug report.

The formula itself lives in [src/lib/counter.ts](src/lib/counter.ts), not in
`aggregate.ts`, so [scripts/calibrate.ts](scripts/calibrate.ts) and the tests can reach
it without running a stage. The decay is `0.5 ** (age / HALF_LIFE_DAYS)` — it used to be
`Math.exp(-age / HALF_LIFE_DAYS)`, which is an e-folding time that halves at 4.85 days,
so the constant decayed risk 44% faster than its own name and both docs claimed
(STU-1211). Changing the constants means editing that file and re-running
`bun run calibrate` against a real corpus, never guessing.

Calibrate against the harness's **steady-state** grid, not its stored-corpus grid. A
database whose history came out of RSS windows is half-empty for weeks — the windows
run from two days (hnrss) to two months (Krebs), so most days inside the horizon hold
only the sparse tail of the slow feeds. The stored corpus read 26 on 2026-09-01 where
the steady state reads 41, and `DIVISOR` picked off the first number is 2x too small.
The projection measures each feed over its own window and sums them, which is why
`calibrate` prints a per-feed rate rather than one articles/day for the corpus
(STU-1171).

**A divisor its feed set has outgrown flags itself.** Nothing re-checked that number
when the feed list moved, and the only thing that ever caught it was a human reading
the published gauge: `cybersecurite` went to six feeds on 2026-09-11 against a divisor
picked for three, and the site read 94.6 within a day. `divisorSaturation()` in
[calibration.ts](src/lib/calibration.ts) is that check — it groups a domain's scored
history by source the way `calibrate` does, projects the measured rate to steady state
at the domain's live divisor, and the page prints `DIVISOR /n SATURATED` beside the
sweep stamp. It recomputes on read, the way `counterHistory` and `readBalance` do: no
cron, no table, no stored verdict. A calendar recheck would be the wrong shape anyway —
re-running `calibrate` weekly conflates "the feed set changed" with "the news got
louder", and only the first should ever move a divisor.

**What it flags changed with STU-1270's soft knee (STU-1402).** The check used to
compare an unclamped straight line to the literal ceiling of 100 — a wall `counterFrom`
no longer has above `HEADROOM_KNEE`, where it asymptotes instead. So it now compares a
busy (`BUSY_MULTIPLE`, 2x steady) and a crisis (`CRISIS_MULTIPLE`, 3x steady) week
through the real formula and flags when the two have compressed to within
`MIN_HEADROOM` (8) points of each other — "still has somewhere to go" against a curve
that never quite reaches 100 means the gap between two plausible futures, not the
distance to a wall. Below `HEADROOM_KNEE` the gate is skipped outright: on the straight
line that gap tracks how quiet a domain is, not how saturated its divisor is, and a
mature-but-quiet domain (`frontend`, `smarthome`) can land under `MIN_HEADROOM` on a
small divisor with plenty of ceiling left — the same false positive STU-1217 and
STU-1219 already rejected, reached from a different direction.

Three more things about it are deliberate. It **flags one direction only**: a mature
domain sitting near `BASE` is the correct reading for `frontend` and `smarthome`. It
**waits for every contributing source to be mature** (`SOURCE_MATURITY_DAYS`, 14, the
bar the input files already use in prose), because a feed added on Tuesday has no rate
yet — "not enough data" is not "fine", and the page can usefully say neither, so it
says nothing. And its bar is **looser than `calibrate`'s own**: that script calls a
divisor defensible only when a *tripled* week still has somewhere to go, while this
fires unattended on a public page, so a human's judgement gets more room than an
automated warning does.

Maturity is measured on `published_at` here, which is not the trap STU-1283 names. That
question was how long this pipeline has been watching, which a first sweep's backlog can
antedate — hence `scored_at` in `readBalance` and `readCounterTrend`. This question is
how deep the sample a rate was divided by is, and the rows' own publication span *is*
that sample, which is the whole reason `calibrate` measures per feed rather than per
corpus. A source that has published nothing yet is invisible rather than immature: it
contributes no score either, so it can only make the check quieter.

`feed_sweeps` is **one row per source per sweep** — the fetch outcome and the number of
linked pages `dedupe` could not read — and it is where a feed that stops contributing
becomes visible; nothing else in the run reports one, since `fetch-feed.ts` deliberately
does not throw. It replaced a `feed_health` table holding one row per source, because a
feed that fails 23 hours out of 24 never holds a day-old failure and so was invisible to
anything that only knew the current state (STU-1207). `readFeedErrors()` derives both
shapes from it: the length of the trailing run of failures, and the failure ratio over
the last 24 hours.

A sweep where **no source could be reached** is charged to the host, not to the
publishers. `hostOutageSweeps()` strikes those sweeps from every feed's record before
any counting, and `readHostOutage()` reports the outage on its own — otherwise each
feed independently accumulates the ratio that names it on a public page. Ten of
cybersecurite's eighteen sweeps looked like that on 2026-09-03 while apollon had no
resolver, and the site listed four healthy publishers as flapping (STU-1278).

Two guards keep that from swallowing real faults. It takes **two** sources, since with
one feed "all of them failed" is only "the feed failed". And an error carrying an HTTP
status is proof the host resolved the name and completed the connection, so a sweep
holding one is never an outage however many feeds failed — `fetch-feed.ts` writes
`<source> responded <status>` for exactly that case and the thrown message otherwise,
which is the whole vocabulary `reachedPublisher()` reads.

Rows are pruned past `SWEEP_RETENTION_DAYS`, and dropped outright for a source no longer
in the input list — deleting a feed while it fails is the likely reason to delete it
(STU-1198).

State goes in a new table, never a column on an old one: `CREATE TABLE IF NOT EXISTS`
reaches an existing database while `ADD COLUMN` would not. Retiring a table is the
mirror image — `openDb()` drops `feed_health` on open, which costs nothing because every
row of it was rewritten each sweep anyway.

`openDb()` carries two exceptions, and they are the same shape: rows that already
exist, whose only copy is the live volume, needing to be relabelled rather than
replaced. `renameRetiredDomains()` is the smaller — it moves a domain's rows when its
slug is renamed, guarded on the old slug still being present so it is one write once
rather than a write lock taken on every page render.

`migrateToDomains()` is the larger, and the reason it had to exist is worth knowing
before writing a third. Partitioning by domain does not add state; it labels
rows that already exist, and the only copy of those rows is the volume behind the live
counter. A new table would have left the old history unlabelled and every read joining
two shapes. It is guarded on `articles.domain` existing, so it runs once and is a no-op
on a fresh database, and [db.test.ts](src/lib/db.test.ts) seeds the exact pre-domain
schema to prove it. Reach for that pattern only when the rows to change are already
there and irreplaceable; otherwise the rule above still holds.

`openDb()` reads `SKYNET_DB` **per call**, not once at import. It used to capture it at
module load, which meant whichever file imported `db.ts` first decided the path for the
whole process — adding an unrelated import to a component moved another suite's database
onto `data/skynet.db`.

The file is gitignored. The history that matters — the one behind the live counter —
exists only on the host serving the site, never in a checkout.

## The desktop widget

[widgets/ubersicht/skynet-counter.jsx](widgets/ubersicht/skynet-counter.jsx) is a
single file loaded straight off disk by Übersicht — there is no bundler, so it
cannot import anything from `src/`. That constraint decides what it may copy.

The gauge geometry is copied out of [Gauge.tsx](src/components/Gauge.tsx), and that
is fine: it is a dial drawing, and a drift shows up as a wrong-looking needle rather
than a wrong number. Thresholds and scores are not fine, which is why
`/api/skynet/summary` serves `status` instead of letting the widget recompute it —
`statusLine` lives in [counter.ts](src/lib/counter.ts) rather than in `CounterHero`
so a server route can reach it, since that component is `'use client'`.

The summary routes are the ones that set `access-control-allow-origin`: a widget
fetches from a `file://` document and sends `Origin: null`. They exist at all
because `readSnapshot()` reads 40 articles and parses each one's keyword JSON, which
is the wrong shape for a caller polling on a timer for one number — hence
`readCounter()` beside it in [db.ts](src/lib/db.ts).

Every domain is reachable over HTTP, not only the default one (STU-1276):
`/api/skynet/<slug>` and `/api/skynet/<slug>/summary` take a slug, while
`/api/skynet` and `/api/skynet/summary` stay pinned to `DEFAULT_DOMAIN` because a
widget config and a bookmark point at them. All four are two payloads, written once
in [responses.ts](src/app/api/skynet/responses.ts) — a second copy of the summary
shape is a second place for the widget's contract to drift, which is the thing
serving `status` exists to prevent.

**`summary` is a slug no domain may take.** A static segment beats a dynamic sibling
in Next's router, so `/api/skynet/summary` resolves to the widget's route and a
domain registered under that name would be unreachable over the API while its page
rendered fine — the same shadow `next.config.test.ts` guards for retired slugs.
[The route test](src/app/api/skynet/[domaine]/route.test.ts) holds it.

## Looking at a page state before it ships

[scripts/seed.ts](scripts/seed.ts) writes a throwaway database holding one named
scenario, so a layout can be looked at without waiting for the live counter to
be in that state. `/// FEED FAULT` is why it exists: it shipped proven by
substring assertions on `renderToStaticMarkup` output, which say nothing about
the amber-on-panel contrast or how the row wraps at 390px, and the panel only
draws once a source has been failing for over a day (STU-1208). README has the
scenario table.

It **refuses an unset `SKYNET_DB`**, `data/skynet.db` and anything under `/data`.
That is not defensiveness: the default path *is* the live one, and the history
behind a published counter is gitignored, never backed up and exists only on the
volume serving it.

Nothing here is fetched or scored. Every row is synthesised from the domain's own
keyword table, its own subject list and its own feed file, so a table that changes
carries the fixtures with it and a domain added later needs no edit here. Three
things follow from that and are worth not rediscovering:

- **The counter is computed, never asserted.** It goes through `scoredHistory` and
  `normalizedSignal` — the call `aggregate` makes — so the gauge and the log are
  one state. A fixture that wrote a chosen number would draw a gauge its own
  article log does not explain, which is the class of bug it exists to expose.
- **A day's score budget is spent a row at a time and carried across days.** A
  domain whose cheapest keyword outweighs what it publishes in a day cannot spend
  its budget on the day it earns it; resetting the remainder read as whole weeks
  scoring nothing on `smarthome`, whose table starts at 10 and whose divisor is 4.
- **It seeds `TREND_WINDOW_DAYS + HORIZON_DAYS` back, on `scored_at`.** Less than
  that and the sparkline's early points see a horizon missing its own tail, and
  the balance band's maturity gate holds the domain back — the flat-run-then-jump
  artifact STU-1283 found on the live site, reproduced in a fixture.

## Where a Task Runs

An issue's `host:*` label names where it can be **both changed and verified**. Every
file here is writable from any host, so the label is decided by the proof, not the edit.

**No host label — `bun test` and `bun run typecheck` are the whole proof, on any host:**

- the keyword tables, the matcher and the score maths (`src/lib/domains/`,
  `src/lib/keywords.ts`)
- the schema, its domain migration and the per-domain reads (`src/lib/db.ts`)
- the validator (`.studio/scripts/validate-scores.ts`) — pure over fixtures
- the dedupe filter and the aggregation maths — both run against a throwaway file via
  `SKYNET_DB=/tmp/x.db`
- feed parsing (`.studio/scripts/rss.ts`) against saved XML
- the Next.js page, the components and `/api/skynet`
- the fixture seeder (`scripts/seed.ts`) — it writes a scratch file and every
  scenario is read back through `readSnapshot`, so what each one puts on the page is
  provable without a sweep. Whether the layout it produces *looks* right is the one
  thing no test settles, and looking at it is the whole reason it exists
- the desktop widget — `tests/widgets/` renders it with `renderToStaticMarkup` and
  asserts on the markup, so the bands, the needle geometry and the failure paths are
  provable without a Mac or Übersicht anywhere near it
- the sweep scheduler's *logic* — `tests/docker/run-loop.test.ts` runs
  `docker/run-loop.sh` against a stub `studio` on PATH, so cadence, failure isolation
  and restart behaviour need neither Docker nor a paid run
- the deploy watcher's *logic* — the same shape with stub `git` and `docker` on PATH
  (`tests/docker/deploy-watcher.test.ts`), so which commit it deploys, which it refuses
  and what it records are provable without a server. Whether systemd actually starts it
  on apollon is not.

**`host:apollon` — anything whose proof is a real `studio run`:**

- **the `claude` CLI session.** The `claude-code` provider spawns the CLI and rides
  whatever login it has on apollon. There is no API key to carry elsewhere.
- **live reads of the feeds.** A fixture proves the parser; it never proves what
  the publishers are actually emitting today.
- **accumulated history in `data/skynet.db`.** Anything that depends on weeks of scored
  articles — counter calibration, decay behaviour — cannot be shown against an empty
  file.
- the Dockerfile, the compose topology, systemd units and anything else whose proof is
  the container actually starting. The scheduler is the split worth noting: its logic is
  above, but "does the image still build and run this" is not.

Worked examples: STU-1170 (the validator never looks for keywords the scorer left out)
needs no host label — the fix is a pure script and a `bun test` settles it. STU-1171
(calibrate `BASE`, `HALF_LIFE_DAYS`, `DIVISOR`) is `host:apollon` — the constants are
editable anywhere, but the only proof is a real sweep over real scored history.

### Dependencies in a worktree

Every task runs in its own git worktree, and `node_modules/` is gitignored, so it exists
only in the checkout where `bun install` ran. In a fresh worktree it is absent, so
`bun test` dies on `Cannot find module 'bun:test'` and `bun run typecheck` on
`tsc: not found` — the two commands this section calls the whole proof report a missing
install, not a broken change. Either fixes it:

```bash
bun install                                     # install into the worktree, or
ln -s /path/to/skynet-counter/node_modules .    # borrow the main checkout's
```

`.gitignore` ignores `node_modules` **without a trailing slash**, so it covers that
symlink as well as a real directory. Git does not treat a symlink pointing at a directory
as a directory, so `node_modules/` would match nothing and `git add -A` would stage the
link — committing one machine's absolute path to `main`. Do not put the slash back.

Host-specific deployment notes for the live site live in the gitignored
`CLAUDE.local.md`, not here.
