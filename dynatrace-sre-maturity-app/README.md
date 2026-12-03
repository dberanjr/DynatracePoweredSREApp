# Getting Started with your Dynatrace App

This project was bootstrapped with Dynatrace App Toolkit.

It uses React in combination with TypeScript, to provide great developer experience.

## Available Scripts

In the project directory, you can run:

### `npm run start`

Runs the app in the development mode. A new browser window with your running app will be automatically opened.

Edit a component file in `ui` and save it. The page will reload when you make changes. You may also see any errors in the console.

### `npm run build`

Builds the app for production to the `dist` folder. It correctly bundles your app in production mode and optimizes the build for the best performance.

### `npm run deploy`

Builds the app and deploys it to the specified environment in `app.config.ts`.

### `npm run uninstall

Uninstalls the app from the specified environment in `app.config.ts`.

### `npm run generate:function`

Generates a new serverless function for your app in the `api` folder.

### `npm run update`

Updates @dynatrace-scoped packages to the latest version and applies automatic migrations.

### `npm run info`

Outputs the CLI and environment information.

### `npm run help`

Outputs help for the Dynatrace App Toolkit.

## Learn more

You can find more information on how to use all the features of the new Dynatrace Platform in [Dynatrace Developer](https://dt-url.net/developers).

To learn React, check out the [React documentation](https://reactjs.org/).

## Settings (Settings tab)

Customer-specific values are configured in the app and stored in the lookup `/lookups/dtsrepoweredapp/config`, so every user
and every workflow sees the same ones. The first Save creates the table and needs permission to write lookup tables
(`storage:files:write`); without it the page is read-only. Saving reloads the app.

- **Organization**: company name (defaults to `COMPANY_NAME` from `.env`) and an optional landing-page logo.
- **Application identifier**: the entity tag keys that carry an application's ID (one or several, comma separated; an
  entity tagged `<key>:<id>` for any of them belongs to application `<id>`), the cloud resource tag key, the longest ID,
  and a display label (default "Application ID").
- **Application catalog**: the lookup table **you** supply (one row per application, your own column names), and which of
  its columns fills each catalog field (ID, name, tier, status, director, owner, support group). **Detect columns** reads
  your table and suggests names. The "Build /lookups/dtsrepoweredapp/cmdb" workflow reads these settings, normalises your
  table into `/lookups/dtsrepoweredapp/cmdb`, and keeps only applications on a Smartscape node that also have data in Grail (tagged entities, logs, metrics or events),
  with a count per kind. The source table may have several identifier columns for one application: the first is the primary ID the application is listed under, the others are alternates that map to it (`/lookups/dtsrepoweredapp/app_ids`).

All other lookup tables are fixed at `/lookups/dtsrepoweredapp/<table>` with fixed columns (the ID column is always
`appId`), written by the workflows or the Lookups tab.

**Catalog display.** On the Application catalog card you can rename how each field is labelled in the app, hide a field by
leaving its column blank (for example Operational status if you don't track it), add up to six extra columns to the
profile banner, and define **Tier values** (what each value in your tier column means and which count as critical for the
leaderboard's enterprise score; e.g. `yes` = Top tier / critical, `no` = Standard).

**Workflows** are generated from the same query source (`npm run generate:workflows`) and are identical for every
customer: at run time they read the tag keys and the catalog source from the config table.

## Demo mode

The header's **Demo** toggle (or `?demo=1` / `?demo=0`) replaces every Grail query and app function with built-in sample
data (`ui/app/demo/`), so the app can be shown without a tenant. Saving lookups is blocked. The Readiness and Coverage
tabs have no sample data yet.

**Naming rule.** Dashboards, runbooks, burn-rate alerts and workflow titles are attributed to an application by name: its
ID must appear in the name as a whole word, anywhere, ignoring case (words are split on spaces and `_ - : / . , ( ) [ ] |`).
Not covered by settings: the `workflow.import.servicenow.appci` bizevent fallback.
