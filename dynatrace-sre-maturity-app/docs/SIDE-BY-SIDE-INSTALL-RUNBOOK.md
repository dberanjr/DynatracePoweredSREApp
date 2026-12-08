# Runbook: Installing a Second Copy Next to an Existing One

Use this when a tenant already runs an older copy of the app (or its own workflows) and you must **add** this version
without changing anything that is already there. It covers deploying under a different app ID, adding the workflows without
touching existing ones, isolating the snapshot events in their own bucket, and removing it all again.

It builds on [NEW-TENANT-RUNBOOK.md](NEW-TENANT-RUNBOOK.md), which still holds the steps for the data (lookups, Settings,
service user). Only the steps that differ for a side-by-side install are here. Everything below uses `<context>` for the
dtctl context and `<tenant-url>` for the environment URL.

## What is isolated, and what is not

| Part | Isolated by | Shared with the existing install? |
|---|---|---|
| App | A different app ID (`APP_ID`) and name (`APP_NAME`) | No. Both apps appear in the launcher. |
| Workflows | Titles starting `DT-SRE APP:`; `--no-legacy` stops the deploy script matching older titles | No |
| Lookup tables | The fixed folder `/lookups/dtsrepoweredapp/` | Only if the existing install already uses that folder. Check first (step 1). |
| Snapshot events | Their own bucket `dtsrepoweredapp_snapshots`, pipeline and route | The bizevents **routing object** is tenant-wide: one entry is added, existing entries are kept. |

## 1. Look before you change anything

All read-only. Stop and rethink if any of these are not what you expect.

```bash
dtctl --context <context> get apps -o json            # is the app ID you plan to use already taken?
dtctl --context <context> get lookups -o json         # anything already under /lookups/dtsrepoweredapp/ ?
dtctl --context <context> query 'fetch dt.system.buckets | filter name == "dtsrepoweredapp_snapshots" | fields name'
```

- **App ID.** The default ID is `my.dynatrace.sre.maturity.app`. If an older copy of the app has that ID, deploying with it
  **upgrades that copy in place**. Choose a new ID, for example `my.dynatrace.sre.maturity.app.v2`.
- **Existing workflows.** The deploy script matches by title, and also by the older titles listed in `LEGACY_TITLES`. A tenant
  that ran an earlier copy may have workflows with those older titles: without `--no-legacy` they would be **renamed and
  updated**. Always run the workflow deploy with `--dry-run --no-legacy` first and read the list: every line must say `create`.
- **Routing.** List the bizevents routes and check that none is a catch-all that would match first. Ours matches only
  `event.type == "workflow.summary.sre_maturity"`.

  ```bash
  dtctl --context <context> get settings --schema builtin:openpipeline.bizevents.routing --scope environment -o json
  ```

- **Find out what the existing app reads.** If you need to know which lookup table it uses as its catalog source, Grail records
  the queries it ran:

  ```
  fetch dt.system.events, from:now()-7d, scanLimitGBytes:20
  | filter event.kind == "QUERY_EXECUTION_EVENT" and client.application_context == "<existing app id>"
  | filter contains(toString(query_string), "/lookups/")
  | limit 5
  | fields q = toString(query_string)
  ```

## 2. Snapshot bucket, pipeline and route

Needs a user with `storage:bucket-definitions:write` and settings write access for the OpenPipeline bizevents schemas.

```bash
node scripts/setup-snapshot-bucket.mjs --context <context> --dry-run    # shows what it will create
node scripts/setup-snapshot-bucket.mjs --context <context>
```

It creates the bucket `dtsrepoweredapp_snapshots`, the pipeline "DT-SRE APP snapshots" and one route, and skips each that
exists. Existing routing entries are kept.

## 3. Deploy the app under its own ID

`APP_ID` (default `my.dynatrace.sre.maturity.app`) and `APP_NAME` (default `DynatracePoweredSRE`) are read from the environment
by `app.config.ts`:

```bash
DT_ENVIRONMENT_URL=<tenant-url> \
APP_ID=my.dynatrace.sre.maturity.app.v2 \
APP_NAME="DynatracePoweredSRE v2" \
npm run deploy
```

Check that both apps are listed and the old one kept its version:

```bash
dtctl --context <context> get apps -o json
```

Then open the new app, go to **Settings** and save the customer's values (see step 5 of the new-tenant runbook). Settings are
stored in `/lookups/dtsrepoweredapp/config`; the workflows read the same table.

## 4. Deploy the workflows without activating them

The templates ship with active cron triggers. Deployed as they are, the workflows would run before the lookups and Settings
exist and fail on every run. Deploy copies with the schedules switched off, then switch them on at the end (step 7).

```bash
T=$(mktemp -d)
cp workflows/*.workflow-template.yaml "$T"/
sed -i '' 's/isActive: true/isActive: false/' "$T"/*.yaml          # macOS; on Linux use: sed -i 's/…/…/'

node scripts/deploy-workflows.mjs --context <context> --no-legacy --dir "$T" --dry-run   # every line must say "create"
node scripts/deploy-workflows.mjs --context <context> --no-legacy --dir "$T"
```

`--no-legacy` makes the script match only workflows with exactly the same title, so workflows deployed under an earlier title are
never updated.

## 5. Actor of the workflows

A workflow runs with the permissions of its **actor**. The deploy creates each workflow with you as owner and actor. Check
that all of them still have the actor you expect, and set it back if one changed (for example when someone edits the workflow in
the UI and picks another identity):

```bash
dtctl --context <context> get workflows -o json | python3 -c "
import sys,json
for w in json.load(sys.stdin)['result']:
    if w['title'].startswith('DT-SRE APP:'): print(w['actor'], w['title'][:70])"
```

Symptom of a wrong actor: a workflow fails with `NO_PERMISSIONS_FOR_TABULAR_FILE` on `/lookups/dtsrepoweredapp/config`, and the
message wrongly says "Open the SRE maturity app, go to Settings and Save". `dtctl apply` does not reset the actor on an update:
put `actor: <user-id>` and the workflow `id` at the top of the YAML you apply.

## 6. Run order

Run by hand, in this order, and check each before the next (`dtctl exec workflow <id> --wait`):

1. **Build /lookups/dtsrepoweredapp/cmdb**: everything else needs the catalog.
2. **Seed entity_severity**: a starter list of user-facing services (a guess from topology; replace it with the customer's list).
3. **Refresh critical_services**: reads the seed table.
4. **Refresh guardians, slo_dashboards, slo**: any order.
5. **Daily Maturity Snapshot**: last. Check the bucket afterwards.

The seed treats the tier values that **Settings marks as critical** as "top tier" (it falls back to `yes` when none is
critical). If it fails with "No user-facing services found for any top-tier application", check Settings → Tier values.

## 7. Check the first snapshot, then turn the schedules on

Events can take a minute to appear, and the count rises while they arrive. Query again until it stops changing:

```
fetch bizevents, from:now()-1h, bucket:{"dtsrepoweredapp_snapshots"}
| filter event.type == "workflow.summary.sre_maturity"
| summarize apps = count(), distinctApps = countDistinct(appId), last = max(timestamp)
```

Also check that nothing landed in the default bucket (`bucket:{"default_bizevents"}` should return 0 for this event type).

When it looks right, apply the original templates (schedules on) with the same `--no-legacy` flag and re-check the actors (step 5):

```bash
node scripts/deploy-workflows.mjs --context <context> --no-legacy
```

## 8. Remove everything again

Every item here was created by this runbook. **Do not delete workflows, lookups or settings that are not on the lists below.**

Order matters: stop the writers first.

1. **Workflows.** Delete the workflows titled `DT-SRE APP: …` by ID (list them as in step 5). To only pause, switch off their
   schedules instead.
2. **Route, then pipeline.** Remove the entry described "DT-SRE APP maturity snapshots" from the bizevents routing object, then
   delete the pipeline "DT-SRE APP snapshots". The routing object is shared by the whole tenant: read it, drop only that one
   entry, and apply the rest unchanged (keep a copy of the object first; compare entry counts before and after).
3. **Bucket (irreversible, deletes every snapshot).** `dtsrepoweredapp_snapshots`. dtctl refuses bucket deletion unless the
   context's safety level is `dangerously-unrestricted`; otherwise delete it in Storage management. Skip this to keep the history.
4. **Lookups.** Everything under `/lookups/dtsrepoweredapp/`: `config`, `cmdb`, `app_ids`, `inactive_apps`, `app_map`, `entity_severity`,
   `critical_services`, `guardians`, `slo_dashboards`, `slo`, and any `_backup` copies.

   ```bash
   dtctl --context <context> delete lu /lookups/dtsrepoweredapp/<name>
   ```

   **`--dry-run` is not honoured for lookups: the table is really deleted.** Do not use it.

5. **App.** `dtctl --context <context> delete app <the new app id>`. Then confirm in the launcher that it is gone.
6. **Verify the existing install is untouched:** the older app still has its version, its own workflows are all still listed with
   their original actors, and the bizevents routing object has the same number of entries as before step 2.

## Gotchas collected from the first side-by-side install

- **Same app ID upgrades in place.** Always set `APP_ID` for a second copy.
- **Legacy-title matching renames existing workflows.** Use `--no-legacy` and read the `--dry-run` output first.
- **Active schedules on first deploy.** Deploy with them off; turn them on after one successful manual run.
- **Actor drift.** A workflow edited in the UI can change its actor; the failure message is misleading (see step 5).
- **Events arrive late.** The first count after a snapshot is partial.
- **Catalog source.** Use the table the customer's existing app already reads; check it with step 1's query. Note how fresh it is.
- **The catalog only lists "live" applications** (a Smartscape node seen in the last 24 hours, plus signals, or an ID found in a log attribute), so the snapshot can
  hold applications that are not in the catalog. That is expected.
- **Applications with no services** get a row from the bulk queries because they add the catalog's applications to the services they
  start from; they score low rather than being missing.
- **Retired or inactive applications are left out** of the catalog and the scoring (`inactive_apps`, written by the catalog build).
  When upgrading a tenant, run the catalog build **before** the app or the snapshot workflow is deployed, or the leaderboard and
  snapshot queries fail on the missing `inactive_apps` table.
