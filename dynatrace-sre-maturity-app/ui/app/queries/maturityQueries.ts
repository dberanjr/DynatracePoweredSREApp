// Shared DQL for resolving an application's application ID, plus the bulk maturity queries built on it.
//
// WHY ONE FILE WITH NO IMPORTS: the daily snapshot workflow embeds these exact queries. The
// workflow cannot import app code, so scripts/generate-snapshot-workflow.mjs loads this module
// directly with Node's built-in TypeScript type stripping (Node 24+). That only works if the file
// has no imports and uses erasable TypeScript only. Keeping the app and the workflow on one source
// removes the drift that previously left the deployed workflow on stale scoring logic.
//
// HOW AN APP_ID IS RESOLVED. The scorecards key everything on a 3-letter application ID. Two sources are
// combined (a union, so a tenant that already tags `${APP_ID}:<code>` keeps working):
//   1. An `${APP_ID}:<code>` entity tag, as the app has always read it.
//   2. An `Application:<Name>` entity tag, translated to a code through the app-managed lookup
//      /lookups/dtsrepoweredapp/app_map (columns app_name, applicationci; edited on the Lookups tab).
// The environment suffix is dropped before matching, so `Application:BillingPortal\:\:CRT`,
// `...\:\:SPT` and `...\:\:PRD` all resolve through one map row, `billingportal`.


// ── Settings (published by ui/app/settings/appSettings.ts, or by the workflow generator) ──
// APP_ID is the customer's application identifier field (entity tag key, DQL alias, ID column of app-managed
// lookups). LOAD.<table> is `load "<their path>"` plus a rename of their columns to the names used below.
// Lookup tables are at the fixed /lookups/dtsrepoweredapp/ location; the identifier defaults to appId.
type SreConfigShape = { appIdField: string; tagKeys: string[]; logAttrNames?: string[]; tagKeysRuntime: boolean; hasAltIds: boolean; cloudTagKey: string; idMaxLength: number; sloIdFromColumn: boolean; loads: Record<string, string>; paths: Record<string, string> };
const SRE_CONFIG = (globalThis as unknown as Record<string, SreConfigShape | undefined>)["__SRE_CONFIG__"];
if (!SRE_CONFIG) throw new Error("maturityQueries: settings were not published before this module loaded (import settings/appSettings first).");
export const APP_ID = SRE_CONFIG.appIdField;   // DQL alias of the resolved application ID: always "appId"
/** Entity tag keys that carry the application ID; any one of them identifies the application. */
export const TAG_KEYS = SRE_CONFIG.tagKeys;
const TAG_KEYS_RUNTIME = SRE_CONFIG.tagKeysRuntime;
/** Log attribute names that hold the application ID: the tag keys plus the optional extra names from Settings. */
const LOG_ATTRS: string[] = Array.from(new Set([...SRE_CONFIG.tagKeys, ...(SRE_CONFIG.logAttrNames ?? [])]));
const HAS_ALT_IDS = SRE_CONFIG.hasAltIds;
export const LOAD = SRE_CONFIG.loads;
export const CLOUD_TAG = SRE_CONFIG.cloudTagKey;
/**
 * CLOUD_TAG as a DQL field identifier, for `fieldsFlatten ..., fields:{...}` and the references after it. A tag key such as
 * `app.kubernetes.io/sfg-app-id` is not a valid bare identifier (DQL reads the `/` and `-` as arithmetic), so it needs backticks.
 * In the workflow templates the key is only known at run time: the placeholder is filled (and quoted if needed) by applyAppConfig.
 * Use CLOUD_TAG for the key inside strings (`tags = "key:value"`, the guardian tags JSON).
 */
export const CLOUD_FIELD = CLOUD_TAG === "__CLOUDTAGKEY__" ? "__CLOUDTAGFIELD__" : /^[A-Za-z_][A-Za-z0-9_]*$/.test(CLOUD_TAG) ? CLOUD_TAG : "`" + CLOUD_TAG + "`";
export const ID_MAX = SRE_CONFIG.idMaxLength;
/** DQL expression giving each /lookups/dtsrepoweredapp/slo row's application ID: its ID column when mapped, else the first 3 characters of the name. */
export const SLO_APP_ID_EXPR = SRE_CONFIG.sloIdFromColumn ? "lower(appId)" : "lower(substring(slo, from:0, to:3))";
export const SLO_ID_FROM_COLUMN = SRE_CONFIG.sloIdFromColumn;
export const LOOKUP_PATHS = SRE_CONFIG.paths;

export const APP_ID_MAP_PATH = LOOKUP_PATHS["appciMap"];

// ── Tag keys ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// The customer may carry the application ID under several tag keys. These helpers are the only places that turn the key
// list into DQL. When a workflow is generated the keys are not known yet, so the helpers leave a marker that the workflow
// expands at run time from /lookups/dtsrepoweredapp/config (applyAppConfig in scripts/workflow-scripts/_runtime-config.snippet.js).

/** DQL condition: some element of the tag array `arrayExpr` (e.g. `tags[]`) mentions one of the tag keys. */
export const tagKeyHit = (arrayExpr: string): string => {
  if (TAG_KEYS_RUNTIME) return `__TAGHIT__(${arrayExpr})`;
  const one = (k: string) => `matchesPhrase(${arrayExpr}, "*${k}*")`;
  return TAG_KEYS.length === 1 ? one(TAG_KEYS[0]) : `(${TAG_KEYS.map(one).join(" or ")})`;
};

// ── Alternate IDs ────────────────────────────────────────────────────────────────────────────────────────────────────
// When Settings list several identifier columns, an entity may be tagged with any of an application's IDs. The catalog
// workflow writes /lookups/dtsrepoweredapp/app_ids (alias_id -> appId, the primary), and these helpers map a tag-derived ID to the
// primary one, so everything an application owns is counted under it. With a single identifier column they add nothing.

/** DQL lines that replace the scalar ID in `field` by its primary ID when it is an alias (unchanged otherwise). */
export const canonicalAppIdLines = (field = APP_ID): string => `| lookup [
    ${LOAD.appIds}
  ], sourceField:${field}, lookupField:alias_id, fields:{canonPrimary = appId}
| fieldsAdd ${field} = coalesce(canonPrimary, ${field})
| fieldsRemove canonPrimary`;

/** canonicalAppIdLines when alternate IDs are configured, else nothing. A workflow decides at run time (marker). */
export const canonScalar = (field = APP_ID): string => (TAG_KEYS_RUNTIME ? `__CANON__(${field})` : HAS_ALT_IDS ? canonicalAppIdLines(field) : "");

const withCanon = (lines: string, field = APP_ID): string => [lines, canonScalar(field)].filter(Boolean).join("\n");

/**
 * `| expand appId` for the ID array that appIdFromEntityTags leaves, plus, with alternate IDs, the mapping to the primary ID and
 * one row per entity and application (an entity tagged with two IDs of the same application must count once). `entityId` is the
 * field that identifies the entity.
 */
export const expandAppId = (field = APP_ID, entityId = "id"): string =>
  TAG_KEYS_RUNTIME ? "__EXPAND_APPID__" : HAS_ALT_IDS ? `| expand ${field}\n${canonicalAppIdLines(field)}\n| dedup ${entityId}, ${field}` : `| expand ${field}`;

/** DQL lines adding `outField`, the lower-cased cloud-resource tag value mapped to its primary ID (a cloud tag may carry an alternate ID). */
export const cloudAppIdLines = (tagField: string, outField = "cloudApp"): string => [`| fieldsAdd ${outField} = lower(toString(${tagField}))`, canonScalar(outField)].filter(Boolean).join("\n");

/** DQL filter keeping the cloud resources whose tag value is the application `appIdExpr` (e.g. `lower("abc")`), or one of its alternate IDs. */
export const cloudTagIsApp = (tagField: string, appIdExpr: string): string =>
  HAS_ALT_IDS && !TAG_KEYS_RUNTIME
    ? `${cloudAppIdLines(tagField, "cloudApp")}\n| filter cloudApp == ${appIdExpr}\n| fieldsRemove cloudApp`
    : `| filter lower(toString(${tagField})) == ${appIdExpr}`;

// ── Finding DEPLOYMENT events for an application ────────────────────────────────────────────────────────────────────
// A CUSTOM_DEPLOYMENT event is tied to an application by the tags of the entity it was sent for (`entity_tags`, resolved with the
// same tag keys and application-name map as the entity checks). The older `application_ci` field still counts when an event has it.

/** DQL lines for a CUSTOM_DEPLOYMENT event row: `${APP_ID}` as an ARRAY of application IDs (entity tags plus application_ci). */
const deploymentIdArrayLines = (): string => `${appIdFromEntityTags({ tagsField: "entity_tags" })}
| fieldsAdd ${APP_ID} = arrayDistinct(arrayConcat(${APP_ID}, if(isNotNull(application_ci), array(lower(application_ci)), else: array())))`;

/** DQL lines: one row per deployment event and application (`${APP_ID}` a string; rows without an application are dropped). */
export const deploymentAppIdLines = (): string => `${deploymentIdArrayLines()}
| expand ${APP_ID}${canonNL(APP_ID)}
| filter isNotNull(${APP_ID})`;

/** DQL lines: keep only the deployment events of the application `appId` (a literal). */
export const deploymentsOfApp = (appId: string): string => `${deploymentAppIdLines()}
| filter ${APP_ID} == lower("${appId}")`;

// ── Finding LOG records for an application ───────────────────────────────────────────────────────────────────────────
// A log record is tied to an application in two ways, and a record counts when EITHER holds:
//  1. through an entity: the record carries dt.entity.host / dt.entity.cloud_application / dt.entity.service, and that entity
//     carries one of the tag keys (the same resolution as the entity checks). No log attribute has to exist.
//  2. through an attribute: the record has an attribute named like one of the tag keys (e.g. `primary_tags.apm`).
// Bulk (every application) reads all logs once and joins the small entity tables; one application first resolves its entity IDs
// (appEntityIdsQuery) and then filters the logs by them, which is far cheaper.

/** DQL condition: the record has an attribute named like one of the tag keys. */
export const recordAttrHit = (): string =>
  TAG_KEYS_RUNTIME ? "__LOGATTRHIT__" : LOG_ATTRS.map((k) => `isNotNull(\`${k}\`)`).join(" or ");

/** DQL expression: the lower-cased value of the first tag-key attribute the record has (null when none). */
export const recordAttrIdExpr = (): string =>
  TAG_KEYS_RUNTIME ? "__LOGATTRID__" : `lower(coalesce(${LOG_ATTRS.map((k) => `toString(\`${k}\`)`).join(", ")}))`;

/**
 * Logs of the last `hours`, sampled 1:1000, reduced to one row per distinct (entity, workload, service, attribute) combination
 * with its `logCount`, then resolved to `${APP_ID}` (an ARRAY of application IDs: the tags of those entities plus the attribute
 * value). `prefilter` drops records that carry no entity ID and no tag-key attribute. Callers finish with expand/summarize.
 */
const logsResolvedChain = (prefilter: boolean, hours = 2): string => {
  const ent = (fetchTable: string) => `[
    fetch ${fetchTable}
    ${appIdFromEntityTags()}
    | fields id, ${APP_ID}
  ]`;
  return `fetch logs, samplingRatio:1000, from:now()-${hours}h${
    prefilter
      ? `
| filter isNotNull(dt.entity.host) or isNotNull(dt.entity.cloud_application) or isNotNull(dt.entity.service) or (${recordAttrHit()})`
      : ""
  }
| fieldsAdd logAttrId = ${recordAttrIdExpr()}
| summarize logCount = count(), by:{logHost = dt.entity.host, logWorkload = dt.entity.cloud_application, logService = dt.entity.service, logAttrId}
| lookup ${ent("dt.entity.host")}, sourceField:logHost, lookupField:id, fields:{hostApp = ${APP_ID}}
| lookup ${ent("dt.entity.cloud_application")}, sourceField:logWorkload, lookupField:id, fields:{workloadApp = ${APP_ID}}
| lookup ${ent("dt.entity.service")}, sourceField:logService, lookupField:id, fields:{serviceApp = ${APP_ID}}
| fieldsAdd ${APP_ID} = arrayDistinct(arrayConcat(
    if(isNotNull(hostApp), hostApp, else: array()),
    if(isNotNull(workloadApp), workloadApp, else: array()),
    if(isNotNull(serviceApp), serviceApp, else: array()),
    if(isNotNull(logAttrId), array(logAttrId), else: array())))`;
};

/** One lookup: `logCount` per application over the last 2 hours of logs (sampled 1:1000), for ALL applications. */
export const logsLookupBulk = (): string => `| lookup [
    ${logsResolvedChain(true).replace(/\n/g, "\n    ")}
    | expand ${APP_ID}${canonNL(APP_ID)}
    | filter isNotNull(${APP_ID}) and stringLength(${APP_ID}) <= ${ID_MAX}
    | summarize logCount = sum(logCount), by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{logCount}`;

/** Sampled logs of the last 2 hours of ONE application (resolved the same way as the bulk lookup): one row, `total`. Self-contained (no entity IDs needed first). */
export const logsOfAppTotalQuery = (appId: string): string => `${logsResolvedChain(true)}
| expand ${APP_ID}${canonNL(APP_ID)}
| filter ${APP_ID} == lower("${appId}")
| summarize total = sum(logCount)`;

/** Sampled logs of the last 2 hours: `total`, and `ok` = those that resolve to an application (by entity tag or tag-key attribute). */
export const logsAttributionQuery = (): string => `${logsResolvedChain(false)}
| fieldsAdd resolved = arraySize(${APP_ID}) > 0
| summarize total = sum(logCount), ok = sum(if(resolved, logCount, else: 0))`;

/** The entity IDs (and alternate IDs) of ONE application, for filtering logs. Rows: kind (host|workload|service|alt), ids (array). */
export const appEntityIdsQuery = (appId: string): string => {
  const branch = (table: string, kind: string) => `fetch ${table}
    ${appIdFromEntityTags()}
    ${expandAppId()}
    | filter ${APP_ID} == lower("${appId}")
    | fields kind = "${kind}", id
    | limit 500`;
  return `${branch("dt.entity.host", "host")}
| append [
    ${branch("dt.entity.cloud_application", "workload")}
  ]
| append [
    ${branch("dt.entity.service", "service")}
  ]${
    HAS_ALT_IDS && !TAG_KEYS_RUNTIME
      ? `
| append [
    ${LOAD.appIds}
    | filter lower(${APP_ID}) == lower("${appId}")
    | fields kind = "alt", id = lower(alias_id)
    | limit 200
  ]`
      : ""
  }
| summarize ids = collectArray(id), by:{kind}`;
};

export interface AppEntityIds { host: string[]; workload: string[]; service: string[]; alts: string[] }
export const EMPTY_APP_ENTITY_IDS: AppEntityIds = { host: [], workload: [], service: [], alts: [] };

/** Turns the rows of appEntityIdsQuery into lists. */
export const parseAppEntityIds = (records: Record<string, unknown>[] | undefined | null): AppEntityIds => {
  const out: AppEntityIds = { host: [], workload: [], service: [], alts: [] };
  for (const r of records ?? []) {
    const ids = Array.isArray(r.ids) ? (r.ids as unknown[]).map(String) : [];
    if (r.kind === "host") out.host = ids;
    else if (r.kind === "workload") out.workload = ids;
    else if (r.kind === "service") out.service = ids;
    else if (r.kind === "alt") out.alts = ids;
  }
  return out;
};

/** DQL condition: the log record belongs to the application whose entity IDs are given (by entity or by attribute). */
export const logsOfAppCondition = (appId: string, ids: AppEntityIds): string => {
  const lit = (a: string[]) => `array(${a.map((x) => JSON.stringify(x)).join(", ")})`;
  const ownIds = [appId.toLowerCase(), ...ids.alts];
  const parts = [
    ids.host.length ? `in(dt.entity.host, ${lit(ids.host)})` : "",
    ids.workload.length ? `in(dt.entity.cloud_application, ${lit(ids.workload)})` : "",
    ids.service.length ? `in(dt.entity.service, ${lit(ids.service)})` : "",
    `((${recordAttrHit()}) and in(${recordAttrIdExpr()}, ${lit(ownIds)}))`,
  ].filter(Boolean);
  return parts.join("\n    or ");
};

/** One lookup: `logCount` for the single application `appId` (needs `${APP_ID}` on the row). */
export const logsLookupForApp = (appId: string, ids: AppEntityIds): string => `| lookup [
    fetch logs, samplingRatio:1000, from:now()-2h
    | filter ${logsOfAppCondition(appId, ids)}
    | summarize logCount = count()
    | fieldsAdd ${APP_ID} = lower("${appId}")
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{logCount}`;

/** A newline plus canonScalar(field), or "" when there is nothing to add: for appending to the end of a query line. */
export const canonNL = (field = APP_ID): string => {
  const c = canonScalar(field);
  return c ? "\n" + c : "";
};

/** DQL lines that put the application ID found under any tag key in `field` (an array of "key:value" tags) into `appId`. */
export const parseAppIdFromTags = (field = "tags"): string => {
  if (TAG_KEYS.length === 1) return withCanon(`| parse ${field}, "'${TAG_KEYS[0]}:' LD:appId"`, "appId");
  const names = TAG_KEYS.map((_, i) => `appIdTag${i}`);
  return withCanon(
    [
      ...TAG_KEYS.map((k, i) => `| parse ${field}, "'${k}:' LD:${names[i]}"`),
      `| fieldsAdd appId = coalesce(${names.join(", ")})`,
      `| fieldsRemove ${names.join(", ")}`,
    ].join("\n"),
    "appId"
  );
};

// DQL expression: the application name in the first `Application:<Name>[::<ENV>]` tag of an array
// field (`tags[]` on entities, `entity_tags[]` on problems), lower-cased, backslashes and the
// environment suffix removed. Null when there is no such tag. Shared by the resolver and the coverage
// report so "what counts as the application name" is defined once.
// `\\\\` in this template is the DQL string "\\", i.e. one backslash (Dynatrace stores the colons of a
// tag value escaped, so `Application:Gateway\:\:PRD` is stripped of backslashes before splitting).
export const applicationNameFromValue = (valueExpr: string): string =>
  `lower(arrayFirst(splitString(replaceString(${valueExpr}, "\\\\", ""), "::")))`;

export const applicationNameExpr = (tagsArray: string): string =>
  applicationNameFromValue(
    `arrayFirst(arrayRemoveNulls(iCollectArray(if(startsWith(lower(${tagsArray}[]), "application:"), substring(${tagsArray}[], from: 12)))))`
  );

// Looks up the application ID for an application name held in `nameField`, exposing it as `mappedField`.
const appIdMapLookup = (nameField = "appIdName", mappedField = "appIdMapped") => `| lookup [
    ${LOAD.appciMap}
    | fields app_name, ${APP_ID}
  ], sourceField:${nameField}, lookupField:app_name, fields:{${mappedField} = ${APP_ID}}`;

// Application names found in Application tags on `entityFetch` that resolve to NO application ID: they have no
// `${APP_ID}:` tag and no row in the map. These are the names to add on Lookups > application ID map.
// Uses the same name expression and map lookup as the resolver, so "unmapped" here means exactly
// "the scorecards cannot see this entity".
export const unmappedApplicationsQuery = (entityFetch: string): string => `${entityFetch}
| fieldsAdd appIdName = ${applicationNameExpr("tags")}
| fieldsAdd hasAppIdTag = arraySize(arrayRemoveNulls(iCollectArray(if(${tagKeyHit("tags[]")}, tags[])))) > 0
| filter isNotNull(appIdName) and not hasAppIdTag
${appIdMapLookup()}
| filter isNull(appIdMapped)
| summarize entities = count(), by:{appIdName}
| sort entities desc
| limit 500`;

// Every row of the map, for checking that each application ID it points at exists in the CMDB table.
export const APP_ID_MAP_ROWS_QUERY = `${LOAD.appciMap}
| fields app_name, ${APP_ID}
| limit 10000`;

// Drop-in replacement for the two `fieldsAdd ${APP_ID} = ...` statements that precede `| expand
// ${APP_ID}` on any entity fetch (dt.entity.*). Leaves `${APP_ID}` as an array of codes.
// Options rename the input array and the output so the macro can run where `tags` / `${APP_ID}` are
// already taken, for example on `entityAttr(...)` output inside a join. `prefix` names the temporary fields.
export interface AppIdFromTagsOptions {
  tagsField?: string;
  outField?: string;
  prefix?: string;
}
export const appIdFromEntityTags = ({ tagsField = "tags", outField = `${APP_ID}`, prefix = "appId" }: AppIdFromTagsOptions = {}): string => `| fieldsAdd ${prefix}Tagged = arrayDistinct(
    iCollectArray(
      splitString(
        arrayRemoveNulls(
          iCollectArray(
            if(${tagKeyHit(`${tagsField}[]`)}, lower(${tagsField}[]))
          )
        )[], ":"
      )[1]
    )
  )
| fieldsAdd ${prefix}Name = ${applicationNameExpr(tagsField)}
${appIdMapLookup(`${prefix}Name`, `${prefix}Mapped`)}
| fieldsAdd ${outField} = arrayDistinct(
    iCollectArray(
      splitString(
        arrayConcat(${prefix}Tagged, if(isNotNull(${prefix}Mapped), array(lower(${prefix}Mapped)), else: array()))[], ","
      )[0]
    )
  )
| fieldsRemove ${prefix}Tagged, ${prefix}Name, ${prefix}Mapped`;

// For a tag MAP value (Smartscape nodes: `tags[Application]`) instead of an array of "key:value" strings.
// Adds `${nameField}` (normalized application name) and `${mappedField}` (the map's application ID, or null).
// A node tagged with several values returns a list ( ["Care Manager", "Care Manager::PRD"] ) whose text form
// broke the name, so brackets and quotes are stripped and the first value is used.
export const appIdMappedFromTagValue = (valueExpr: string, nameField = "appIdName", mappedField = "appIdMapped"): string =>
  `| fieldsAdd ${nameField} = ${applicationNameFromValue(
    `trim(arrayFirst(splitString(replaceString(replaceString(replaceString(toString(${valueExpr}), "[", ""), "]", ""), "\\"", ""), ",")))`
  )}
${appIdMapLookup(nameField, mappedField)}`;

/** DQL expression: the application ID in the `<tagKey>:<id>` entity tag of a problem (first key that is present). */
export const problemTagIdExpr = (): string => {
  const one = (k: string) => `splitString(splitString(toString(entity_tags), "${k}:")[1], "\\"")[0]`;
  return TAG_KEYS.length === 1 ? one(TAG_KEYS[0]) : `coalesce(${TAG_KEYS.map(one).join(", ")})`;
};

// Drop-in replacement for `| fieldsAdd appId = splitString(splitString(toString(entity_tags), ...))`
// on dt.davis.problems. Leaves a single lower-case `appId`: the `${APP_ID}:` tag if present,
// otherwise the code mapped from the problem's first `Application:` tag.
export const appIdFromProblemTags = (): string =>
  withCanon(`| fieldsAdd appId = ${problemTagIdExpr()}
| fieldsAdd appIdName = ${applicationNameExpr("entity_tags")}
${appIdMapLookup()}
| fieldsAdd appId = coalesce(appId, lower(appIdMapped))
| fieldsRemove appIdName, appIdMapped`, "appId");

export const CMDB_PATH = LOOKUP_PATHS["cmdb"];

// L2 "SRE Assessment": does this application have a tier? Yes if its CMDB row (the table maintained on the
// Lookups tab, the same one the identity bar and picker read) has a business criticality, OR a ServiceNow
// import event carried a tier in the last 24 hours (the original source, kept so tenants that run that
// import are unaffected). Leaves a numeric `hasTier` (0 = none). Needs `${APP_ID}` on the row.
export const hasTierLookup = (): string => `| lookup [
    ${LOAD.cmdb}
    | fieldsAdd ${APP_ID} = lower(${APP_ID})
    | filter isNotNull(business_criticality) and trim(business_criticality) != ""
    | summarize hasTierCmdb = count(), by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{hasTierCmdb}
| lookup [
    fetch bizevents, from:now()-24h
    | filter event.type == "workflow.import.servicenow.appci"
    | fieldsAdd ${APP_ID} = lower(${APP_ID})
    | filter isNotNull(tier)
    | summarize hasTierImport = count(), by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{hasTierImport}
| fieldsAdd hasTier = coalesce(hasTierCmdb, 0) + coalesce(hasTierImport, 0)
| fieldsRemove hasTierCmdb, hasTierImport`;

// ── Which application does a NAME belong to? ───────────────────────────────────────────────────────────────────────
// Workflow titles, burn-rate alert names (and, in the app functions, notebook and dashboard names) carry no tag, so the
// application is found in the name. THE RULE, the same everywhere: a name belongs to an application when the
// application's ID appears in it as a WHOLE WORD, anywhere, ignoring case. Words are separated by spaces and by
// _ - : / . , ( ) [ ] |   so "CRM 47689 Runbook", "SN-Svc-Map-Loans (47689)" and "Runbook - crm" all name the
// applications 47689 / crm, while "47689123" and "crm2" do not. Only IDs that exist in the application catalog count, which
// keeps stray words and numbers out. (The original deployment's names, which start with their 3-letter code, still match.)
const NAME_SEPARATORS = ["_", "-", ":", "/", ".", ",", "(", ")", "[", "]", "|"];

/** DQL expression: the lower-case words of a name (an array). */
export const nameWordsExpr = (nameExpr: string): string =>
  `splitString(${NAME_SEPARATORS.reduce((e, s) => `replaceString(${e}, "${s}", " ")`, `lower(${nameExpr})`)}, " ")`;

/**
 * Adds `outField`: the catalog application ID found as a word in `nameExpr` (null when there is none). A name with several
 * IDs becomes several rows, one per ID, and a name with none stays as one row with a null.
 */
export const appIdFromNameWords = (nameExpr: string, outField = `${APP_ID}`, prefix = "nameWord"): string => `| fieldsAdd ${prefix}s = ${nameWordsExpr(nameExpr)}
| expand ${prefix}s${canonScalar(`${prefix}s`) ? "\n" + canonScalar(`${prefix}s`) : ""}
| lookup [
    ${LOAD.cmdb}
    | fieldsAdd appId = lower(appId)
    | fields appId
  ], sourceField:${prefix}s, lookupField:appId, fields:{${prefix}Hit = appId}
| fieldsAdd ${outField} = ${prefix}Hit
| fieldsRemove ${prefix}s, ${prefix}Hit`;

// L5 workflow checks: which application ID does an Automation workflow belong to? By the name rule above applied to the
// workflow title, or else through the application ID map (a title that starts with an application name, "MemberHub
// Validation", "CrmSuite_PRD open problems alert", with a `_PRD` style suffix removed). Run on dt.system.events; leaves
// `${outField}` (null when the title resolves to nothing). `dedupe` first reduces the events to one row per workflow and title,
// which is what a count of workflows needs and keeps the word expansion small; pass false when the event rows are still needed.
const WF_TITLE = "`dt.automation_engine.workflow.title`";
const WF_ID = "`dt.automation_engine.workflow.id`";
export const appIdFromWorkflowTitle = (outField = `${APP_ID}`, dedupe = true): string => `${dedupe ? `| summarize wfRuns = count(), by:{${WF_ID}, ${WF_TITLE}}\n` : ""}| fieldsAdd wfWord = lower(arrayFirst(splitString(${WF_TITLE}, " ")))
| fieldsAdd wfName = lower(arrayFirst(splitString(wfWord, "_")))
${appIdMapLookup("wfName", "wfMapped")}
${appIdFromNameWords(WF_TITLE, "wfHit", "wfWords")}
| fieldsAdd ${outField} = coalesce(wfHit, lower(wfMapped))
| fieldsRemove wfWord, wfName, wfMapped, wfHit${canonScalar(outField) ? "\n" + canonScalar(outField) : ""}`;

/** The same for ONE known application: keeps every event row (no expansion), leaving `outField` = the ID or null. */
export const appIdForWorkflowTitle = (appId: string, outField = "wfCode"): string =>
  HAS_ALT_IDS && !TAG_KEYS_RUNTIME
    ? // With alternate IDs a title may name any of them, so find the application's workflows through the all-applications rule
      // (one row per workflow) and join them back to the events.
      `| lookup [
    fetch dt.system.events, from:now()-30d
    | filter event.provider == "AUTOMATION_ENGINE" and event.kind == "WORKFLOW_EVENT" and event.type == "WORKFLOW_EXECUTION"
    ${appIdFromWorkflowTitle("wfOne")}
    | filter wfOne == lower("${appId}")
    | summarize wfOne = takeFirst(wfOne), by:{wfJoinId = ${WF_ID}}
  ], sourceField:${WF_ID}, lookupField:wfJoinId, fields:{${outField} = wfOne}`
    : `| fieldsAdd wfWord = lower(arrayFirst(splitString(${WF_TITLE}, " ")))
| fieldsAdd wfName = lower(arrayFirst(splitString(wfWord, "_")))
${appIdMapLookup("wfName", "wfMapped")}
| fieldsAdd ${outField} = if(in(lower("${appId}"), ${nameWordsExpr(WF_TITLE)}), lower("${appId}"), else: lower(wfMapped))
| fieldsRemove wfWord, wfName, wfMapped`;

// Bulk queries start from the tagged services, so an application with logs or hosts but no tagged service would get no
// row at all (the lookups below only add columns to existing rows). Give every application of the catalog a row too, with
// a count of 0: the catalog build already decides which applications are live (tagged node, entities, or an ID in a log
// attribute), so this adds no scan. Applications that have services but are not in the catalog stay as they were.
export const catalogRowsAppend = (countField: string): string => `| append [
    ${LOAD.cmdb}
    | fieldsAdd ${APP_ID} = lower(${APP_ID})
    | fields ${APP_ID}
    | fieldsAdd ${countField} = 0
  ]
| summarize ${countField} = sum(${countField}), by:{${APP_ID}}`;

// Applications the source table marks as retired or inactive (written by the catalog workflow) are left off the scoring.
// Apply right after the per-application rows exist, before the lookups, so they cost nothing.
export const excludeInactiveApps = (): string => `| lookup [
    load "/lookups/dtsrepoweredapp/inactive_apps"
    | fieldsAdd ${APP_ID} = lower(${APP_ID})
    | summarize inactiveRow = count(), by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{inactiveRow}
| filter isNull(inactiveRow)
| fieldsRemove inactiveRow`;

// ── The maturity model, as data ──────────────────────────────────────────────────────────────────────────────────────
// The model has two parts. The SIGNALS are a fixed library: each one is a check the app can compute, with the rule for
// when it passes. The MODEL is the customer's choice: how many levels, what they are called, and which signals sit in
// which level. The built-in model puts the 30 signals the app has always scored into five levels. A customer changes it
// with a lookup table (/lookups/dtsrepoweredapp/maturity_model, one row per signal); with no table the built-in model applies.
//
// scripts/check-maturity-model.mjs proves the built-in model scores exactly as the hand-written formulas did: it builds
// BULK_L1..L5 from this model and compares them, character for character, with the queries of the last release that scored
// from hand-written formulas (commit 1dac2f9). It also proves the table format round-trips the built-in model and rejects bad tables.
//
// How a signal passes (`pass`):
//   expr   a DQL boolean over the columns the level's bulk query computes (hostCount, sloCount, ...). Scores `weight`.
//   fixed  a constant that is part of the score today: 1 for the Cloud signal, 0 for the signals no data exists for yet
//          (predictive forecasting, error budget gating, E2E remediation, AI postmortem).
//   client a signal the bulk DQL cannot compute. The DQL scores 0 and the app adds the point later (Runbooks Linked,
//          which reads the Documents API).
// `weight` is how many points a passing signal adds. Every built-in assignment weighs 1, so a level's maximum is its signal count.
export type CheckPass = { kind: "expr"; expr: string } | { kind: "fixed"; value: 0 | 1 } | { kind: "client" };
// `defaultLevel` is where the built-in model puts the signal ("L1".."L5"); the library order is the display order within a level.
export interface MaturitySignal { id: string; name: string; defaultLevel: string; pass: CheckPass }
export interface MaturityLevel { id: string; name: string; color: string }
export interface MaturityAssignment { signal: string; level: string; weight: number }
export interface MaturityModel {
  levels: MaturityLevel[];
  assignments: MaturityAssignment[];
  // The grade is a walk up the levels: a level counts as met when its score is at least `threshold` of its maximum.
  grading: { kind: "cumulative"; threshold: number };
}

const expr = (e: string): CheckPass => ({ kind: "expr", expr: e });
const sig = (id: string, defaultLevel: string, name: string, pass: CheckPass): MaturitySignal => ({ id, name, defaultLevel, pass });

export const SIGNALS: MaturitySignal[] = [
  sig("oneagent_deployed", "L1", "OneAgent Deployed", expr("hostCount > 0")),
  sig("tracing_validated", "L1", "Tracing Validated", expr("serviceCount > 0")),
  sig("logs_correlated", "L1", "Logs Correlated", expr("logCount > 0")),
  sig("smartscape_discovery", "L1", "Smartscape Discovery", expr("serviceCount > 0")),
  sig("kubernetes", "L1", "Kubernetes", expr("k8sCount == 0 or k8sHealthy")),
  sig("cloud", "L1", "Cloud", { kind: "fixed", value: 1 }),
  sig("rum_synthetics", "L1", "RUM / Synthetics", expr("rumCount > 0 or synCount > 0")),
  sig("golden_signal_slis", "L2", "Golden Signal SLIs", expr("serviceCount > 0")),
  sig("slos_created", "L2", "SLOs Created", expr("sloCount > 0")),
  sig("guardians_created", "L2", "Site Reliability Guardians Created", expr("guardianCount > 0")),
  sig("slo_dashboards", "L2", "SLO Dashboards Published", expr("dashboardCount > 0")),
  sig("sre_assessment", "L2", "SRE Assessment in ARD", expr("hasTier > 0")),
  sig("critical_services_tagged", "L2", "Critical Services Tagged", expr("resolved > 0 or criticalCount == 0")),
  sig("causal_ai_detection", "L3", "Causal AI Detection + Event Correlation", expr("causalTotal > 0")),
  sig("cicd_integration", "L3", "CI/CD Integration", expr("deployTotal > 0")),
  sig("itsm_integration", "L3", "ITSM Integration", expr("itsmWorkflows > 0")),
  sig("runbooks_linked", "L3", "Runbooks Linked", { kind: "client" }),
  sig("alert_noise_review", "L3", "Alert Noise Review", expr("total7d == 0 or noisePct <= 50")),
  sig("problems_with_root_cause", "L3", "Problems with Root Cause", expr("causalTotal == 0 or rootCausePct >= 40")),
  sig("dora_metrics", "L3", "DORA Metrics", expr("deployTotal > 0")),
  sig("slo_burn_rate_alerting", "L4", "SLO Burn Rate Alerting", expr("burnAlerts > 0")),
  sig("dynamic_scaling", "L4", "Dynamic Scaling / K8s Autoscaling", expr("scaleTargets > 0 or cloudTotal == 0")),
  sig("predictive_forecasting", "L4", "Predictive Forecasting", { kind: "fixed", value: 0 }),
  sig("release_impact_tracking", "L4", "Release Impact Tracking", expr("srgEventTriggered > 0")),
  sig("error_budget_gating", "L4", "Error Budget Gating", { kind: "fixed", value: 0 }),
  sig("repetitive_tasks", "L5", "Repetitive Tasks Identified", expr("workflowCount > 0")),
  sig("workflow_automation", "L5", "Workflow Automation", expr("workflowCount > 0")),
  sig("e2e_remediation", "L5", "E2E Remediation Automated", { kind: "fixed", value: 0 }),
  sig("incident_auto_enrichment", "L5", "Incident Auto-Enrichment", expr("totalProblems > 0 and enrichPct >= 50")),
  sig("ai_postmortem", "L5", "AI Postmortem / PTASK in ARD", { kind: "fixed", value: 0 }),
];

// Colours given to a level that has none in the table: the built-in five, then more for custom models.
export const LEVEL_COLORS = ["#57C0F4", "#2E3EEA", "#611CD9", "#B23BE4", "#E436FF", "#FF6EAE", "#FFA04D"];
export const MAX_LEVELS = 7;

export const DEFAULT_MODEL: MaturityModel = {
  levels: [
    { id: "L1", name: "Full Observability", color: LEVEL_COLORS[0] },
    { id: "L2", name: "Measured Reliability", color: LEVEL_COLORS[1] },
    { id: "L3", name: "AI-Assisted Operations", color: LEVEL_COLORS[2] },
    { id: "L4", name: "Proactive Reliability", color: LEVEL_COLORS[3] },
    { id: "L5", name: "Autonomous Reliability", color: LEVEL_COLORS[4] },
  ],
  assignments: SIGNALS.map((s) => ({ signal: s.id, level: s.defaultLevel, weight: 1 })),
  grading: { kind: "cumulative", threshold: 0.8 },
};

// The signals assigned to a level, in library order, with the weight each adds.
export const levelSignals = (levelId: string, model: MaturityModel = DEFAULT_MODEL): { signal: MaturitySignal; weight: number }[] => {
  const byId = new Map(model.assignments.filter((a) => a.level === levelId).map((a) => [a.signal, a.weight]));
  return SIGNALS.filter((s) => byId.has(s.id)).map((s) => ({ signal: s, weight: byId.get(s.id) as number }));
};

// A short, stable name for a model's content, recorded on every snapshot event so history can be read against the model that
// scored it. "built-in" for the built-in model (also when a table spells out exactly the same rows), else "custom-<hash>".
export const modelFingerprint = (model: MaturityModel): string => {
  const text = JSON.stringify(defaultModelRows(model));
  if (text === JSON.stringify(defaultModelRows(DEFAULT_MODEL))) return "built-in";
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return "custom-" + h.toString(16).padStart(8, "0");
};

// The most a level can score: the weights of its signals. (`client` signals count: the app adds that point.)
export const levelMax = (levelId: string, model: MaturityModel = DEFAULT_MODEL): number =>
  levelSignals(levelId, model).reduce((sum, x) => sum + x.weight, 0);

// The DQL that adds up a level's signals, for `| fieldsAdd l<n>Score =` in the bulk query. One term per signal.
export const scoreExpression = (levelId: string, model: MaturityModel = DEFAULT_MODEL): string => {
  const terms = levelSignals(levelId, model).map(({ signal, weight }) => {
    if (signal.pass.kind === "client") return "0";
    if (signal.pass.kind === "fixed") return String(signal.pass.value * weight);
    const test = `if(${signal.pass.expr}, 1, else: 0)`;
    return weight === 1 ? test : `${weight} * ${test}`;
  });
  return "    " + terms.join("\n    + ");
};

// ── The maturity_model table ─────────────────────────────────────────────────────────────────────────────────────────
// One row per scored signal. Columns: signal_id, level_order, level_name, level_color, weight (level_color and weight may be blank).
//   - level_order is the position of the level; the levels are the distinct orders, ranked, and called L1, L2, ... in that
//     order. Gaps are fine (1, 2, 4 is three levels). A signal with no row is not scored.
//   - A signal sits in one level only. The most levels is MAX_LEVELS, because each level costs one bulk query.
//   - A table with no rows means "use the built-in model". A table with a mistake does the same, and says what was wrong.
export interface ModelRow { signal_id?: unknown; level_order?: unknown; level_name?: unknown; level_color?: unknown; weight?: unknown }
export interface ModelParse { model: MaturityModel; errors: string[]; custom: boolean }

const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" || typeof v === "boolean" ? String(v) : "");
const HEX = /^#[0-9a-fA-F]{6}$/;

// The built-in model as table rows: what a tenant starts from before it changes anything.
export const defaultModelRows = (model: MaturityModel = DEFAULT_MODEL): Record<string, string>[] => {
  const rows: Record<string, string>[] = [];
  model.levels.forEach((lv, i) => {
    for (const { signal, weight } of levelSignals(lv.id, model)) {
      rows.push({ signal_id: signal.id, level_order: String(i + 1), level_name: lv.name, level_color: lv.color, weight: String(weight) });
    }
  });
  return rows;
};

// The table the model is read from, and the query that reads it. A table that does not exist yet is not an error: the
// built-in model applies. Workflows create a one-row placeholder (signal_id "__none__"), which counts as no rows.
export const MODEL_PLACEHOLDER = "__none__";
export const MATURITY_MODEL_PATH = LOOKUP_PATHS["maturityModel"];
export const MATURITY_MODEL_QUERY = `${LOAD.maturityModel}
| limit 200`;

export const parseModelRows = (rows: ModelRow[] | null | undefined, base: MaturityModel = DEFAULT_MODEL): ModelParse => {
  const given = (rows ?? []).filter((r) => clean(r.signal_id) !== "" && clean(r.signal_id) !== MODEL_PLACEHOLDER);
  if (given.length === 0) return { model: base, errors: [], custom: false };
  const errors: string[] = [];
  const known = new Set(SIGNALS.map((s) => s.id));
  const seen = new Set<string>();
  const parsed: { signal: string; order: number; name: string; color: string; weight: number }[] = [];
  given.forEach((r, i) => {
    const where = `row ${i + 1}`;
    const signal = clean(r.signal_id);
    if (!known.has(signal)) errors.push(`${where}: "${signal}" is not a known signal`);
    if (seen.has(signal)) errors.push(`${where}: signal "${signal}" appears twice; a signal belongs to one level`);
    seen.add(signal);
    const order = Number(clean(r.level_order));
    if (!Number.isInteger(order) || order < 1) errors.push(`${where}: level_order "${clean(r.level_order)}" must be a whole number, 1 or more`);
    const wRaw = clean(r.weight);
    const weight = wRaw === "" ? 1 : Number(wRaw);
    if (!Number.isInteger(weight) || weight < 1 || weight > 5) errors.push(`${where}: weight "${wRaw}" must be a whole number from 1 to 5`);
    const color = clean(r.level_color);
    if (color !== "" && !HEX.test(color)) errors.push(`${where}: level_color "${color}" must look like #1A2B3C`);
    parsed.push({ signal, order, name: clean(r.level_name), color, weight });
  });
  const orders = [...new Set(parsed.map((p) => p.order).filter((o) => Number.isInteger(o) && o >= 1))].sort((a, b) => a - b);
  if (orders.length > MAX_LEVELS) errors.push(`${orders.length} levels; the most is ${MAX_LEVELS}`);
  const levels: MaturityLevel[] = orders.map((order, i) => {
    const rowsOf = parsed.filter((p) => p.order === order);
    const names = [...new Set(rowsOf.map((p) => p.name).filter((n) => n !== ""))];
    if (names.length > 1) errors.push(`level_order ${order} has more than one name: ${names.map((n) => `"${n}"`).join(", ")}`);
    if (names.length === 0) errors.push(`level_order ${order} has no level_name`);
    const colors = [...new Set(rowsOf.map((p) => p.color).filter((c) => c !== ""))];
    if (colors.length > 1) errors.push(`level_order ${order} has more than one level_color: ${colors.join(", ")}`);
    return { id: `L${i + 1}`, name: names[0] ?? "", color: colors[0] ?? LEVEL_COLORS[i % LEVEL_COLORS.length] };
  });
  if (errors.length) return { model: base, errors, custom: false };
  const levelOfOrder = new Map(orders.map((o, i) => [o, `L${i + 1}`]));
  const assignments: MaturityAssignment[] = parsed.map((p) => ({ signal: p.signal, level: levelOfOrder.get(p.order) as string, weight: p.weight }));
  return { model: { levels, assignments, grading: base.grading }, errors: [], custom: true };
};

// ── Editing a model (Settings > Maturity model) ─────────────────────────────────────────────────────────────────────────
// The editor works on a draft: the levels in order, and for every signal the level it sits in ("" = not scored).
// These helpers turn a model into a draft and a draft into table rows, and say what is wrong with a draft.
export interface DraftLevel { key: string; name: string; color: string }
export interface ModelDraft {
  levels: DraftLevel[];
  /** signal id -> key of its level, "" when the signal is not scored */
  assign: Record<string, string>;
  weight: Record<string, number>;
}

export const draftFromModel = (model: MaturityModel): ModelDraft => {
  const assign: Record<string, string> = {};
  const weight: Record<string, number> = {};
  for (const s of SIGNALS) { assign[s.id] = ""; weight[s.id] = 1; }
  for (const a of model.assignments) { assign[a.signal] = a.level; weight[a.signal] = a.weight; }
  return { levels: model.levels.map((l) => ({ key: l.id, name: l.name, color: l.color })), assign, weight };
};

/** The table rows of a draft: levels in order, signals in the library's order within a level. */
export const draftToRows = (d: ModelDraft): Record<string, string>[] => {
  const rows: Record<string, string>[] = [];
  d.levels.forEach((lv, i) => {
    for (const s of SIGNALS) {
      if (d.assign[s.id] !== lv.key) continue;
      rows.push({ signal_id: s.id, level_order: String(i + 1), level_name: lv.name.trim(), level_color: lv.color, weight: String(d.weight[s.id] ?? 1) });
    }
  });
  return rows;
};

/** What stops a draft from being saved, in words for the person editing it. */
export const draftErrors = (d: ModelDraft): string[] => {
  const errors: string[] = [];
  if (d.levels.length === 0) errors.push("Add at least one level.");
  d.levels.forEach((lv, i) => {
    if (!lv.name.trim()) errors.push(`Level ${i + 1} needs a name.`);
    if (!Object.values(d.assign).includes(lv.key)) errors.push(`Level ${i + 1}${lv.name.trim() ? ` (${lv.name.trim()})` : ""} has no signals. Give it one or remove it.`);
  });
  const rows = draftToRows(d);
  if (rows.length === 0) errors.push("Score at least one signal.");
  else if (errors.length === 0) errors.push(...parseModelRows(rows).errors);
  return errors;
};

// ── Scorecards: the five per-app queries, regrouped into the customer's levels ───────────────────────────────────────────
// The per-app scorecard queries (ScorecardsPage) are written per built-in level and return one text column per check, keyed
// "<n>. <name>" (n counted inside the built-in level), plus one points column per check, "@<n>" (1 or 0, the same terms as the
// level's score). A customer's model puts the same signals into other levels. regroupRecords re-builds a record per model level
// from those results: the check columns keep their original keys (the detail modals and hover previews look checks up by them),
// the order follows the model, and the score is the points of the signals the level holds. The marker "@regrouped" tells the
// card code to keep that order and to ignore the "@" columns.
export interface ScorecardRecord { level: string; record: Record<string, unknown> }

/** The key a signal's check has in the per-app scorecard records: "<n>. <name>", n counted inside the built-in level. */
export const checkKeyOfSignal = (signal: MaturitySignal): string =>
  `${SIGNALS.filter((x) => x.defaultLevel === signal.defaultLevel).findIndex((x) => x.id === signal.id) + 1}. ${signal.name}`;

/** The signal behind a scorecard check key, or undefined when the key is not one of the library's. */
export const signalOfCheckKey = (key: string): MaturitySignal | undefined => SIGNALS.find((x) => checkKeyOfSignal(x) === key);

export const REGROUPED_MARKER = "@regrouped";

export const regroupRecords = (model: MaturityModel, originals: ScorecardRecord[]): ScorecardRecord[] => {
  const byLevel = new Map(originals.map((o) => [o.level, o.record]));
  return model.levels.map((lv, i) => {
    const record: Record<string, unknown> = { [REGROUPED_MARKER]: true };
    let current = 0;
    let max = 0;
    for (const { signal, weight } of levelSignals(lv.id, model)) {
      max += weight;
      const key = checkKeyOfSignal(signal);
      const original = byLevel.get(signal.defaultLevel);
      if (!original || !(key in original)) continue;
      const status = String(original[key]);
      record[key] = status;
      const n = key.slice(0, key.indexOf("."));
      const pts = original[`@${n}`];
      const earned =
        signal.pass.kind === "fixed" ? signal.pass.value
        : signal.pass.kind === "client" || pts === undefined || pts === null ? (/^pass/i.test(status) ? 1 : 0)
        : Number(pts) > 0 ? 1 : 0;
      current += earned * weight;
    }
    record[`L${i + 1} Score`] = `${current} / ${max}`;
    return { level: lv.id, record };
  });
};

// ── Bulk queries, assembled from the signals of each level ───────────────────────────────────────────────────────────
// A level's bulk query is: one row per application (tagged services, plus every catalog application, minus the retired
// and inactive ones), then one lookup per DATA BLOCK the level's signals need, null-filled, then the derived columns
// (percentages and the like), then the score the model gives. A block is one lookup that adds columns to the row; it is
// included only when a signal of the level reads one of its columns, so moving a signal to another level moves the data
// it needs with it. Each signal's `pass` expression names the columns it reads; the blocks and derived columns that
// supply them are found from the names (the check script proves every name has a supplier).
//
// The built-in model produces, for L1 to L4, the same queries as the hand-written ones did, apart from one rename: the
// service count column was called svcCount in L3 and L4 and is serviceCount everywhere now, so a signal reads the same
// column in any level. And L1 no longer null-fills serviceCount, which is never null. L5 used to start from problems and
// append workflows; it now starts from the same rows as the other levels, which also leaves retired applications out of
// it. Its scores are the same for every application in the catalog (checked on live tenants before release).
interface DataBlock { id: string; columns: string[]; fill: string[]; lookup: () => string }
interface DerivedColumn { column: string; needs: string[]; line: string }

// `fill` lists the columns that are 0 when the lookup finds nothing, in the order the null-fill lists them.
export const DATA_BLOCKS: DataBlock[] = [
  { id: "hosts", columns: ["hostCount", "fullStackCount"], fill: ["hostCount"], lookup: () => `| lookup [
    fetch dt.entity.host
    | limit 100000
    | filter lifetime[end] > asTimestamp(now()-2h)
    ${appIdFromEntityTags()}
    ${expandAppId()}
    // PaaS-injected hosts (ECS Fargate, EKS Fargate, etc.) never get a
    // monitoringMode value — PaaS OneAgent has no partial mode, it's always
    // full-stack or not present at all — so a null mode here still counts.
    | summarize
        hostCount = count(),
        fullStackCount = countIf(monitoringMode == "FULL_STACK" or isNull(monitoringMode)),
        by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{hostCount, fullStackCount}` },
  { id: "k8sClusters", columns: ["k8sCount"], fill: ["k8sCount"], lookup: () => `// Cluster-name-prefix detection (same as the L1 scorecard): workloads are often tagged with a sub-application's ID.
| lookup [
    fetch dt.entity.kubernetes_cluster
    | fieldsAdd ${APP_ID} = lower(splitString(entity.name, "-")[0])
    | summarize k8sCount = count(), by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{k8sCount}` },
  { id: "k8sOperator", columns: ["cloudNativeOperatorHealthy"], fill: ["cloudNativeOperatorHealthy"], lookup: () => `| lookup [
    smartscapeNodes K8S_DAEMONSET
    | filter matchesPhrase(k8s.workload.name, "oneagent") and not matchesPhrase(k8s.workload.name, "csi-driver")
    | fieldsAdd ${APP_ID} = lower(splitString(k8s.cluster.name, "-")[0])
    | parse k8s.object, "JSON:config"
    | fieldsAdd
        component = \`tags:k8s.labels\`[\`app.kubernetes.io/component\`],
        desired = toLong(config[status][desiredNumberScheduled]),
        ready = toLong(config[status][numberReady])
    | summarize
        cloudNativeOperatorHealthy = countIf(component == "cloudnativefullstack" and desired > 0 and ready == desired),
        by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{cloudNativeOperatorHealthy}` },
  { id: "k8sTracing", columns: ["k8sScopedTracing"], fill: ["k8sScopedTracing"], lookup: () => `| lookup [
    timeseries reqs = sum(dt.service.request.count), by:{k8s.cluster.name}, from:now()-2h
    | fieldsAdd ${APP_ID} = lower(splitString(k8s.cluster.name, "-")[0]),
        total = arraySum(reqs)
    | summarize k8sScopedTracing = sum(total), by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{k8sScopedTracing}` },
  { id: "k8sLogs", columns: ["k8sScopedLogs"], fill: ["k8sScopedLogs"], lookup: () => `| lookup [
    fetch logs, samplingRatio:1000, from:now()-2h
    | filter isNotNull(k8s.cluster.name)
    | fieldsAdd ${APP_ID} = lower(splitString(k8s.cluster.name, "-")[0])
    | summarize k8sScopedLogs = count(), by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{k8sScopedLogs}` },
  { id: "logs", columns: ["logCount"], fill: ["logCount"], lookup: () => logsLookupBulk() },
  { id: "rum", columns: ["rumCount"], fill: ["rumCount"], lookup: () => `| lookup [
    fetch dt.entity.application, from:now()-1000d
    ${appIdFromEntityTags()}
    ${expandAppId()}
    | fieldsAdd rumActive = if(lifetime[end] > now()-7d, true, else: false)
    | summarize rumCount = countIf(rumActive == true), by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{rumCount}` },
  { id: "synthetics", columns: ["synCount"], fill: ["synCount"], lookup: () => `| lookup [
    fetch dt.entity.synthetic_test
    ${appIdFromEntityTags()}
    ${expandAppId()}
    | summarize synCount = count(), by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{synCount}` },
  { id: "dashboards", columns: ["dashboardCount"], fill: ["dashboardCount"], lookup: () => `| lookup [
    ${LOAD.sloDashboards}
    | fieldsAdd appId = lower(appId)
    | summarize dashboardCount = count(), by:{appId}
  ], sourceField:${APP_ID}, lookupField:appId, fields:{dashboardCount}` },
  { id: "tier", columns: ["hasTier"], fill: ["hasTier"], lookup: () => hasTierLookup() },
  { id: "slos", columns: ["sloCount"], fill: ["sloCount"], lookup: () => `| lookup [
    ${LOAD.slo}
    | fieldsAdd appId = ${SLO_APP_ID_EXPR}
    | summarize sloCount = count(), by:{appId}
  ], sourceField:${APP_ID}, lookupField:appId, fields:{sloCount}` },
  { id: "guardians", columns: ["guardianCount"], fill: ["guardianCount"], lookup: () => `| lookup [
    ${LOAD.guardians}
    | fieldsAdd appId = lower(appId)
    | summarize guardianCount = count(), by:{appId}
  ], sourceField:${APP_ID}, lookupField:appId, fields:{guardianCount}` },
  { id: "criticalServices", columns: ["criticalCount", "resolved"], fill: ["criticalCount", "resolved"], lookup: () => `| lookup [
    ${LOAD.criticalServices}
    | fieldsAdd appId = lower(appId)
    | summarize criticalCount = count(), resolved = countIf(entity_ids != "-"), by:{appId}
  ], sourceField:${APP_ID}, lookupField:appId, fields:{criticalCount, resolved}` },
  { id: "problems7d", columns: ["total7d", "causalTotal", "causalWithCause", "noiseTotal"], fill: ["total7d", "causalTotal", "causalWithCause", "noiseTotal"], lookup: () => `| lookup [
    fetch dt.davis.problems, from:now()-7d
    | filter isNull(dt.davis.is_duplicate) or not(dt.davis.is_duplicate)
    ${appIdFromProblemTags()}
    | filter isNotNull(appId)
    | fieldsAdd eventCount = arraySize(dt.davis.event_ids)
    | fieldsAdd isCausal = matchesValue(event.category, array("ERROR", "SLOWDOWN")) and eventCount > 1
    | fieldsAdd isNoise = eventCount == 1 and matchesValue(event.category, array("AVAILABILITY", "RESOURCE_CONTENTION", "CUSTOM_ALERT", "MONITORING_UNAVAILABLE"))
    | summarize
        total7d = count(),
        causalTotal = countIf(isCausal),
        causalWithCause = countIf(isCausal and isNotNull(root_cause_entity_id)),
        noiseTotal = countIf(isNoise),
        by:{appId}
  ], sourceField:${APP_ID}, lookupField:appId, fields:{total7d, causalTotal, causalWithCause, noiseTotal}` },
  { id: "deployments", columns: ["deployTotal"], fill: ["deployTotal"], lookup: () => `| lookup [
    fetch events, from:now()-30d
    | filter event.type == "CUSTOM_DEPLOYMENT"
    ${deploymentAppIdLines()}
    | summarize deployTotal = count(), by:{appId}
  ], sourceField:${APP_ID}, lookupField:appId, fields:{deployTotal}` },
  { id: "itsmWorkflows", columns: ["itsmWorkflows"], fill: ["itsmWorkflows"], lookup: () => `| lookup [
    fetch dt.system.events, from:now()-30d
    | filter event.provider == "AUTOMATION_ENGINE"
    | filter event.kind == "WORKFLOW_EVENT" and event.type == "WORKFLOW_EXECUTION"
    | filter matchesValue(\`dt.automation_engine.workflow.title\`, "* Production Dynatrace Alerts")
    | fieldsAdd wfAppId = lower(arrayFirst(splitString(\`dt.automation_engine.workflow.title\`, " ")))${canonNL("wfAppId")}
    | summarize itsmWorkflows = countDistinct(\`dt.automation_engine.workflow.id\`), by:{wfAppId}
  ], sourceField:${APP_ID}, lookupField:wfAppId, fields:{itsmWorkflows}` },
  { id: "burnAlerts", columns: ["burnAlerts"], fill: ["burnAlerts"], lookup: () => `| lookup [
    fetch dt.davis.problems, from:now()-30d
    | filter isNull(dt.davis.is_duplicate) or not(dt.davis.is_duplicate)
    | filter event.category == "CUSTOM_ALERT"
    | filter contains(lower(event.name), "burn rate")
    ${appIdFromNameWords("event.name", "appId", "burnWord")}
    | filter isNotNull(appId)
    | summarize burnAlerts = countDistinct(event.name), by:{appId}
  ], sourceField:${APP_ID}, lookupField:appId, fields:{burnAlerts}` },
  { id: "cloudScaling", columns: ["cloudTotal", "scaleTargets"], fill: ["cloudTotal", "scaleTargets"], lookup: () => `| lookup [
    smartscapeNodes "AWS*"
    | fieldsFlatten \`tags:aws\`, fields:{${CLOUD_FIELD}}
    | filter isNotNull(${CLOUD_FIELD})
    ${cloudAppIdLines(CLOUD_FIELD)}
    | summarize
        cloudTotal = count(),
        scaleTargets = countIf(matchesValue(type, "AWS_AUTOSCALING_AUTOSCALINGGROUP", "AWS_APPLICATIONAUTOSCALING_SCALABLETARGET", "AWS_EKS_NODEGROUP")),
        by:{appId = cloudApp}
  ], sourceField:${APP_ID}, lookupField:appId, fields:{cloudTotal, scaleTargets}` },
  { id: "releaseValidations", columns: ["srgEventTriggered"], fill: ["srgEventTriggered"], lookup: () => `| lookup [
    fetch events, from:now()-30d
    | filter event.kind == "SDLC_EVENT"
    | filter event.type == "validation" and event.status == "finished"
    | fieldsAdd appId = lower(splitString(splitString(dt.srg.tags, "\\"${CLOUD_TAG}\\":[\\"")[1], "\\"")[0])${canonNL("appId")}
    | filter isNotNull(appId)
    | fieldsAdd trig = coalesce(\`dt.automation_engine.workflow_execution.trigger.type\`, "Manual")
    | summarize srgEventTriggered = countIf(trig != "Schedule" and trig != "Manual"), by:{appId}
  ], sourceField:${APP_ID}, lookupField:appId, fields:{srgEventTriggered}` },
  { id: "problemEnrichment", columns: ["totalProblems", "enrichedProblems"], fill: ["totalProblems", "enrichedProblems"], lookup: () => `| lookup [
    fetch dt.davis.problems
    ${appIdFromProblemTags()}
    | filter isNotNull(appId)
    | fieldsAdd appId = lower(appId)
    | filter dt.davis.is_duplicate == false
    | fieldsAdd hasItsmProfile = toString(labels.alerting_profile) != "[\\"Default\\"]"
        and isNotNull(labels.alerting_profile)
    | summarize
        totalProblems = count(),
        enrichedProblems = countIf(hasItsmProfile == true),
        by:{appId}
  ], sourceField:${APP_ID}, lookupField:appId, fields:{totalProblems, enrichedProblems}` },
  { id: "workflows", columns: ["workflowCount"], fill: ["workflowCount"], lookup: () => `| lookup [
    fetch dt.system.events, from:now()-30d
    | filter event.provider == "AUTOMATION_ENGINE"
    | filter event.kind == "WORKFLOW_EVENT" and event.type == "WORKFLOW_EXECUTION"
    ${appIdFromWorkflowTitle()}
    | filter isNotNull(${APP_ID})
    | summarize workflowCount = countDistinct(\`dt.automation_engine.workflow.id\`), by:{${APP_ID}}
  ], sourceField:${APP_ID}, lookupField:${APP_ID}, fields:{workflowCount}` },
];

// Columns computed from lookup columns. `needs` are the columns the line reads.
export const DERIVED_COLUMNS: DerivedColumn[] = [
  { column: "k8sHealthy", needs: ["cloudNativeOperatorHealthy", "k8sScopedTracing", "k8sScopedLogs"], line: "| fieldsAdd k8sHealthy = cloudNativeOperatorHealthy > 0 and k8sScopedTracing > 0 and k8sScopedLogs > 0" },
  { column: "noisePct", needs: ["total7d", "noiseTotal"], line: "| fieldsAdd noisePct = if(total7d > 0, round(toDouble(noiseTotal) * 100.0 / toDouble(total7d), decimals:0), else: 0.0)" },
  { column: "rootCausePct", needs: ["causalTotal", "causalWithCause"], line: "| fieldsAdd rootCausePct = if(causalTotal > 0, round(toDouble(causalWithCause) * 100.0 / toDouble(causalTotal), decimals:0), else: 0.0)" },
  { column: "enrichPct", needs: ["totalProblems", "enrichedProblems"], line: `| fieldsAdd enrichPct = if(totalProblems > 0,
    round(toDouble(enrichedProblems) * 100.0 / toDouble(totalProblems), decimals:0),
    else: 0.0)` },
];

// The column every row has: the number of tagged services (0 for a catalog application with none).
const BASE_COLUMNS = ["serviceCount"];
const identifiers = (e: string): string[] => e.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
const DQL_WORDS = new Set(["and", "or", "not", "true", "false", "null"]);

// The columns the signal expressions of a level read, with the derived columns they pull in.
export const columnsUsedByLevel = (levelId: string, model: MaturityModel = DEFAULT_MODEL): string[] => {
  const used = new Set<string>();
  for (const { signal } of levelSignals(levelId, model)) {
    if (signal.pass.kind === "expr") for (const w of identifiers(signal.pass.expr)) if (!DQL_WORDS.has(w)) used.add(w);
  }
  for (let again = true; again; ) {
    again = false;
    for (const d of DERIVED_COLUMNS) if (used.has(d.column)) for (const n of d.needs) if (!used.has(n)) { used.add(n); again = true; }
  }
  return [...used];
};

// Every identifier a signal reads is supplied by the base row, a data block or a derived column. Returns the ones that are not.
export const unsuppliedColumns = (): string[] => {
  const supplied = new Set<string>([...BASE_COLUMNS, ...DATA_BLOCKS.flatMap((b) => b.columns), ...DERIVED_COLUMNS.map((d) => d.column)]);
  const bad = new Set<string>();
  for (const s of SIGNALS) if (s.pass.kind === "expr") for (const w of identifiers(s.pass.expr)) if (!DQL_WORDS.has(w) && !supplied.has(w)) bad.add(`${s.id}: ${w}`);
  return [...bad];
};

// L1 also returns a few counts alongside its score, for display. Only those the level actually computes.
const L1_DISPLAY_COLUMNS = ["serviceCount", "hostCount", "k8sCount", "logCount"];

export const bulkQueryForLevel = (levelId: string, model: MaturityModel = DEFAULT_MODEL): string => {
  const n = levelId.slice(1);
  const used = columnsUsedByLevel(levelId, model);
  const blocks = DATA_BLOCKS.filter((b) => b.columns.some((c) => used.includes(c)));
  const fills = blocks.flatMap((b) => b.fill).map((c) => `    ${c} = if(isNull(${c}), 0, else: ${c})`);
  const derived = DERIVED_COLUMNS.filter((d) => used.includes(d.column)).map((d) => d.line);
  const provided = new Set<string>([...BASE_COLUMNS, ...blocks.flatMap((b) => b.columns)]);
  const out = [`${APP_ID}`, `l${n}Score`, ...(levelId === "L1" ? L1_DISPLAY_COLUMNS.filter((c) => provided.has(c)) : [])];
  const parts = [
    `fetch dt.entity.service
${appIdFromEntityTags()}
${expandAppId()}
| filter stringLength(${APP_ID}) <= ${ID_MAX}
| summarize serviceCount = count(), by:{${APP_ID}}
${catalogRowsAppend("serviceCount")}
${excludeInactiveApps()}`,
    ...blocks.map((b) => b.lookup()),
    ...(fills.length ? [`| fieldsAdd\n${fills.join(",\n")}`] : []),
    ...derived,
    `| fieldsAdd l${n}Score =\n${scoreExpression(levelId, model)}`,
    `| fields ${out.join(", ")}`,
  ];
  return parts.join("\n");
};

// The five queries of the built-in model, as the leaderboard and the daily snapshot use them.
export const BULK_L1_QUERY = bulkQueryForLevel("L1");
export const BULK_L2_QUERY = bulkQueryForLevel("L2");
export const BULK_L3_QUERY = bulkQueryForLevel("L3");
export const BULK_L4_QUERY = bulkQueryForLevel("L4");
export const BULK_L5_QUERY = bulkQueryForLevel("L5");

// ── Readiness probes ──
// One read-only DQL query per measurable input, behind the Readiness page. Each returns a few small
// aggregate rows (`total`, `ok`, sometimes `kind`), never entity names or log lines. Windows and
// sampling are chosen to bound cost; the page runs them only when asked. Interpretation (what counts as
// ready) lives in ui/app/readiness/registry.ts; the queries stay here so they can reuse the resolver
// above and be run from a script for testing.
const resolvedFlag = `| fieldsAdd resolved = arraySize(${APP_ID}) > 0`;

export const READINESS_QUERIES = {
  // IN-01: share of services and hosts that resolve to an application ID (by tag or by the application ID map).
  resolution: `fetch dt.entity.service
${appIdFromEntityTags()}
${resolvedFlag}
| summarize total = count(), ok = countIf(resolved)
| fieldsAdd kind = "services"
| append [
    fetch dt.entity.host
    | limit 100000
    | filter lifetime[end] > asTimestamp(now()-2h)
    ${appIdFromEntityTags()}
    ${resolvedFlag}
    | summarize total = count(), ok = countIf(resolved)
    | fieldsAdd kind = "hosts"
  ]`,

  // IN-02: CMDB rows (active applications) that carry a tier.
  cmdb: `${LOAD.cmdb}
| filter operational_status != "Retired"
| summarize total = count(), ok = countIf(isNotNull(business_criticality) and trim(business_criticality) != "")`,

  // IN-03: rows in the application ID map.
  map: `${LOAD.appciMap}
| summarize total = count()`,

  // IN-04: sampled recent logs that resolve to an application, by the tag of the entity they come from or by a tag-key attribute (about 1 in 1000 is read).
  logs: logsAttributionQuery(),

  // IN-05: Kubernetes clusters whose name starts with a known application ID (the way the L1 check matches them).
  k8s: `fetch dt.entity.kubernetes_cluster
| fields name = entity.name
| fieldsAdd prefix = lower(arrayFirst(splitString(name, "-")))
| lookup [
    ${LOAD.cmdb}
    | fieldsAdd p = lower(${APP_ID})
    | fields p
  ], sourceField:prefix, lookupField:p, fields:{matched = p}
| summarize total = count(), ok = countIf(isNotNull(matched))`,

  // IN-06: cloud resources (AWS, Azure, GCP) that carry an `ApplicationCI` tag or label.
  cloud: `smartscapeNodes "AWS*"
| fieldsFlatten \`tags:aws\`, fields:{${CLOUD_FIELD}}
| append [
    smartscapeNodes "AZURE*"
    | fieldsFlatten \`tags:azure\`, fields:{${CLOUD_FIELD}}
  ]
| append [
    smartscapeNodes "GCP*"
    | fieldsFlatten \`tags:gcp_labels\`, fields:{${CLOUD_FIELD}}
  ]
| summarize total = count(), ok = countIf(isNotNull(${CLOUD_FIELD}))`,

  // IN-07: active RUM applications and synthetic tests that resolve to an application ID.
  rumSynthetic: `fetch dt.entity.application, from:now()-1000d
| filter lifetime[end] > now()-7d
${appIdFromEntityTags()}
${resolvedFlag}
| summarize total = count(), ok = countIf(resolved)
| fieldsAdd kind = "RUM apps"
| append [
    fetch dt.entity.synthetic_test
    ${appIdFromEntityTags()}
    ${resolvedFlag}
    | summarize total = count(), ok = countIf(resolved)
    | fieldsAdd kind = "synthetic tests"
  ]`,

  // IN-12: critical-services seed rows that resolved to a Dynatrace entity.
  seed: `${LOAD.criticalServices}
| summarize total = count(), ok = countIf(entity_ids != "-")`,

  // IN-13: deployment events, and how many resolve to an application (by entity tag, or the older application_ci field).
  deployments: `fetch events, from:now()-30d
| filter event.type == "CUSTOM_DEPLOYMENT"
${deploymentIdArrayLines()}
| summarize total = count(), ok = countIf(arraySize(${APP_ID}) > 0)`,

  // IN-14: finished SDLC validation events (Site Reliability Guardian runs).
  srgEvents: `fetch events, from:now()-30d
| filter event.kind == "SDLC_EVENT" and event.type == "validation" and event.status == "finished"
| summarize total = count()`,

  // IN-16: Automation workflows (that ran) whose title resolves to an application ID, by code or by map.
  workflows: `fetch dt.system.events, from:now()-30d
| filter event.provider == "AUTOMATION_ENGINE"
| filter event.kind == "WORKFLOW_EVENT" and event.type == "WORKFLOW_EXECUTION"
${appIdFromWorkflowTitle()}
| fieldsAdd resolvedWf = if(isNotNull(${APP_ID}), 1, else: 0)
| summarize resolvedWf = max(resolvedWf), by:{wfId = \`dt.automation_engine.workflow.id\`}
| summarize total = count(), ok = sum(resolvedWf)`,

  // IN-15: workflows named for alert routing (the L3 convention), plus workflows that call ServiceNow.
  alertRouting: `fetch dt.system.events, from:now()-30d
| filter event.provider == "AUTOMATION_ENGINE" and event.kind == "WORKFLOW_EVENT" and event.type == "WORKFLOW_EXECUTION"
| summarize total = countDistinct(\`dt.automation_engine.workflow.id\`), ok = countDistinct(if(matchesValue(\`dt.automation_engine.workflow.title\`, "* Production Dynatrace Alerts"), \`dt.automation_engine.workflow.id\`))
| fieldsAdd kind = "named"
| append [
    fetch dt.system.events, from:now()-30d
    | filter event.provider == "AUTOMATION_ENGINE" and event.type == "ACTION_EXECUTION"
    | filter \`dt.automation_engine.action.app\` == "dynatrace.servicenow"
    | summarize total = countDistinct(\`dt.automation_engine.workflow.id\`)
    | fieldsAdd kind = "servicenow"
  ]`,

  // IN-17 and IN-18, from one scan: Davis problems, and how many are on a non-default alerting profile.
  problems: `fetch dt.davis.problems, from:now()-7d
| filter isNull(dt.davis.is_duplicate) or not(dt.davis.is_duplicate)
| fieldsAdd nonDefault = isNotNull(labels.alerting_profile) and toString(labels.alerting_profile) != "[\\"Default\\"]"
| summarize total = count(), ok = countIf(nonDefault)`,
} as const;

// The same probes for ONE application, so the Readiness page can tell an environment gap (the input exists
// nowhere) from an application gap (it exists elsewhere, not for this application). The application ID is interpolated
// into DQL, so it is checked first: anything but letters, digits, `_` and `-` matches nothing.
const safeAppId = (appId: string): string => (typeof appId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(appId) ? appId.toLowerCase() : "__invalid__");

export const readinessAppQueries = (appId: string) => {
  const a = safeAppId(appId);
  return {
    resolution: `fetch dt.entity.service
${appIdFromEntityTags()}
${expandAppId()}
| filter ${APP_ID} == "${a}"
| summarize total = countDistinct(id)
| fieldsAdd kind = "services"
| append [
    fetch dt.entity.host
    | limit 100000
    | filter lifetime[end] > asTimestamp(now()-2h)
    ${appIdFromEntityTags()}
    ${expandAppId()}
    | filter ${APP_ID} == "${a}"
    | summarize total = countDistinct(id)
    | fieldsAdd kind = "hosts"
  ]`,

    cmdb: `${LOAD.cmdb}
| filter lower(${APP_ID}) == "${a}"
| summarize total = count(), ok = countIf(isNotNull(business_criticality) and trim(business_criticality) != "")`,

    map: `${LOAD.appciMap}
| filter lower(${APP_ID}) == "${a}"
| summarize total = count()`,

    logs: logsOfAppTotalQuery(a),

    k8s: `fetch dt.entity.kubernetes_cluster
| fields name = entity.name
| filter lower(arrayFirst(splitString(name, "-"))) == "${a}"
| summarize total = count()`,

    cloud: `smartscapeNodes "AWS*"
| fieldsFlatten \`tags:aws\`, fields:{${CLOUD_FIELD}}
| append [
    smartscapeNodes "AZURE*"
    | fieldsFlatten \`tags:azure\`, fields:{${CLOUD_FIELD}}
  ]
| append [
    smartscapeNodes "GCP*"
    | fieldsFlatten \`tags:gcp_labels\`, fields:{${CLOUD_FIELD}}
  ]
${cloudTagIsApp(CLOUD_FIELD, `"${a}"`)}
| summarize total = count()`,

    rumSynthetic: `fetch dt.entity.application, from:now()-1000d
| filter lifetime[end] > now()-7d
${appIdFromEntityTags()}
${expandAppId()}
| filter ${APP_ID} == "${a}"
| summarize total = countDistinct(id)
| fieldsAdd kind = "RUM apps"
| append [
    fetch dt.entity.synthetic_test
    ${appIdFromEntityTags()}
    ${expandAppId()}
    | filter ${APP_ID} == "${a}"
    | summarize total = countDistinct(id)
    | fieldsAdd kind = "synthetic tests"
  ]`,

    seed: `${LOAD.criticalServices}
| filter lower(appId) == "${a}"
| summarize total = count(), ok = countIf(entity_ids != "-")`,

    deployments: `fetch events, from:now()-30d
| filter event.type == "CUSTOM_DEPLOYMENT"
${deploymentsOfApp(a)}
| summarize total = count()`,

    srgEvents: `fetch events, from:now()-30d
| filter event.kind == "SDLC_EVENT" and event.type == "validation" and event.status == "finished"
| fieldsAdd srgAppId = lower(splitString(splitString(dt.srg.tags, "\\"${CLOUD_TAG}\\":[\\"")[1], "\\"")[0])${canonNL("srgAppId")}
| filter srgAppId == "${a}"
| summarize total = count()`,

    workflows: `fetch dt.system.events, from:now()-30d
| filter event.provider == "AUTOMATION_ENGINE"
| filter event.kind == "WORKFLOW_EVENT" and event.type == "WORKFLOW_EXECUTION"
${appIdForWorkflowTitle(a, "wfCode")}
| filter wfCode == "${a}"
| summarize total = countDistinct(\`dt.automation_engine.workflow.id\`)`,

    alertRouting: `fetch dt.system.events, from:now()-30d
| filter event.provider == "AUTOMATION_ENGINE" and event.kind == "WORKFLOW_EVENT" and event.type == "WORKFLOW_EXECUTION"
| filter matchesValue(\`dt.automation_engine.workflow.title\`, "* Production Dynatrace Alerts")
| filter lower(arrayFirst(splitString(\`dt.automation_engine.workflow.title\`, " "))) == "${a}"
| summarize total = countDistinct(\`dt.automation_engine.workflow.id\`)`,

    problems: `fetch dt.davis.problems, from:now()-7d
| filter isNull(dt.davis.is_duplicate) or not(dt.davis.is_duplicate)
${appIdFromProblemTags()}
| filter appId == "${a}"
| fieldsAdd nonDefault = isNotNull(labels.alerting_profile) and toString(labels.alerting_profile) != "[\\"Default\\"]"
| summarize total = count(), ok = countIf(nonDefault)`,
  } satisfies Record<keyof typeof READINESS_QUERIES, string>;
};
