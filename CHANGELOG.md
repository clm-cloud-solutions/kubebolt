# Changelog

All notable changes to KubeBolt are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.9.1] — 2027-01-01

The Overview counts only pods that exist, and Fleet's agent chip opens its
update. A drop-in patch over 2.9.0: no migration, no new chart values, and the
agent stays at 1.4.12.

### Fixed

- **The Overview counts only pods that exist.** "Used" in Resource efficiency
  added up every pod deleted since the API started: the Metrics Server cache
  never removed one, and the Overview summed it whole. A cluster with churn
  read many times its requests and its capacity, and Kobi read the same
  figures. The cache drops what successful reads have not returned for 2
  minutes, and the Overview adds up the pods that exist (`podUsageTotals`).
- **Fleet's agent chip opens its update** instead of entering the cluster, and
  names the step: «Agent 1.4.10 → 1.4.12». A live cluster's card says since
  when its agent is connected.

## [2.9.0] — 2026-12-18

Home's verdict counts open critical insights, an insight links to its object,
a crash loop stays one episode, and Kobi's exported conversations keep what
each step read. Reliability and Cost no longer disappear on a cluster without
Hubble or OpenCost, and Security without a scanner says what each one would
bring. Agent 1.4.12 waits for its cluster's identity instead of reporting
`local`, and the API refuses an agent that does not know its cluster. Built on
Go 1.26.12.

This is a drop-in upgrade over 2.8.1: there is no migration and the chart has
no new values. One thing to check: an agent that had reported its cluster as
`local` is refused (see Upgrading in `docs/releases/v2.9.0.md`).

### Added

- **Reliability and Cost are never hidden.** Both tabs used to disappear on a
  cluster without Hubble or OpenCost. They stay, with a «needs Hubble» /
  «needs OpenCost» chip, and their page draws its own structure
  (`MissingAddonView`): each KPI and panel by its title and what it would
  answer, «—» where a figure goes, a message in each empty panel, and a card
  with what the add-on brings and how to get it. Never an invented number.
- **Security without a scanner** shows the same structure instead of KPIs at
  zero. The card names Trivy Operator, Kyverno and Falco with what each fills,
  and each lens says which scanner feeds it.
- **An insight links to its object**: the name inside the Insights card's
  message (`splitAtResource`), and the resource line of an episode's detail,
  which switches to the episode's cluster first.
- **Kobi's export keeps each tool's arguments**, short ones on the step's line
  and long ones in a JSON block (`conversationMarkdown`).

### Changed

- **Home counts open critical insights** in its verdict and in «Needs your
  attention»: one row per cluster with a critical insight open, from
  `/insights/summary`, that switches to that cluster and opens its Insights.
  Attention rows can name their cluster (`ClusterLink`). The «critical» card
  is security only and says so.
- **A crash loop is one episode.** `crashLoopRule` keeps the episode open
  between back-offs (`inCrashLoop`) until the container has run 10 minutes
  since its last crash, or the pod is gone; it used to resolve as
  «auto-recovered» and reopen on every restart.
- **An agent that does not know its cluster is refused** (finding #119):
  `cluster_id="local"` or none is refused before auto-registration, instead of
  being registered as a second cluster under the real one's name. Agents below
  1.4.12 show «update recommended».
- **Amber text has its own shade on the light theme**, and solid amber buttons
  carry dark text (`status-warn-ink`) in both themes. Overview notices share
  one compact shape.

### Fixed

- **The cluster menu no longer names its cluster over Overview.** The name sat
  right above Overview, looked like a link and was not one, so a click meant
  to go back to the dashboard could land on it. The menu now opens with
  «Home», a divider and Overview; the topbar selector and the page header
  name the cluster.
- **Resolutions read in words**: «auto-recovered» and «rule changed», never the
  stored code (`resolutionLabel`).
- **«New session with summary» says a refusal as the chat does,** and chat and
  compact read at most 16 MiB of conversation (413 past it).
- **Ask Kobi from an insight names the object once** («Pod default/api-7d9»,
  not «default/Pod/default/api-7d9»).

### Security

- **Go 1.26.12** for CVE-2026-97044, CVE-2026-97047, CVE-2026-97048,
  CVE-2026-97049 and CVE-2026-97053 (HIGH), in the API, web and agent images.
- **`golang.org/x/net` 0.64.0** (CVE-2026-97044, CVE-2026-97047) and
  **`go-openapi/swag` 0.27.1** (CVE-2026-85280).
- **Third-party images, waived until 2027-01-15** in `.trivyignore-thirdparty`:
  VictoriaMetrics and vmagent v1.157.0 (six Go 1.27.4 CVEs, no fixed release
  yet), and the Azure MCP Server sidecar 4.0.0-beta.9 (busybox and openssl
  CVEs not reachable in its use; the pin moves in January).

## [2.8.1] — 2026-12-02

Right-sizing recommends values that keep what workloads use, and a plan
raises what is too low as well as lowering what is too high. The menu says
how to move between Home and a cluster, and the Nodes page names each node's
pool. The web moves to React Router 7, past CVE-2026-139998, and the Azure MCP
Server sidecar to 4.0.0-beta.9.

This is a drop-in upgrade over 2.8.0. There is no migration and the chart has
no new values. The agent stays at 1.4.11.

### Fixed

- **The menu says how to move between Home and a cluster.** Inside a cluster
  the only way back was a small «Fleet» crumb in the topbar, and it led to
  Fleet, not Home; from Home, nothing in the menu said how to enter a cluster.
  The cluster menu now opens with «Home» and names its cluster over the menu,
  and the crumb reads «Home». The global menu lists the clusters, worst first
  with their warnings and the last one opened marked, each one click from its
  Overview, and «All clusters» opens Fleet. From Home the cluster selector
  reads «Clusters», is wider, and marks the last one opened, and Your fleet's
  rows say «Open» under the pointer.

- **The Nodes page names each node's pool.** A cluster with two EKS node
  groups showed its nodes with no way to tell them apart. Each node now
  carries its pool (EKS node group, AKS or GKE node pool, Karpenter
  NodePool), read from its labels by the same rule the plans use: on the
  cards, in a Pool column of the table, in the node's detail and in Kobi's
  node listing. With two or more pools, a filter narrows the list to one,
  kept in the address so a filtered view can be shared.

- **A pod that has just started no longer inflates right-sizing.** The
  busiest pod's CPU P95 over a few samples is its start-up burst: a pod an
  hour old read 98m where it uses 8m, and set its workload's request to
  120m. Only pods with at least the minimum history (the same setting the
  cluster needs) count, for the CPU P95, the memory P95 and the peak; a
  workload none of whose pods has it yet gets no recommendation. The
  measured usage is rounded up as well: rounded to the nearest, a CPU P95
  of 100.226m read as 100m and its new request came out at 120m, under the
  120.27m the rule asks for.

- **Right-sizing raises a request the pods exceed by a quarter, however small
  the raise.** A raise under 50m / 100Mi per pod was never suggested, so a
  container using 1.9× a 64Mi request went unflagged: raising it was 76Mi.
  Under memory pressure such a pod is the first one evicted, whatever the
  size. A raise is now suggested when it reaches the floor or when the usage
  is 25 % or more over the request; cuts keep the floor.

- **Right-sizing no longer recommends values under what workloads use.** A plan
  reviewed against 30 days of usage held its measurements, but its rules cut
  too far: values under a pod's own P95 or peak, a memory request cut to 10Mi,
  near-limit and under-requested workloads not flagged.
  - Each container is measured on the busiest pod of its workload: its CPU P95
    and its memory peak over 7 days. The engine used to sum every pod and divide
    afterwards, so a DaemonSet got its pods' average, and a pod with two
    containers was left out. Every value is per pod and per container, the same
    in Capacity, Cost, Kobi and Plans.
  - A memory request covers the peak + 15 %, CPU stays at P95 × 1.2, rounded up
    (never to the nearest), never under 25m / 32Mi. One step lowers a request by
    half at most.
  - A request the pods already exceed is raised, in the engine, the screens and
    the plans (medium risk). A right-sizing plan fits requests both ways and may
    reserve more than it frees: the plan's view, the plans list and Kobi's card
    show what it frees and what it adds side by side, never netted, and a plan
    that reserves more no longer invites a consolidation plan. Kobi presents it
    the same way.
  - Capacity's right-sizing list shows one pod's values as a manifest takes them
    («Memory request 64 → 250 Mi»), limits included; its tooltip explains each
    value and gives the total over the pods. A plan step's total says over how
    many pods, and memory reads in Mi and Gi everywhere.
  - A workload with no request or limit is still not a plan step (a step needs a
    value to roll back to), but its exclusion now gives the first values the
    engine suggests instead of saying it has none.
  - Right-sizing reads the 7 days of usage at most once an hour per cluster,
    in the background: a page no longer waits on those queries (measured at
    about 2.75 s of VictoriaMetrics on an 800-pod cluster) except the first
    time a cluster is read, and readers arriving together share one read.
    Requests and limits are read live, so an applied step shows on the next
    read. Its queries have their own client (`rightsizing`) with its own
    timeout, apart from the dashboards' 15 s.
  - A right-sizing plan's observed impact heads with what the plan changed;
    the cluster's bill rides beside it as context, its run-rate before and
    after with the nodes on each side («5 → 8 nodes»). Comparing a 7-day
    average before export with the window after counted every node that came
    or went in between as the plan's doing. The bill's path reads «the bill
    today» as the run-rate too, the last hour's cost at a month's rate, as
    the Cost tab does.
  - A plan's measured impact counts what its raised requests reserve more,
    apart from what it freed: the observed impact compares both with the
    estimate, OpenCost's allocation reads before → after (a raise is not idle
    capacity), and a bill that did not fall is no longer «no saving yet» for a
    plan that raises. Its figures say over how many pods they add up, with a
    bar per resource and direction against its estimate. Until a plan is
    done, the card shows how much of the plan's estimate the steps measured
    so far reached, marked as partial, instead of a fixed seven-day counter.
  - Near-limit is usage at 80 % of the limit, per pod: it used to also need the
    usage within 100Mi of the limit, summed over the pods.
  - An Argo CD label naming an Application the cluster does not have no longer
    makes Argo CD the owner: the next marker decides, with a note in the plan.

- **A plan's Helm export places what it can and says why it cannot.**
  - A workload changed outside Helm, so the cluster runs a value the
    release's values do not hold, is no longer left «not placed»: the step's
    value goes in the values file like any other, in the block that names
    the workload, with a line that says what the cluster runs and what the
    values say.
  - Two identical blocks no longer tie when one sits under a section that is
    turned off (`enabled: false`), as the OpenCost chart's exporter and UI do.
  - The export ends with what the plan left out, each with its reason, as the
    plan's view shows it.

- **Plans, the insight history and Kobi name a cluster no agent connects.** A
  cluster's name was read only under its agent context, so the cluster a Helm
  install runs in, or a kubeconfig context, showed by its UID. It now shows
  the name it was given, else its context's name.

### Security

- **The web moves to React Router 7.** `react-router-dom` 6.30.6 carried
  CVE-2026-139998 (HIGH, a ReDoS in `matchPath` / `matchRoutes`), fixed only
  from 7.18.3: the 6.x line has no fix. It goes to 7.18.5 (published
  2026-10-27), which brings `cookie` 1.1.1 and `set-cookie-parser` 2.7.3 and
  drops `@remix-run/router`; none of them runs an install script. Routes and
  imports do not change: the app uses only `BrowserRouter`, `Routes`, `Route`,
  the links and the hooks, all still imported from `react-router-dom`.
- **The Azure MCP Server sidecar moves to 4.0.0-beta.9, with three waivers.**
  The Trivy DB of 2026-12-02 flags the beta.6 image with three HIGH Alpine
  CVEs: busybox CVE-2026-140044 and openssl CVE-2026-107494 /
  CVE-2026-124709. beta.9, the newest release at least two weeks old, carries
  the same packages, so the three are waived in `.trivyignore-thirdparty`
  until 2026-12-16. Neither path is reachable in the sidecar: it never runs
  busybox's HTTP daemon, and it has no QUIC. Run side by side, beta.6 and
  beta.9 list the same tools and answer every command Kobi's allowlist lets
  through the same way; beta.9 only adds two trace-analysis commands to
  `monitor`, outside the allowlist. The chart, the compose file, the setup
  guide's `npx` command and the API's reviewed version move together. The
  sidecar is off by default.

## [2.8.0] — 2026-11-30

Kobi Plans reaches its first release as a Preview, with right-sizing plans
from end to end. Each person gets a notifications bell, and more of KubeBolt
fits on a laptop screen.

This is a drop-in upgrade over 2.7.4. There is no migration: the new BoltDB
buckets are created at boot. The chart has no new values, and the agent stays
at 1.4.11.

### Added

- **Kobi Plans (Preview): right-sizing plans.** Kobi drafts a plan, a set of
  changes that comes from a deterministic engine. A person reviews it,
  exports it, applies it, and KubeBolt verifies it. It lives at `/plans`, in
  the chat's plan card, and under Plans in the sidebar.
  - A plan sets requests and limits per container from the P95 of the last
    7 days.
  - It says what it leaves out and why: what the cloud provider or an
    operator manages, an HPA's target, a workload with too little history, a
    workload already in another live plan.
  - It rates each step's risk, for example a StatefulSet, a fail-closed
    admission webhook, or leaving the Guaranteed QoS class.
  - Each change is exported where its owner keeps it (kubectl, a Helm values
    file, or words for Argo CD and Flux), and the export includes its
    rollback.
  - A person can set their own values for a step, within the range the
    engine allows.
  - A step applied outside KubeBolt is found applied. A day after it is
    applied it is checked: the rollout finished, there were no OOM kills and
    no restarts, and the P95 stays under 80 % of the limit. A week later its
    impact is measured against the baseline taken at export.

  What a plan frees is capacity at list prices, never savings: the bill falls
  only when nodes or disks go. Money is in OpenCost's currency.
  Consolidation plans, node-shape plans and the bill's path come with
  KubeBolt Cloud and Enterprise.

  This is its first release, with no use behind it yet, so it is marked
  Preview. It moves to Beta when it has sustained use and a settled shape.
  Cost stays Beta.
- **A notifications bell for each person**, in the topbar on every page. It
  holds:
  - a Kobi Plan whose check failed, or that verified;
  - a cluster that lost contact for 5 minutes, and when it is back;
  - a critical insight. Past five within a minute, the rest of the run is
    one notice that counts them, and a notice reads «Resolved» once its
    insight resolves.

  Each person turns these on and off in Account settings › Notifications.
  The bell lives only in the app: it sends no email, and the notification
  channels (Slack, Discord, email) keep working as before. The count is
  polled every 30 s. A notice is kept 30 days after its last change
  (`KUBEBOLT_NOTIFICATIONS_RETENTION_HORIZON`).
- **Account settings** (`/settings`, in the sidebar's Account group and the
  avatar menu) has three tabs:
  - Profile;
  - Security, the password change;
  - Notifications, with the bell's categories.
- **Nodes and Clusters can be read as a table**, as Fleet already could. A
  toggle switches between grid and table and is remembered per page. The
  Clusters table shows every cluster's nodes and pods and has the same
  actions as the cards.
- **More fits on a laptop screen.** The density button beside the theme
  switch has three settings:
  - **Auto** scales the whole app down on windows smaller than
    1680 × 1050, as the browser's own zoom would, to as little as 85 %;
  - **Comfortable** always keeps full size;
  - **Compact** is always at 85 %.

  Text never goes below 11 px. The first time Auto scales a browser's view
  down, a notice says so and offers «Show full size». Scaling needs Chromium
  128+ or Firefox 126+; Safari stays at full size.

### Fixed

- **The Cost tab prices disks by their size and no longer adds network prices
  up as cost.** OpenCost's `pv_hourly_cost` and egress prices are prices per
  GiB, not costs.
  - A disk was shown at the price of one GiB. It is now price × size: one
    install showed $0.20/mo for disks that cost $3.88/mo.
  - The four egress prices were added to the load balancers' cost, a phantom
    of about $135/mo on kind. Egress needs the bytes each pod sends, which
    KubeBolt does not collect, so egress is no longer shown.
  - Load balancers and the provider's management fee are listed on their
    own.
  - The run-rate card says that OpenCost prices at list prices, without
    Savings Plans, reservations or committed use discounts.
- **The insights engine fires its notification hooks after it releases its
  lock** (finding #108). Before, a slow hook held every evaluation and every
  reader of the engine. In the Enterprise edition, a hook that reads the
  cluster manager could wedge the API. This edition's hook never read the
  manager, but the engine is the same in both, and now so is the fix.

## [2.7.4] — 2026-11-25

VictoriaMetrics and vmagent move to v1.157.0, built on a Go that fixes
CVE-2026-97054. Drop-in, no migration; agent 1.4.11 only moves its vmagent.
Full note: [docs/releases/v2.7.4.md](docs/releases/v2.7.4.md).

### Security

- **VictoriaMetrics and vmagent v1.157.0-scratch** (the chart, the compose
  file and the agent chart). v1.157.0 is built on Go 1.27.4, which fixes
  CVE-2026-97054 (net/http, an HTTP/1 server could read past
  `MaxBytesReader`'s limit; HIGH); v1.156.0 was built on 1.27.3. The waiver in
  `.trivyignore-thirdparty` is removed, and the file has no entries.

### Changed

- **Agent 1.4.11** is the same agent with the new vmagent pin; vmagent runs
  only with `scrape.enabled=true`. KubeBolt lists 1.4.11 as the latest agent:
  clusters on 1.4.10 read *update available*, with no reason to upgrade now.

## [2.7.3] — 2026-11-23

The WebSocket access token leaves the URL, a connected cluster says how long
it has been connected, and a finished pod is not a warning. Drop-in, no
migration; the agent stays on 1.4.10.
Full note: [docs/releases/v2.7.3.md](docs/releases/v2.7.3.md).

### Security

- **The WebSocket access token leaves the URL.** The web sends it as a
  subprotocol (`base64url.bearer.kubebolt.io.…`, next to `kubebolt.v1`) on
  `/api/v1/ws` and `/ws/exec`, so a proxy's access log can no longer write it.
  The server selects `kubebolt.v1` and never echoes the token. `?token=` is
  still accepted for cached web bundles, with a one-time warning.

### Changed

- **A connected cluster says how long it has been connected.** `GET /clusters`
  returns `connectedSince` for a connected cluster and `lastSeen` only for one
  that is not; `lastSeen` used to carry the agent's registration time, so a
  cluster reporting right now read "live 2d". Fleet reads
  "live · connected 2d".

### Fixed

- **A finished pod is not a warning.** A pod in phase `Succeeded` (a Job's, or
  one a node shutdown stopped cleanly and its ReplicaSet left behind) no
  longer turns a namespace tile amber or red: it is counted apart and drawn
  neutral. Its READY `0/1` in the pod list is neutral too. A `Failed` pod
  still counts as not ready.

## [2.7.2] — 2026-11-22

A store that does not answer is not a bad credential, and insights survive an
unreadable store. Drop-in, no migration; the agent stays on 1.4.10. Full
note: [docs/releases/v2.7.2.md](docs/releases/v2.7.2.md).

### Fixed

- **A token store that does not answer is a 503, not a rejected credential.**
  API keys, `remote_write` (which Prometheus drops on 401, and which permissive
  mode filed under the default tenant), Falco's ingest and the agents' gRPC
  channel now answer 503 with `Retry-After` (`Unavailable` on gRPC).
- **Insights survive an unreadable store.** A failed read no longer opens a
  second episode and notifies again, rewrites an episode's history, or leaves
  the rule policies on factory defaults until a policy changes.
- **Expired refresh tokens are pruned** by the hourly retention pass.

### Added

- **`GET /health/db`** for an external monitor: whether the API reaches its
  database (here, always ok; the stores are in process).

## [2.7.1] — 2026-11-22

Kobi reads a request once, an Endpoints edit Kubernetes would undo is
refused, and shutdown drains first. Drop-in, no migration; the agent stays on
1.4.10. Full note: [docs/releases/v2.7.1.md](docs/releases/v2.7.1.md).

### Fixed

- **Kobi reads requests, limits and allocatable once** when both
  kube-state-metrics and the bundled OpenCost publish them; a sum doubled
  them, and Kobi compared usage against twice the request. A metrics-only
  overview reads allocatable and volume claims once.
- **An EndpointSlice a Kubernetes controller writes is refused on save** with a
  409 that names where to edit: the Service, or the core `Endpoints` a mirrored
  slice copies, now editable as `coreendpoints`.
- **The agent upgrade command names the agent's own release and namespace**,
  and the cost source to drop when both OpenCost paths are on.
- **Drains are keyed by org, cluster and node**: same-named nodes in two
  clusters no longer refuse each other's drains, and re-attach and cancel find
  only the caller's own. Stopping a port-forward requires its org, and with
  auth disabled the port-forward list is no longer empty.
- **Shutdown drains HTTP first** (`KUBEBOLT_SHUTDOWN_TIMEOUT`, 20 s), records
  the close of open terminals and port-forwards, and only then lets the agents
  go.

### Changed

- **Kobi's panel takes the look of kubebolt.io's chat**, and its face follows
  what Kobi does.
- **Metric names have a class** (core, custom, unknown) in a shared catalog,
  by exact name. Nothing gates or counts by it in this edition.

## [2.7.0] — 2026-11-21

An out-of-date agent says so, a cloud operation can be stopped without a
release, and OpenCost's cost arrives whole and once. Drop-in, no migration;
the agent moves to 1.4.10, whose chart refuses two sources of cost and whose
default limits rise to 256Mi / 500m. Full note:
[docs/releases/v2.7.0.md](docs/releases/v2.7.0.md).

### Added

- **KubeBolt says when a cluster's agent is out of date, why, and how to
  upgrade it.** A cluster is judged by its oldest live agent: current,
  *update available*, or *update recommended* when a newer release fixes
  something it gets wrong (today, below 1.4.9: pod network stored twice below
  1.4.8, Hubble flow keys never forgotten below 1.4.9). Clusters shows a chip
  that opens the reasons and the `helm upgrade … --reset-then-reuse-values`
  command, built by the server, with what to check first (kubectl's current
  context, another release name or namespace, a release installed with a full
  copy of the values file, ArgoCD or Flux). Fleet tags the cluster, Home lists
  it under *Needs your attention*, and `GET /clusters` carries `agentUpdate`.
  Kobi's `list_clusters` says it and gives the same command; it never upgrades
  the agent. Agents before 1.4.4, which all report `1.0.0`, show as *before
  1.4.4*.
- **Administration › AI › Blocked operations stops a cloud connector
  operation without a release.** One list per connector: AWS
  `service.operation`, the Azure command, the GCP tool; `x.*` blocks a prefix
  and `*` pauses the connector. It applies from the next call; a blocked call
  is never sent and is audited with result `blocked`. An entry that blocks
  nothing is refused with a 400. When the list cannot be read, every
  connector call is refused. `GET`/`PUT /admin/settings/blocked-operations`,
  admin, audited with the settings subtree.
- **An alert when Kobi keeps asking for what it may not do.**
  `kubebolt_kobi_mcp_refusals_total{tenant_id, consumer, connector, reason}`
  counts what the gateway refuses before the provider (`tool_not_allowed`,
  `input_refused`), and `KobiKeepsAskingForWhatItMayNotDo` (group
  `kubebolt-kobi`) fires at 5 or more in an hour on one connector. The series
  start at 0, so the first burst alerts too.
- **Each row of Home's *Needs your attention* says where it comes from**: a
  labelled icon, *Cluster* or *Security*, in a column of its own.

### Changed

- **A cloud call the per-minute budget held back reads as a limit, not a
  failure.** It is `rate_limited`: amber, with a clock, *Not read — cloud call
  limit: 120/min, 30 at once*, counted among the reads that could not be made
  and stored with the conversation. Kobi is told both numbers. The connector
  budget is keyed per consumer; in this edition only Kobi uses it, so its 120
  a minute is unchanged.
- **Refused and held-back connector calls are not errors.** They count as
  `not_sent` and `rate_limited` in `kubebolt_kobi_copilot_tool_results_total`,
  so the AI Health charts no longer show them as failing tools.
- **OpenCost series nothing reads are dropped at the agent door.** What
  arrives with `source="opencost"` and is neither a cost family nor `kube_*`
  is dropped, whatever the agent's version, and counted as
  `kubebolt_agent_grpc_dropped_series_total{reason="opencost_unread"}`. The
  13 cost families live in one list (`packages/shared/costmetrics`) for the
  API and the agent.

### Fixed

- **The action history's class filter fills its page.** `GET
  /admin/actions?class=…` read the newest `limit` records and then dropped
  the other class, so `?class=mutation` behind a busy hour of terminals and
  cloud calls came back empty. The stores now apply the class before the
  limit (`audit.Store.ListOrgClass`); a record written before records carried
  a class reads as a mutation.
- **A role STS will not let KubeBolt assume** reads *STS AssumeRole refused
  KubeBolt (AccessDenied)* on Kobi's card instead of the AWS SDK's text, which
  stays in the log; the call counts as `unauthorized`. Card reasons drop the
  `[KubeBolt]` mark meant for the model.
- **The access trail names a connector call's operation** when the call
  reached the provider and failed, and when it was held back or blocked.
- **Kobi's AWS investigation procedure** comes with the first call that
  reaches the cloud, not with one that was refused or held back.
- **Cluster cards take their columns from the width the page has.** Next to
  Kobi's panel they ran past their edge.
- **Agent 1.4.10**: OpenCost's cost arrives whole and once (promread asks for
  every cost family and gives them OpenCost's own `exported_*` labels back;
  scrape mode keeps them; the exporter forwards only them and `kube_*`), the
  chart refuses `agent.promRead.cost.enabled` together with the OpenCost
  exporter, default limits 256Mi / 500m, a relayed body capped at a quarter
  of the memory limit, and Go 1.26.11. See the agent's changelog.

## [2.6.7] — 2026-11-19

A slow agent tunnel connects, and the terminal and the audit trail say what
happened. A fix release: no migration; the agent stays on 1.4.9. Full note:
[docs/releases/v2.6.7.md](docs/releases/v2.6.7.md).

### Fixed

- **The terminal says why a cluster refused it.** On a cluster whose agent
  runs in reader mode (the default), opening a terminal printed "agent-proxy
  SPDY: expected 101 Switching Protocols, got 403": the tunnel dropped the API
  server's answer. It now carries the API server's Status, like client-go
  does, and the terminal says that reader mode only reads and
  `rbac.mode=operator` opens a terminal (on a kubeconfig cluster: that its
  credentials may not exec).
- **A terminal the cluster refuses is not audited as opened.** The session's
  open record was written when the browser connected, before the exec stream
  was negotiated, so a refused exec read as a successful session. The open is
  now written when the stream runs; a refused stream leaves one open record
  with `result: error` and the cluster's reason.
- **The audit trail names the cluster a change was made on.** Cluster
  mutations and the cluster-scoped administration routes stamped every record
  with the cluster resolved from a background context, the install's default,
  rather than the one the request acted on. The resolver now receives the
  request's context; a mute records the cluster it silences, an unmute records
  none, and an access record the handler could not tie to a cluster no longer
  falls back to the default one.
- **A connect through an agent is no longer cut while a page is on its way.**
  The connect deadline counts from the last response, and one proxied request
  may take the whole request timeout (30s), but the deadline defaulted to 25s:
  a large cluster behind a slow tunnel failed its first connect. The default
  is now 60s, and the connect deadline and the stuck-agent watchdog are never
  applied below the request timeout + 5s, whatever is configured. The API
  logs a raised value and Settings › Agents & Ingest says what runs.

## [2.6.6] — 2026-11-19

Agent metrics survive a VictoriaMetrics restart, Kobi reads a connector's
first call by its own answer, and the Azure MCP Server sidecar moves to 4.0.
A fix release: no migration; the agent stays on 1.4.9. Full note:
[docs/releases/v2.6.6.md](docs/releases/v2.6.6.md).

### Fixed

- **A VictoriaMetrics restart no longer leaves a gap in agent metrics.** A
  batch the API fails to write for a passing reason (connection error,
  timeout, 5xx, 429) is held encoded, up to 64 MiB, oldest dropped first,
  and written again oldest first once VictoriaMetrics answers, with the
  samples' own timestamps (`agent/ingest_spool.go`, `SpoolingWriter`).
- **A connector's first call is read by its own answer.** The procedure
  Kobi puts in front of a connector's first answer made a failed first AWS
  call read as `not_found`, with the procedure's header as its reason
  (`WithoutConnectorSkill`).
- **A cluster whose events KubeBolt cannot list says so.** `GET /events`
  answers 403, the Events page shows *Access Restricted*, and Kobi gets a
  permission error. Before, the API returned a 500 and Kobi's tool hit a
  recovered panic.

### Changed

- **Kobi's `lastWrites` note treats a field manager name as a claim.** Any
  client can write with any manager name, so `kubebolt-autopilot` is no
  longer presented as proof that Autopilot made the write.

### Security

- **Azure MCP Server sidecar 4.0.0-beta.6** (chart and compose, by digest).
  The 3.0 line's Alpine image carried two HIGH CVEs (musl, zlib), and both
  waivers are removed from `.trivyignore-thirdparty`. If you pinned the
  sidecar image yourself, move it to 4.0.0-beta.6 with this release.
- **Go 1.26.11** for CVE-2026-97054 (net/http, an HTTP/1 server could read
  past `MaxBytesReader`'s limit; HIGH): the API, the single image and the
  krew/Homebrew binaries. VictoriaMetrics v1.156.0 carries it too, and no
  VictoriaMetrics release is built on a fixed Go yet: it is waived in
  `.trivyignore-thirdparty` until 2026-12-03. The bundled VictoriaMetrics
  runs as a ClusterIP Service that only the API calls.

## [2.6.5] — 2026-11-18

A large cluster connects behind a slow agent tunnel, Helm's release history
stays in the cluster until a view needs it, and the wait while a cluster
loads says how far it is. A fix release: drop-in, no migration; the agent
stays on 1.4.9. Full note: [docs/releases/v2.6.5.md](docs/releases/v2.6.5.md).

### Fixed

- **Helm's release history no longer crosses the agent tunnel at every
  connect and again every minute**. Helm keeps every revision
  of every release as a Secret holding the whole release (chart, values,
  rendered manifests). The Secrets cache downloaded all of them at connect,
  and the insight tick (every cluster, parked ones included) and the
  Overview/Applications cache listed them again, payload included, every
  minute. The Secrets cache now leaves Helm's storage out; lists and counts
  read its metadata, once a minute; a release's payload is read when
  something needs it — its latest revision, once, for the Applications list
  or for an insight about a failed or stuck release — and the detail view
  reads only that release. The Secrets list, a storage Secret's detail and
  the Overview's counts still show them. On a lab cluster with 10 releases,
  Secrets went from 7.1 MiB to 12 KiB per minute through the agent tunnel
  with the Overview open, and a loaded Applications list answers in under a
  millisecond (it took ~140 ms).
- **A Helm release's History tab spaces its columns.** Revision, status,
  chart and date ran into each other, and a long description (a failed
  upgrade's error) squeezed them further; the table now follows the
  Applications list's layout and wraps the description.
- **An agent short of memory says so, with the command that fixes it.** When
  a KubeBolt agent pod is OOMKilled or stays near its memory limit, the
  *OOMKilled* and *Memory Near Limit* insights give the `helm upgrade` that
  raises its limit (twice the current one, at least 256Mi; the promread
  pod's own values key; pinned to the chart version it runs) instead of the
  generic advice. The agent chart's default limits rise to 256Mi / 500m and
  the agent caps one relayed response at a quarter of its memory limit,
  answering with an error past it instead of being OOMKilled (agent
  changelog, next agent release). The Advanced setup's resource hints say
  the same.
- **Documentation links open kubebolt.io.** The integration catalog, Cost,
  Reliability and the add-cluster wizard linked guides in the GitHub
  repository; they now open the published docs (agent, Trivy, Kyverno,
  Falco, OpenCost, the Reliability tab). Reliability's link also pointed at
  an anchor the chart README does not have. The Prometheus remote_write
  cards and Ingest activity keep the repository guide until the site carries
  its `prometheus.yml` snippets, `retry_on_http_429`, limits and
  self-metrics queries.
- **A wizard's agent token stops working if no agent uses it within a week,
  and *Advanced setup* has a way back.** The onboarding and the add-cluster
  wizard issue a token on every attempt and none expired: each abandoned
  attempt left an ingest credential that worked until someone revoked it. A
  token those wizards hand over to copy now stops working after 7 days unless
  an agent uses it first; once one has, it keeps working. The wizards say
  until when, and Agents › Tokens shows it (*if unused, in 7d*). A token the
  API writes straight into the connected cluster's Secret (install,
  configure) has no such window. *Advanced setup* opened from the onboarding
  reuses the token the onboarding issued instead of issuing a second one,
  keeps the name, and has *Back to the simple setup*. The issue-token
  endpoint also honours the `ttlSeconds` it declared and ignored. Agents ›
  Tokens read a future expiry as "just now"; it now reads "in 6d".
- **A failed connect is not restarted by every request.** While a cluster's
  connect kept failing, every request for it (the UI polls every few
  seconds) started another full connect, each one restarting the initial LIST
  through the agent: hundreds of MB in minutes without ever connecting. After
  a failed attempt, requests now wait 30 s, then 1, 2 and 4 minutes, at most
  5, and are told why (`… (next attempt in 40s)`). An agent's Hello and an
  explicit switch to the cluster still try at once.
- **A large cluster behind a slow agent tunnel connects.** The connect and
  cache-sync timeouts were fixed deadlines, so a cluster whose objects take
  longer than that to arrive failed at the same point on every attempt while
  pages were still arriving. Both are now budgets of silence: a connect fails
  when nothing arrives from the cluster for that long (a successful response
  that is not a watch) and carries on while pages arrive, up to 10 minutes. A
  stuck agent still fails at the same point. Every failed attempt to start a
  cluster's background runtime is logged (`cluster runtime failed to
  connect`, with the reason); that path used to drop the error.
- **The wait while a cluster loads says how far it is, instead of a
  spinner.** While KubeBolt loads a cluster's
  cache — its first connect, after KubeBolt restarts, or after the connection
  was lost — its pages show what is happening and why the wait is worth it,
  the steps (agents, access, loading, first health check), a bar weighted by
  the objects that have arrived (the API server's `remainingItemCount`),
  the types loaded, the data received and its rate, the elapsed time, an
  Activity log, and the cluster's CPU and memory, which the agents ship
  before the cache has synced. Nothing about what the API serves changes:
  the cluster's views still open together when it is ready. New read-only
  `GET /clusters/progress`, which never starts or waits for a connect. A
  switch to a cluster KubeBolt already holds stays instant, without the
  card; the menu no longer shows the previous cluster's counts during a
  switch, and the state pill says *Connecting* instead of *Disconnected*.
- **A failed namespace LIST no longer scopes a cluster to guessed
  namespaces.** When a type was denied cluster-wide, the permission probe
  listed namespaces to look for namespace-level access, and on any error it
  fell back to `default`, `kube-system` and `kube-public` in silence. Through
  a slow agent tunnel the LIST could time out, and a large cluster connected
  with some types served from two namespaces: lists that looked complete and
  were not. The LIST is now retried; if it keeps failing those types stay
  without access (the views say so and the limited-access banner counts
  them). The common namespaces are tried only when the ServiceAccount may not
  list namespaces at all (403). The log names the types instead of counting
  them.

## [2.6.4] — 2026-11-18

A large cluster connects through its agent, and a burst of insights is one
notification. A fix release: drop-in, no migration; the agent stays on 1.4.9.
Full note: [docs/releases/v2.6.4.md](docs/releases/v2.6.4.md).

### Fixed

- **Namespaces on a large cluster.** The Overview's *Workloads by namespace*
  drew every namespace at once (131 on a test cluster) and pushed the rest of
  the page down: it now shows the first 12, the ones that need attention
  first, and *Show all* for the rest (saying how many hidden ones need
  attention). The Namespaces page asked for the list without a page, got the
  API's first 50 and had no way to the others while saying "50 total": it now
  pages 50 at a time like every other list, counts them all and filters by
  name.
- **A burst of insights is one notification, not hundreds.** When a cluster
  opens 5 or more insights within 60 seconds (its first evaluation, a
  reconnect after its episodes expired, a node failure), Slack, Discord and
  instant email get one summary once the cluster has been quiet for 30
  seconds (5 minutes at most, then a partial "still going" summary): the
  count by severity, every critical named (up to 10), every rule with its
  count and most affected namespaces. The first insights, sent before the
  burst was clear, are counted and marked. Below the threshold every insight
  is still sent at once. An hourly or daily digest with more than 20
  insights is summarised the same way. Summaries cannot be turned off; the
  thresholds come from `KUBEBOLT_NOTIFICATIONS_BURST_*` and
  `KUBEBOLT_NOTIFICATIONS_DIGEST_LIST_LIMIT` and can be moved, within fixed
  ranges, in Settings › Notifications › *Summaries*. The Notifications page
  is laid out by what each setting does: what is sent on the left, where it
  goes on the right.
- **The initial informer LIST is paginated.** The same `resourceVersion=0` made
  a large cluster's first LIST arrive as one body, too big for the agent's
  memory and for the tunnel's per-request timeout. It now arrives 500 objects
  at a time.
- **The informer cache audit no longer downloads every list.** It asked for one
  item with `resourceVersion=0`, which the API server answers from its watch
  cache while ignoring the limit, so every 5 minutes it pulled the full Pod,
  Deployment and ReplicaSet lists, through the agent on an agent-connected
  cluster: on a large cluster, enough to exhaust the agent's memory. It now
  reads the count from `remainingItemCount`, a few KB per type.
- **A cluster switch no longer tears down more than it should.** Switching
  clusters stopped every active port-forward and cancelled every in-flight
  drain; it now scopes that teardown (and the switch notification) to the caller
  itself, so another organization's forwards, drains and sockets are left alone.
  A switch to the cluster that is already active is now a no-op, so returning to
  a cluster view no longer closes the port-forwards you have open on it.
  Single-tenant installs are unaffected.
- **The active port-forward list is scoped to the caller.** `GET /portforward`
  returned every organization's forwards; it now returns only the caller's own,
  so one organization's indicator never shows another's tunnels. Single-tenant
  installs are unaffected.
- **Access-audit records carry the cluster the access reached.** Terminal,
  port-forward and pod file-read records stamped the install's default cluster
  rather than the one the access actually touched; they now record the resolved
  cluster.
- **Saving a secret store from the YAML editor keeps its inline credential.**
  The viewer hides a store's inline credentials, and the save wrote the
  placeholder back over them. A hidden value left as shown now keeps the
  stored one, as with Secrets; one edited while still hidden is refused,
  naming the field.

### Security

- The Helm release view shows a release's values and rendered manifest the way
  the YAML viewer shows the objects themselves: Secret values hidden, and
  credentials in the values hidden by name and shape.
- The pod file browser requires the Editor role, like the terminal.
- The audit trail and the API log no longer keep the values of environment
  variables changed with set-env, only their names and sources. Older records
  are cleaned at startup.
- Runtime events are filtered for credentials when stored and when read.
- An Argo CD Application's Helm values, parameters and plugin environment are
  hidden in the YAML view, in describe and to Kobi.
- Describe hides the ConfigMap values the YAML view hides.

## [2.6.3] — 2026-11-16

Kobi traces a rotated credential to its source through External Secrets, and
Home answers for the cluster it names. A fix release: drop-in, no migration;
the agent stays on 1.4.9. Full note:
[docs/releases/v2.6.3.md](docs/releases/v2.6.3.md).

### Fixed

- **Kobi can trace a rotated credential through External Secrets** (finding
  #91). Kobi could not read ExternalSecrets or their secret stores, so a Secret
  synced from a cloud store could not be traced to its remote key, and Kobi had
  to guess the secret's name. `get_resource_yaml` now reads them (v1, or v1beta1
  on older operators):
  - the remote key;
  - the store's provider and region;
  - whether the last sync worked, and when it last refreshed.

  These objects hold references only, and a store's inline credentials are
  hidden. Requires the chart's new read-only RBAC rule for
  `external-secrets.io`.
- **A credential error is no longer answered with a restart that changes
  nothing** (finding #86). Kobi had no procedure for a login that starts
  failing at a point in time, so a credential the cluster never received could
  be read as stale pods. The `credential-errors` procedure tells three causes
  apart:
  - pods holding a stale credential: a restart fixes it;
  - a cluster that never received the new one: a restart changes nothing, and
    the procedure points at the sync, including one that has stopped while
    still reporting Ready;
  - a source and a database that disagree.

  It names the change at its source: with the AWS connector, when the secret
  rotated and who rotated it, never its value.

- **A dependency behind an ExternalName Service is classified where it leads**
  (finding #88). The flows name such a dependency by the Service it was dialed
  through, so `get_external_connections` called it in-cluster and told Kobi not
  to use a cloud connector for it. An RDS database behind `shop-data/shop-db`
  was read that way. The chain is now followed to where it leaves the cluster,
  and the answer also names the cluster's own provider.

- **Home's links answer for the cluster they name** (finding #81). Home is a
  global page, but parts of it still answered for the selected cluster:
  - In «While you were away», an episode from another cluster now switches to
    that cluster before opening. *See all bursts* and *open full history* show
    every cluster over the report's own window, which is what the report
    counted.
  - Kobi's card names each conversation's cluster. One from another cluster
    opens there instead of continuing against the selected one. The ask box
    names the cluster it will ask about.

- **A silenced insight no longer counts on Home and Fleet** (finding #80).
  Both read each cluster's health from `/insights/summary`, which never applied
  the mute overlay, so a silenced warning kept a cluster amber there while its
  Overview said healthy. A critical still shows through a mute, as everywhere
  else. In Home's «While you were away» a silenced episode keeps its row only
  when the window has room: it never takes one of the three rows from an
  episode that is not silenced, reads *muted* instead of *Review →*, draws as a
  quiet dot on the timeline, and is never the report's "longest" sentence. The
  episode list marks it (`muted`).

## [2.6.2] — 2026-11-12

Right-sizing on a cluster's first day, and Kobi says which role a connector
needs. Drop-in, no migration; the agent stays on 1.4.9. Full note:
[docs/releases/v2.6.2.md](docs/releases/v2.6.2.md).

### Changed

- **Kobi says when a cloud connector is out of reach.** A user below a
  connector's minimum role (*Who can use it in Kobi*, editors and admins by
  default) still gets no cloud tools, but Kobi now tells them the connector
  exists, which role it needs, and that an admin can raise their role or open
  the connector to everyone. Before, Kobi answered as if there were no
  connector at all.

### Fixed

- **Right-sizing's minimum history is a setting.** It was fixed at two days, so
  a cluster connected for a trial or a proof of concept showed no
  recommendations on its first day. Settings › General › *Right-sizing* sets it
  (48 h by default, 12–168 h), for every cluster and for Kobi, with no restart.
  Recommendations from under 48 h say so: the panel reads "early estimate" with
  the history they rest on, and Kobi says how much history the numbers have.
  The "collecting samples" texts name the configured minimum in days and hours.
- **No more burst of 401s every 15 minutes.** The access token was renewed only
  after it had expired: the next requests in an open tab answered
  `401 {"error":"invalid or expired token"}`, then a refresh and a retry that
  succeeded, a column of red rows in DevTools — and a message sent to Kobi in
  that window showed the 401. The token is now renewed a minute before it
  expires, Kobi's chat included. The 401 → refresh → retry path stays for what
  renewal cannot foresee.

## [2.6.1] — 2026-11-11

Kobi reads more of ECR, and the traffic map shows only what is talking. Drop-in,
no migration; the agent moves to 1.4.9. AWS connector roles need two more
actions. Full note: [docs/releases/v2.6.1.md](docs/releases/v2.6.1.md).

### Added

- **Kobi reads more of ECR through the AWS connector**: an image's scan findings
  (`DescribeImageScanFindings`), a repository's images and tags (`ListImages`,
  `ListTagsForResource`) and its lifecycle policy (`GetLifecyclePolicy`, the
  usual answer to a tag that is suddenly "manifest unknown"). Never image layers
  or manifests. **Existing connector roles need `ecr:GetLifecyclePolicy` and
  `ecr:List*` added** (the connector drawer prints the updated policy); until
  then those calls are refused and nothing else changes.

### Fixed

- **The traffic map's "(external)" region** no longer draws multicast
  destinations (the IPv6 Router Solicitation every pod sends to `ff02::2` when
  it starts, a red edge on IPv4-only datapaths), no longer lists addresses a pod
  reached long ago but not in the window, and names the API server's addresses
  `kubernetes.default.svc` instead of showing them as bare IPs. Kobi's
  `get_external_connections` reads the same edges.
- **An optional CRD installed after the cluster connected becomes available**
  within two minutes: Cilium installed after the agent used to stay "not
  detected" on the Overview, and Kobi said its policy CRDs were not installed,
  until the API restarted.
- **The traffic map** draws no pod pair without traffic in the window, and
  traffic to a node's address (the kubelet) goes to the node, not to whichever
  hostNetwork pod on it was listed last.
- **Kobi's first ECR suggestion** is `DescribeImages` with the image's
  repository, not an unfiltered `DescribeRepositories` that a role scoped to some
  repositories refuses.
- **Agent 1.4.9**: Hubble flow keys idle for 15 minutes are forgotten (active
  series no longer only grow), and the node-exporter discovery finds
  kube-prometheus-stack's node-exporter by default.
- **Falco guide**: the ingest token goes in a Secret rather than the Helm values,
  and kernel 6.18 needs Falco 0.45.1 (chart 9.2.1) or later.

## [2.6.0] — 2026-11-10

The Pods tab pages its pods, VictoriaMetrics shows what it does with your
metrics, and every pod's network counts once. Drop-in, no schema change; the
agent moves to 1.4.8, a metric-correctness fix. Full note:
[docs/releases/v2.6.0.md](docs/releases/v2.6.0.md).

### Added

- **A workload's Pods tab pages its pods**, 50 at a time, sorted by name, read
  from the workload's namespace and carrying only the fields the list draws.
- **System Health gains a VictoriaMetrics section** — the store measuring its own
  ingestion, active series and drops — and VictoriaMetrics now keeps series of up
  to 60 labels so the agent's enriched series are stored in full (a
  VictoriaMetrics you run yourself needs `-maxLabelsPerTimeseries=60`).
- A `hostNetwork` pod's Monitor tab points at its node's network.

### Fixed

- **Every pod's network was stored twice.** The agent (1.4.8) sends each pod
  interface once; `hostNetwork` pods no longer report the node's network as their
  own (it lives in `node_network_*`). `sum by (pod)` / `by (namespace)` network
  totals are no longer doubled.
- **Right-sizing no longer recommends shrinking workloads before it has data.**
  Below ~2 days of history the Capacity and Cost surfaces show a "collecting
  samples" note instead of advice, or a false "well sized"; a metrics store that
  does not answer says so instead of "well sized" too.
- **A metrics-only cluster that was never agent-proxy is reachable** (its
  dashboards 503'd "waiting for agent"); switching to it from a global page opens
  on the first click, renaming it no longer fails on the encoded context, and
  deleting it removes it. A Prometheus-reading agent's demotion no longer
  overwrites a DaemonSet agent registering at the same instant, nor brings back
  a cluster deleted within its 30-second grace window.
- **The Insights Bursts tab is scoped to the selected cluster** (with a *This
  cluster / All clusters* toggle), and "See the N episodes" opens the burst's
  exact members by id — the count matches and the top classifiers and pager work
  over that set. Home's "while you were away" stays org-wide.
- A reconnecting Prometheus-reading (Mode C) agent no longer demotes its
  agent-proxy cluster.
- Monitor charts draw each step's peak on long ranges (the stats beside them
  read `last` / `avg peak` / `min peak`); Kobi's `get_workload_metrics` finds the
  same peaks and says when each happened.
- A recurring OOM stays open until the container outlasts its interval; a
  Deployment's first rollout no longer trips the zero-replicas insight.
- Agent samples reach VictoriaMetrics with their labels in one order.

### Security

- Kobi's chat renders Markdown images as text (a model answer could embed an
  image whose URL the browser fetched on render); the page carries an image CSP.
- VictoriaMetrics and vmagent → v1.156.0-scratch; two Alpine CVEs in the pinned
  `azure-mcp` sidecar waived (owner + remove-by date).

## [2.5.2] — 2026-11-06

Kobi gets a face, and the YAML tab keeps what it hides. Drop-in, no schema
change; the agent moves to 1.4.7, a dependency update. Full note:
[docs/releases/v2.5.2.md](docs/releases/v2.5.2.md).

### Fixed

- **Saving the YAML tab overwrote the values it hides.** A save without any
  change wrote `REDACTED` over every Secret value (valid base64, so stored as
  garbage), turned hidden ConfigMap values into `REDACTED` and dropped
  `last-applied-configuration`. The save now puts back what the viewer hid,
  and refuses a `REDACTED` with no stored value or YAML that names another
  object. Secrets damaged before decode to exactly `REDACTED`; the release
  note has the commands to find them.
- **New and edited Secrets stored text as garbage.** Plain text that is also
  valid base64 (`hola`, `password`) was stored as a few bytes of binary. Values
  that are not base64, decode to binary, or read `REDACTED` with nothing behind
  them are refused before they are sent, every problem in one message; **Keep
  as binary** keeps a binary value written on purpose.
- Turning Kobi's fallback off did not stick over an env fallback.
- An address no route matches showed a blank screen; it shows a 404 page.
- The cluster KubeBolt runs in showed NO DATA in Fleet about 45 minutes after
  a switch to another cluster.
- Sign in looked disabled over fields the browser filled in.

### Added

- **Kobi's face** (Sentinel) on the floating button, the panel header,
  *Ask Kobi*, the avatars, Home and the AI administration. The eyes say the
  state with their lids; the floating button's pill says it in words.
- Kobi's writes carry the field manager `kubebolt-kobi`; the audit trail takes
  the actor from who is signed in (`ui`, `api`) and keeps an unbelieved claim
  as `claimedSource`.
- The web runs under its own ServiceAccount (`<release>-web`);
  `mcpConnectors.aws.webIdentity` gives the API an AWS identity outside EKS.
- The sign-in panel tells the site's story, with Kobi working an incident.

### Changed

- The logo inside the app is the Split Bolt, as the favicon already was.
- The AWS connector's setup guide opens with what keeps the connection safe.

### Security

- `golang.org/x/net` 0.62.0 and `golang.org/x/crypto` past GO-2026-5932 in the
  API and the agent; `react-router` 6.30.6; the sign-in redirect refuses
  `/\host` and `/%5Chost`.

## [2.5.1] — 2026-10-29

Fixes what an escalated Kobi conversation cost. Drop-in, no schema change;
the agent stays on 1.4.6. Full note:
[docs/releases/v2.5.1.md](docs/releases/v2.5.1.md).

### Fixed

- **An escalated turn was priced whole at the escalation model.** The rounds
  the configured model answered before the move were counted at the
  stronger model's price (a turn shown at $0.456 cost $0.218). Each turn now
  records the model it moved from, and the Kobi Usage page and the
  `kubebolt_kobi_copilot_tokens_total` / `kubebolt_kobi_copilot_cost_usd_total`
  series price each model's part at its own price. Turns recorded before keep
  their old estimate.

### Changed

- The Kobi session detail names both models of an escalated turn, why it
  moved, what each model cost over which rounds, and the cache writes.

## [2.5.0] — 2026-10-27

Kobi follows the investigation outside the cluster. Drop-in, no schema
change; the agent moves to 1.4.6, a chart-only update. Full note:
[docs/releases/v2.5.0.md](docs/releases/v2.5.0.md).

### Added

- **Cloud connectors** (Administration → AI (Kobi) → Connectors): Kobi reads
  the AWS and Azure resources a workload depends on through curated MCP
  servers, read-only by construction. AWS through the AWS MCP Server with an
  IAM role KubeBolt assumes (external ID generated by KubeBolt) or the
  identity it runs with; Azure through the Azure MCP Server as a sidecar.
  Allowlisted, redacted, capped at 32 KiB, 12 cloud calls per question, an
  access record per call. Google Cloud is listed as Soon. Guide:
  `docs/guides/kobi-mcp-connectors.md`.
- Chart: `mcpConnectors.enabled`, `mcpConnectors.aws.principalArn` and
  `mcpConnectors.azure.sidecar.*` (the Azure MCP Server pinned by digest, on
  loopback, read-only root filesystem, no ServiceAccount token). Compose:
  the `azure` profile.
- `get_external_connections`: what each address a workload calls is (in the
  cluster, a cloud service, another of your clusters' load balancers), and
  the way in through Ingresses and LoadBalancer Services on their reads.
- **Escalation model** (`KUBEBOLT_AI_ESCALATION_*`, or Escalation model in
  the Configuration tab): the conversation moves to a stronger model the
  first time Kobi leaves the selected cluster.
- **Skills**: 17 procedures embedded in the binary, served by `load_skill`.
- The chat shows the investigation as it happens: readable titles and a
  digest on each card, where Kobi leaves the cluster, a summary at the end,
  and a footnote on answers that read a cloud.
- What each revision changed and the rollout state in
  `get_workload_history`; who wrote a resource and when, from its field
  managers; error bursts, repeated lines and AWS denials in `get_pod_logs`.
- Kobi's product docs: `cloud-connectors`, and the escalation model in
  `ai-config`.

### Changed

- `copilot.maxTokens` / `KUBEBOLT_AI_MAX_TOKENS` unset means per model:
  16384 where reasoning counts against it, 4096 elsewhere (was 4096).
- KubeBolt's writes carry the field manager `kubebolt` (they read as
  `server` before).
- Kobi answers in the language of the operator's latest message.
- `/api/v1/mcp` serves 31 read tools (`get_external_connections` and
  `load_skill` added).
- Docs: README, the copilot, MCP, EKS and AKS guides and the architecture
  overview cover the connectors.

### Fixed

- "Custom…" in the model pickers opens the model text field.
- A read that fails because the cluster's agent is disconnected says so,
  instead of reading as the cluster being down.

### Security

- VictoriaMetrics and vmagent v1.154.0 → **v1.155.0** (Go 1.27.3): 0
  CRITICAL/HIGH. The CVE-2026-111943 waiver is removed;
  `.trivyignore-thirdparty` has no entries.
- Kobi's resource reads (`get_resource_detail`, `get_resource_describe`)
  hide a credential written as an env value; a connection string keeps its
  host. The UI's own detail view is unchanged.

## [2.4.2] — 2026-10-26

Security rebuild on current bases. Drop-in, no schema change; the agent moves
to 1.4.5, also a security rebuild. Full note:
[docs/releases/v2.4.2.md](docs/releases/v2.4.2.md).

### Security

- Go 1.26.9 → 1.26.10 on every build path: CVE-2026-111943 (crypto/x509,
  HIGH).
- api image on Alpine 3.24 (was 3.21, which leaves support on 2026-11-01);
  chi 5.2.5 → 5.4.0 (CVE-2026-114437).
- web image on nginx 1.30 / Alpine 3.24 (was nginx 1.27 / Alpine 3.21): curl,
  pcre2, expat and brotli, 17 HIGH.
- single-container image on Alpine 3.24 (was 3.22).
- VictoriaMetrics stays on v1.154.0 with CVE-2026-111943 waived in
  `.trivyignore-thirdparty` until 2026-11-09: no stable release has the fix
  yet, and v1.155.0-rc0 is a release candidate.

## [2.4.1] — 2026-10-14

A new install gets one first step: connect a cluster in three steps, or try
it on a laptop. Drop-in, no schema change; the agent stays on 1.4.4. Full
note: [docs/releases/v2.4.1.md](docs/releases/v2.4.1.md).

### Added

- **First-cluster wizard** for an install with no cluster: name → install →
  go live. It issues the agent's token before showing anything to copy and
  hands over one block that is safe to paste twice. A laptop path runs kind,
  k3d or minikube end to end. Home with no cluster, Add cluster and the setup
  wizard's Agent step open it; Home also plays an 18-second product tour.

### Fixed

- `GET /clusters` answers `[]` instead of `null` when nothing is registered;
  Home crashed on it.
- The full add-cluster wizard no longer lets its command be copied while it
  still carries a `<…>` placeholder, which a shell reads as a redirection.
- The setup wizard's Agent step stops saying no cluster is connected once one
  is.
- A deep link keeps its query through sign-in (`/admin/insights?tab=rules`
  opened on the default tab).
- The chart's API `HTTPRoute` sets `X-KubeBolt-Edge: public`, so `kbs_`
  service tokens are refused from the internet also when the UI is served
  off-cluster (`web.enabled=false`).

## [2.4.0] — 2026-10-13

KubeBolt watches itself, every lit card names who is failing, and a cluster
keeps its place when its agent goes or the API restarts. Drop-in, no schema
change; agent 1.4.4. Full note: [docs/releases/v2.4.0.md](docs/releases/v2.4.0.md).

### Added

- **Kobi on Claude Haiku 5.5 and Sonnet 5.5.** Haiku 5.5 also writes titles
  and compacts conversations, without reasoning. The compaction model is a
  selector, not a free-text field. Each model is billed by its own rate card;
  Haiku 5.5's applies above a 100K-token prompt.
- **Administration › AI › Health**: Kobi's turns and failures, the 👎 share,
  provider errors and what the fallback rescued, refusals and cut-short
  answers, empty or failed tool calls, model latency, cost, tokens and the
  prompt cache — from the new `kubebolt_kobi_copilot_*` series.
- **👍/👎 on Kobi's answers**, with an optional reason and comment for a 👎.
  The comment stays with its conversation and never reaches a metric.
- **Administration › System › Health**: API replicas, memory, the 5xx share,
  HTTP by route group, background jobs (late ones first), VictoriaMetrics
  measuring itself and the API's calls to it — from the new `opsmetrics`
  series (`kubebolt_http_*`, `kubebolt_vm_*`, `kubebolt_job_*`,
  `kubebolt_ws_*`, `kubebolt_build_info`). An **Agents and tunnel** section
  shows live agent channels per replica and the Kubernetes requests that
  cross the tunnel (`kubebolt_agent_channels`,
  `kubebolt_agent_kube_request_seconds`).
- **External watcher**: `KUBEBOLT_EXTERNAL_METRICS_*` pushes the API's health
  series to an outside Prometheus such as Grafana Cloud, with an importable
  dashboard (`deploy/grafana/kubebolt-platform-health.json`) and a guide
  (`docs/operations/external-watcher.md`).
- **Alert rules** on KubeBolt's own health (`deploy/helm/kubebolt/files/kubebolt-alerts.yaml`),
  unit-tested with promtool, optionally rendered as a `PrometheusRule`
  (`metrics.alertRules.enabled`).
- **Lit KPI cards say who, since when and where.** The name is a link to the
  resource or to the panel that holds the detail, and the tooltip lists the
  rest — on Overview, Reliability, Nodes, Capacity, Cost, Security, Fleet,
  Home, Kobi Usage and both Health tabs.
- **A cluster out of contact says so.** When its agent goes, the cluster stays
  listed: a «No contact since …» banner, the Disconnected pill, «No contact» on
  the health card, `NO CONTACT` in Fleet, and Kobi's `get_cluster_overview`
  marks the overview as the last known state.

### Changed

- **One range control.** Every range selector is one dropdown; a resource's
  Monitor tab reads one range for all its charts.
- **Colour says what the data means** (dark mode): one fact lights one card,
  a KPI figure never takes the state colour, posture never lights while
  incidents do, and the Topbar pill reads Live / Delayed / Disconnected /
  Connecting instead of a fixed "Live".
- **Agent-proxy registration is durable**: a cluster is no longer removed when
  its last agent disconnects. Only Delete in Clusters removes it.
- **The selected cluster survives a restart.** With nothing selected (a
  kubeconfig with no current context), the first cluster with a live agent is
  selected, by name.
- remote_write: over the rate limit, a **catch-up after an interruption**
  gets `503` + `Retry-After` (Prometheus retries it) instead of `429`
  (Prometheus drops it unless `retry_on_http_429` is on); a sustained overrun
  keeps the `429`. Shown as "catch-up deferred" in Ingest activity.
- **Reserved names**: the series KubeBolt writes about itself are dropped at
  both ingest doors, counted with `reason="reserved"`.
- The bundled VictoriaMetrics (chart and compose) starts with
  `--selfScrapeInterval=30s`.
- The API's self-push stamps `instance`, `run_id` and `job=kubebolt-api`, so a
  restart is never a hidden counter reset.

### Fixed

- Kobi no longer shows the AI provider's raw error (URLs, internal addresses,
  provider ids) in the chat: each error class has a fixed message.
- Kobi's cost estimate: Sonnet 5.5 and Fable 5.1 have their own prices; they
  borrowed the cache-read price of the model they prefix-match, twice and four
  times theirs.
- Kobi Usage counted a session the user canceled as an error.
- Falco fields that arrive null were stored and shown as `<nil>`.
- `kb-*/NN` opacity utilities compiled to nothing, so some hovers, tints and
  floating panels painted nothing.
- A deleted cluster came back on the next API restart; agent records left
  "connected" by a stopped API never expired; a cluster could boot under the
  name of an agent installed long before.
- A KPI card without a link cut its unit short ("83 workloads affecte…").

### Security

- VictoriaMetrics and vmagent v1.153.0 → **v1.154.0**: 0 CRITICAL/HIGH, so
  the three CVEs 2.3.1 waived in `.trivyignore-thirdparty` are gone.

## [2.3.1] — 2026-10-12

Every install path the README promises works as written, history on a laptop
included. Drop-in, no migration; agent 1.4.3. Full note: [docs/releases/v2.3.1.md](docs/releases/v2.3.1.md).

### Added

- **Credentials for the metrics store**: `KUBEBOLT_METRICS_STORAGE_TOKEN`
  (bearer) or `KUBEBOLT_METRICS_STORAGE_USERNAME` / `_PASSWORD` (basic auth),
  sent on every call to VictoriaMetrics; in the chart,
  `metrics.storage.existingSecret`. A managed VictoriaMetrics can be used as
  the history store.

### Changed

- **KubeBolt says at startup where it keeps history**: the VictoriaMetrics in
  use and whether it came from `KUBEBOLT_METRICS_STORAGE_URL` or the default
  `http://localhost:8428`, or `history off` when nothing answers there. While
  the store fails (down, or rejecting the credentials), the agent ingest, the
  API's self-push and the active-series cap each log it at most once a minute
  with how many attempts failed, instead of every time.
- **Homebrew installs a cask**, for macOS and Linux. The command does not
  change. An existing formula install is no longer updated by `brew upgrade`;
  switch it once with `brew uninstall --formula kubebolt && brew install
  clm-cloud-solutions/tap/kubebolt`.
- The README walks every quick-start path with its exact commands, history on
  a laptop install and where the agent connects in each topology;
  `deploy/docker-compose.kind.yml` runs Compose against a kind cluster.

### Fixed

- **The agent's token could not be issued from the UI on a self-hosted
  install.** "Generate token + create Secret" answered "No active tenant
  available" since 1.17.1, so the agent's read + write mode could not be set
  up from the wizard.
- **Homebrew failed when Xcode lagged behind macOS** ("Your Xcode is too
  outdated"): the formula was a source build to Homebrew. The cask installs
  the release binary without those checks and clears the macOS quarantine flag.
- **Kobi conversations never expired** on a self-hosted install. The first
  retention pass after upgrading deletes the conversations older than the
  horizon (`KUBEBOLT_COPILOT_CONVERSATION_RETENTION_HORIZON`, 2160h by
  default): raise it before upgrading to keep them longer.
- **Kobi's estimated cost priced one-hour cache writes at 1.25× input**
  instead of 2×.

### Security

- Go 1.26.6 → 1.26.9 on every build path: CVE-2026-78667 (net/http) and
  CVE-2026-97031 (crypto/tls), both HIGH.
- `golang.org/x/net` v0.58.0 → v0.60.0: CVE-2026-78669 (HTTP/2), HIGH.
- VictoriaMetrics and vmagent stay on v1.153.0, whose vendor build carries the
  same three CVEs; waived in `.trivyignore-thirdparty` until the pins move to
  v1.154.0 final (still a release candidate).

## [2.3.0] — 2026-10-07

The app in the site's language, a Kobi that reads the node's disk, and
OpenShift out of the box. Drop-in, no migration; agent 1.4.2. Full note: [docs/releases/v2.3.0.md](docs/releases/v2.3.0.md).

### Changed

- Every headline row is a row of `KpiCard`s (figure, sentence, minichart,
  caption) on a warm dark palette; `alert` lights only the card whose number
  asks for someone. Overview, Home, Fleet, Capacity, Reliability, Cost,
  Security, Nodes and Kobi Usage move to it; `StripCard` is removed.
- KPI rows enter animated once per page per session (per cluster on cluster
  pages).
- The sign-in pages are one night scene with a glass form card and readable
  small text.
- «While you were away» summarizes past three bursts and links to the burst
  view for the window; times carry their date over windows longer than a day.
- `GET /copilot/config` returns `spendUnit` (always `usd` in OSS).

### Fixed

- Kobi's `get_workload_metrics` accepted `metric=filesystem` in its schema but
  refused it in the validator since 2.2.0. It now reads the node's disk: the
  fullest mountpoint with a `perMountpoint` split, the peak of each step, unit
  `percent`, and a per-metric `error` when a metric was refused or failed. The
  prompt no longer says disk is not exposed.
- `readiness-probe-failing` no longer fires on pods without a readiness probe
  or between crash-loop restarts.
- `hpa-maxed-out` fires only on `ScalingLimited=True` / `TooManyReplicas` (CPU
  above target as fallback), not on HPAs pinned at max or without metrics.
- Reliability shows 0 % instead of "—" for 5xx when no 5xx series exists.
- OpenShift: the `web` image runs under an arbitrary UID in group 0
  (`restricted-v2`); the agent-proxy connect deadline no longer applies to
  in-cluster / kubeconfig connects, which were cut at 25s on clusters with a
  large Events collection and reported as "agent may be stuck".

### Added

- `api.podSecurityContext` / `api.securityContext` and `web.podSecurityContext`
  / `web.securityContext` chart values, empty by default.

### Changed (chart)

- The `web` Deployment runs under the chart's ServiceAccount, without mounting
  its token.
- The API's default memory limit is 1Gi (was 256Mi) and its request 128Mi (was
  64Mi): with a large Events collection the API could not finish its first
  sync at 256Mi.
- Ships with agent 1.4.2: its chart drops the default `runAsUser` on OpenShift
  and the image's `USER` is numeric. See packages/agent/CHANGELOG.md.

## [2.2.1] — 2026-10-02

A cluster map you can read at any replica count. Drop-in, no migration. Full
note: [docs/releases/v2.2.1.md](docs/releases/v2.2.1.md).

### Changed

- The cluster map groups healthy replicas of the same owner into one node with
  a ×N badge and a status dot per replica, in Grid, Flow and Traffic. Unhealthy
  pods, StatefulSet pods and pods behind a headless Service are never grouped.
  A click opens a group; the Workloads section toggles Grouped / One per pod.
- Traffic routes each flow onto its pod's group and sums it per hop.
- Retired ReplicaSets and completed Jobs (with their pods) are hidden by
  default in Grid and Flow; "History shown" brings them back. Failed Jobs and
  rollouts in progress always show.
- Off-screen map nodes are not mounted.

### Fixed

- A pod in CrashLoopBackOff no longer shows green on the map: topology Pod
  nodes carry `metadata.ready` / `metadata.reason`, and headless Services
  `metadata.headless`.
- The first-run wizard's agent command installs: `backendUrl` from the
  discovered agent-ingest Service, the chart's token keys
  (`auth.ingestToken.existingSecret`) and a permission tier (`rbac.mode`). The
  Add cluster "In-cluster backend" preset points at the agent-ingest Service
  instead of the web one.

## [2.2.0] — 2026-09-28

Kobi reads the whole product, and API tokens say which clusters they may
read. No migration. Full note: [docs/releases/v2.2.0.md](docs/releases/v2.2.0.md).

### Added

- Kobi tools (chat and `/api/v1/mcp`): findings (posture, workloads, detail),
  runtime events, insight history and bursts, fleet summary, recent deploys,
  coverage, `query_metrics`, right-sizing, node filesystem metrics;
  `offer_cluster_switch` in the chat.
- `GET /right-sizing`: the Capacity panel's engine moves to the backend.
- API tokens: **MCP only** preset (viewer, 90 days) and a per-token cluster
  list, editable with `PATCH /admin/api-tokens/{id}/clusters`.
- Insight evidence seam; *Service has no ready endpoints* records what it saw.
- `KUBEBOLT_AI_CACHE_TTL` (Helm `copilot.cacheTtl`), default `1h`.

### Changed

- Sign-in pages rebuilt; they scroll on phones. Top bar and Overview KPI cards
  size to their own width.
- `list_clusters` answers without a connected cluster; `/mcp` no longer lists
  `offer_cluster_switch`.
- `list_resources` and `get_cluster_overview` return summaries to Kobi and MCP
  clients (41 KB → 15 KB, 38 KB → 10 KB); node rows carry `internalIP` and
  `podCIDR`. The REST API is unchanged.
- Only malfunctions form bursts; bursts report `onsetFrom` / `onsetTo`; new
  `/insights?view=bursts` view addressable by window.
- Per-resource tools accept Kubernetes type names (`pod`, `Pod`); the findings
  image filter accepts short references; `list_resources` answers "not
  installed" for absent CRDs; Deployment conditions carry `lastUpdateTime`.
- Kobi: Claude Opus 5.5 and GPT-6 Sol / Luna in the catalogue and pricing;
  conversation cache between tool rounds; the panel shows the model that
  actually runs; a conversation belongs to its cluster; chat tables keep their
  headers readable. Home's fleet breakdown spans the row with a single group.

### Fixed

- GPT-5.6 tool turns no longer fail with HTTP 400 (reasoning off when tools are
  sent).
- Right-sizing rounded a CPU suggestion above one core as bytes.
- A data race between a parked cluster's runtime starting up and the cluster
  list reading its status (fields are now published under the manager lock).

### Security

- Caller-written PromQL is confined by a VictoriaMetrics `extra_filters[]` the
  store enforces; the text rewriter left `up`, decoy labels and or-filters
  unscoped.
- Tool results redact secrets (logs, env, args, describe, events).
- API tokens cannot manage API tokens; a cluster-limited token cannot reach
  administration or switch clusters. A request with no cluster header is pinned
  to the cluster it was checked against.
- Kobi's chat runs its tools on the request context, so a token's cluster list
  and per-cluster scope hold there as on `/mcp`. Insight episodes, bursts,
  mutes and the shift report follow the caller's clusters.

### Agent 1.4.1

- gRPC-Go 1.83.2 (CVE-2026-84304, CVE-2026-84445) and vmagent v1.153.0.

## [2.1.1] — 2026-09-28

Security data follows the cluster out of KubeBolt. Drop-in, no migration. Full
note: [docs/releases/v2.1.1.md](docs/releases/v2.1.1.md).

### Fixed

- Deleting a cluster purges its stored findings and runtime events, under the
  cluster UID and the context name; the delete dialog says so.
- The retention pass sweeps security data whose cluster is registered nowhere
  (`security_orphans_removed`); it skips when the registry cannot be read.
- Deleting the cluster you are viewing re-lands on the next live cluster, or
  on Home.
- Security tables key rows by cluster; Fleet shows "Agent offline"; the
  finding drill-down names the cluster instead of the internal agent URL.

### Security

- gRPC-Go 1.83.2 (CVE-2026-84304, CVE-2026-84445) and `golang.org/x/net`
  0.58.0 in the API, agent and proto modules.
- VictoriaMetrics and vmagent v1.148.0 → v1.153.0 (built on Go 1.27.1): the
  eight Go stdlib waivers in `.trivyignore-thirdparty` are removed.

## [2.1.0] — 2026-09-02

Insights grow a lifecycle. Seven new BoltDB buckets, created on boot; no
migration. Full note:
[docs/releases/v2.1.0.md](docs/releases/v2.1.0.md).

### Added

- **Episodes and history**: every insight opens an episode with a timeline,
  a 10-minute reopen cooldown and an expired watchdog
  (`KUBEBOLT_INSIGHT_EXPIRE_TTL`); Insights gains Active | History and an
  episode detail page; `GET /insights/episodes[/{id}]`.
- **Mutes** per (cluster, rule, resource) with expiry or until-resolved;
  critical pierces; audited; `GET/POST/DELETE /insights/mutes`.
- **Rule policies, global layer**: malfunctions move their bar, expectations
  their severity (off included); Admin → Insights (Rules · Silenced ·
  History) with the Ignored 30d column; `GET/PUT/DELETE /admin/insight-policies`.
- **The shift report** on Home («while you were away») with the deterministic
  burst clusterer; `GET /insights/shift-report`, `POST /account/dashboard-seen`.
- **Truncation banner** on the Overview fed by `GET /account/capabilities`
  (active-series cap).
- Kobi answers without a connected cluster; knowledge base refreshed.

### Changed

- Overview and insight counts subtract muted insights; `GET /insights` adds
  `hiddenByProfile` / `profile`.
- Ingress lists drop the Address column; the drain modal no longer repeats
  «cannot delete».
- CI on actions v5 and Node 22; `web/Dockerfile` on `node:22-alpine`.

## [2.0.6] — 2026-09-02

API-only. Drop-in, no migration, no behaviour change in a single-tenant
install. Full note:
[docs/releases/v2.0.6.md](docs/releases/v2.0.6.md).

### Changed

- Per-request cluster accessors (`ActiveContextFor`, `ConnErrorFor`,
  `ActiveAgentProxyClusterIDFor`) replace every read of the global active
  slot in the HTTP handlers; `shared_seat_test.go` keeps it that way.

## [2.0.5] — 2026-09-02

Drop-in, no migration. Full note:
[docs/releases/v2.0.5.md](docs/releases/v2.0.5.md).

### Fixed

- Kobi no longer diagnoses a dependency wired as a raw URL/IP in an env var as
  a missing in-cluster workload: locality is decided by the address.
- The OpenAI-compatible fallback strips `<tool_call>…</tool_call>` blocks from
  the visible answer.

### Added

- A path back to Administration from the avatar menu and the sidebar footer
  while inside a cluster (`useAdminLanding`).

## [2.0.4] — 2026-09-02

Drop-in, no migration. Full note:
[docs/releases/v2.0.4.md](docs/releases/v2.0.4.md).

### Fixed

- A new cluster no longer stays blind when the first `kube-system` UID read
  fails: the read retries on backoff, is never dispatched to an agent that
  declared no `kube-proxy` (15 s → 3 ms), and has its own client-go rate-limit
  bucket instead of queueing behind the informers.
- Only a definitive 401 from `/auth/me` ends the session; a transient failure
  on tab focus no longer bounces the operator to the login page.
- The OpenCost install from the add-cluster wizard asks for the Prometheus URL
  and derives the chart values from it, instead of pointing at a server that
  does not exist.

### Changed

- The context → cluster_id mapping is never deleted when an agent without
  `kube-proxy` registers: identity is not capability.

## [2.0.3] — 2026-09-02

Drop-in, no migration; deploy the API before the web bundle. Full note:
[docs/releases/v2.0.3.md](docs/releases/v2.0.3.md).

### Security

- **Secrets are no longer on the wire**: the WebSocket broadcast carries a
  `{kind, namespace, name, uid}` notification instead of the raw informer
  object (every Secret went out in full to every authenticated session).

### Fixed

- A cluster running both agent topologies no longer becomes unreachable when the
  metrics-only pod registers: proxy capability is the union over the cluster's
  live agents.
- The permission probe runs on a dedicated client, so rate-limiter queueing no
  longer records timed-out reviews as denials.

### Changed

- Informer resync 30 s → 10 min; per-kind WebSocket subscriptions removed
  (they never applied).
- The Split Bolt brand: logo, favicons, brand green as the app accent, Kobi's
  sigil green.

## [2.0.2] — 2026-09-02

Drop-in, no migration. Full note:
[docs/releases/v2.0.2.md](docs/releases/v2.0.2.md).

### Added

- Monitor tab for PersistentVolumeClaims: space used (bytes and %), inodes used
  (% and count) from `kubelet_volume_stats_*`, thresholds at 85 % / 95 %;
  `MetricChart` gains a `count` unit.

## [2.0.1] — 2026-09-02

Drop-in, no migration. Full note:
[docs/releases/v2.0.1.md](docs/releases/v2.0.1.md).

### Fixed

- Finding detail on a directly-connected cluster (in-cluster or kubeconfig) no
  longer claims "cluster not connected": `ContextNameForClusterID` resolves a
  direct context from its persisted UID.
- Local clusters draw a server, not a cloud: provider names normalise to a
  canonical key before the icon is chosen.

### Changed

- Official provider logos in brand colour (`CloudProviderIcon`).
- Trivy waivers split: `.trivyignore` (strict, our images) and
  `.trivyignore-thirdparty` (VictoriaMetrics / vmagent, used by the release
  preflight and `pr-image-scan.yml`).

## [2.0.0] — 2026-09-02

Three pillars — Security & Compliance, Fleet and Home — landed as seven pull
requests (#184 – #190). Drop-in, no migration. Full note:
[docs/releases/v2.0.0.md](docs/releases/v2.0.0.md).

### Added

- **Security & Compliance pillar** — findings store, Trivy Operator / Kyverno /
  Falco / OpenCost signals, four lenses + runtime feed at `/security*`,
  `GET /findings*`, `GET /runtime-events`, `POST /ingest/falco`, four guides.
- **Fleet** — `/fleet` overview, `GET /search?scope=fleet` fan-out, `?scope=fleet`
  on the metrics API, cluster profiles (provider / region / version).
- **Home** (`/home`) and the **two-altitude navigation** (`utils/scope.ts`, global
  and cluster menus, Topbar chrome gating, WebSocket only in cluster scope);
  sign-in lands on Home.
- `GET /insights/summary`, `GET /clusters/names`; Kobi workload metrics over
  7d / 14d / 30d as bucket aggregates; Copilot usage by cluster.
- Audit classes (`action` / `access` / `admin`), `GET /admin/actions?class=`,
  scheduled retention pass with per-store horizons.
- `AddClusterButton` component, sign-in shell copy from the edition registry.

### Changed

- client-go streaming initial list disabled by default (`KUBEBOLT_WATCHLIST_CLIENT`),
  with an informer cache audit.
- `GET /search` served outside `requireConnector`.
- Active-series metering uses a 15-minute window and bills p95.
- Helm ClusterRole reads the scanner report CRDs.
- Sidebar collapse state stored per menu.
- `docs/COMPATIBILITY.md` current row: KubeBolt 1.10.x → 2.0.x ↔ agent 1.0.x → 1.4.x.

### Security

- `golang.org/x/net` v0.57.0 in `packages/proto` (CVE-2026-46600).

## [1.23.2] — 2026-09-02

Maintenance release closing the 1.23 line before 2.0.0. Drop-in, no schema
change, no migration. Full note:
[docs/releases/v1.23.2.md](docs/releases/v1.23.2.md).

### Added

- Cluster Map progressive disclosure: collapsible namespaces, focus mode,
  selectable Traffic window with a stale-vs-absent empty state, full-bleed canvas.
- Kobi Copilot pricing: Sonnet 5 at $2/$10 permanent, GPT-5.6 (sol / terra / luna).
- OpenShift guide (`docs/guides/openshift.md`) and incident-scenario demo manifests
  (`deploy/test/incident-scenarios.yaml`).

### Changed

- Kobi sigil resting / watching states use the brand green in both themes (first
  slice of the Split Bolt brand).
- `docs/COMPATIBILITY.md` current row: KubeBolt 1.10.x → 1.23.x ↔ agent 1.0.x → 1.4.x.
- `deploy/helm/kubebolt-agent/Chart.yaml` aligned to the released agent 1.4.0.

### Security

- Go **1.26.6** on every build path (`go.mod` ×3, `ci.yml`, `codeql.yml`,
  `release.yml` `build-binaries`): the krew / Homebrew binaries and the
  single-container image no longer carry the 2026-08 stdlib wave
  (CVE-2026-33818, -56853, -56858, -56859, -56860, -56862).
- `golang.org/x/crypto` 0.55.0 (CVE-2026-56854); `golang.org/x/mod` 0.40.0
  (CVE-2026-56864 / -56865); `google.golang.org/grpc` 1.83.1 (CVE-2026-84304) —
  the last two are in the api binary and would have failed the release image scan.
- Bundled VictoriaMetrics / vmagent `v1.148.0-scratch`: eight HIGH stdlib CVEs with
  no upstream rebuild waived in `.trivyignore` (owner, justification, remove-by
  2026-09-15; exposure bounded to the pod network).

## [1.10.0 … 1.23.1] — 2026-05-18 … 2026-08-04

This file was not maintained between 1.9.0 and 1.23.1. The per-version notes in
[`docs/releases/`](docs/releases/) (`v1.10.0.md` … `v1.23.1.md`) are the record
for that span (1.22.0 follows 1.17.1 directly; there were no 1.18 – 1.21
releases). From 1.23.2 on, every release gets an entry here again.

## [1.9.0] — 2026-05-08

The k8s-operations release. The 1.8.x cycle was dedicated to
dashboard sub-tabs (Capacity, Reliability) and agent resilience;
this release ships **Tiers 1 and 2 of the k8s-operations roadmap** —
every kubectl-equivalent verb
needed to edit a workload's spec from the dashboard without
dropping to a terminal. Operators get set-image / rollout history /
node maintenance / cronjob controls (Tier 1) AND set-resources /
set-env / edit-labels / rollout pause-resume / secret reveal / apply
new manifest (Tier 2) in one cycle. Plus the supporting
infrastructure — `RecentWritesOverlay` for read-after-write
consistency, deletion tombstones for cascade-aware list views — and
a toolbar refactor that collapses the now-extensive action set into
per-kind primary buttons + a single Actions ▾ overflow menu.

The first two **Hybrid OSS** features (Secret reveal with mandatory
audit, Apply new manifest from a topbar CTA) land here too — both
ship a complete OSS path today with a documented KubeBolt Cloud
upgrade lane (audit chain-of-custody for reveal, policy-gate for apply).

### Added

#### k8s-operations Tier 1 (PR #6) — kubectl-write-ops baseline

- **Set image** (`kubectl set image`). `POST /resources/:type/:ns/:name/set-image`,
  Editor+ gated. Strategic-merge patch on
  `spec.template.spec.containers[].image` for Deployment /
  StatefulSet / DaemonSet. Multi-container support, init container
  flag, cross-registry warning when the host changes mid-edit,
  same-image short-circuit (`status: "unchanged"`). Modal with
  per-container row, prior-images dropdown sourced from rollout
  history. Post-apply switches to `RolloutStatusPanel` for live
  progress.
- **Rollout history with revision picker**. `GET /resources/:type/:ns/:name/history`
  returns the full revision chain for Deployment / StatefulSet /
  DaemonSet; `POST /resources/:type/:ns/:name/rollback` accepts an
  optional `toRevision`. UI shows a clickable timeline with the
  active revision highlighted; rollback opens a confirmation modal
  that diffs the target revision's images against current.
- **Node maintenance — cordon / uncordon / drain**. `POST /resources/nodes/_/:name/cordon`
  + `uncordon` + `drain` (drain is `POST` to start, `GET` for SSE
  progress, `DELETE` to cancel mid-flight). Drain modal streams
  pod-evicted events as they arrive, terminating in
  `drain-complete`. Toolbar parity with the Nodes list cards.
- **CronJob controls** (`kubectl create job --from=cronjob/X` +
  `kubectl patch cronjob` for spec.suspend). Trigger-now creates a
  manual Job with the standard
  `cronjob.kubernetes.io/instantiate=manual` annotation +
  OwnerReference. Suspend/Resume flip `spec.suspend` with no-op
  detection so the apiserver doesn't fire admission webhooks for
  nothing.

#### k8s-operations Tier 2 (PRs #7, #8, #9) — second-tier writes

- **Rollout pause / resume** (Tier 2 #5, PR #7). `POST /resources/deployments/:ns/:name/rollout-{pause,resume}`.
  Flips `spec.paused` so the deployment controller stops
  reconciling without scaling pods to zero or rolling back. Common
  use cases: freeze a misbehaving rolling update mid-flight while
  you investigate, or pre-stage a sequence of edits and resume so
  they all land as one ReplicaSet. Deployment-only — upstream
  apps/v1 StatefulSet has no `.spec.paused` as of K8s 1.32. Toolbar
  shows a "Rollout paused" badge in the resource header when
  active.
- **Set resources** (Tier 2 #6, PR #8). `POST /resources/:type/:ns/:name/set-resources`,
  Editor+ gated. Strategic-merge patch on container resource
  requests / limits — same workload-type scope as Set image
  (Deployment / StatefulSet / DaemonSet). Per-row CPU/memory inputs
  with inline `resource.ParseQuantity` validation, init-container
  support via flag, and a server-side limit-≥-request guard so the
  apiserver's admission rejection isn't the operator's first feedback.
  Live rollout progress reuses `RolloutStatusPanel`. Connects with
  the dashboard's `RightSizingPanel` so right-sizing recommendations
  are one click from a matching modal.
- **Set env** (Tier 2 #7, PR #8). `POST /resources/:type/:ns/:name/set-env`.
  Three value sources in one dialog: literal value, ConfigMap key
  reference, Secret key reference (with cascading source-name
  dropdowns populated from the namespace's existing CMs/Secrets).
  Per-row action discriminates set vs remove; the backend uses the
  strategic-merge `$patch: delete` directive so ADD / UPDATE /
  REMOVE happen atomically in one Patch call (cleaner than index-
  based JSON 6902 or Get-then-Update of the full resource). Pre-
  flight validation rejects missing CM/Secret references before the
  audit log records a failed mutation. Soft sensitive-name detector
  warns when literal values use names that look like
  password/token/secret/credential. Optional `triggerRollout`
  toggle wires the kubectl-rollout-restart annotation so literal-
  value changes apply immediately.
- **Edit labels / annotations** (Tier 2 #8, PR #8). `POST /resources/:type/:ns/:name/edit-metadata`.
  JSON merge patch via the dynamic client; works on every kind.
  Both maps applied atomically in one apiserver call. Add/update
  rows + remove toggle on existing entries; new rows side-by-side.
  Existing-key inputs are locked so the operator can't accidentally
  rename a label and turn an "update" into "add new + leave old".
  Managed-key indicator (lock icon) on keys with reserved prefixes
  (`kubectl.kubernetes.io/`, `helm.sh/`, `argocd.argoproj.io/`,
  `kustomize.toolkit.fluxcd.io/`) — operators can still edit, but
  the controller may revert; the icon makes that visible.
- **Secret reveal with audit** (Tier 2 #9, PR #8) — **Hybrid OSS**.
  `POST /resources/secrets/:ns/:name/reveal`. POST not GET so the
  request body and response payload don't sit in caches between
  client and server. Apiserver Get (not informer cache) for read
  freshness. Mandatory operator reason (≥10 chars) goes to the
  audit log alongside who/what/when. Production-namespace pattern
  (configurable, default `^(prod|production|prd)([-_].+)?$`) gates
  Editor → Admin escalation server-side. Two audit channels per
  reveal: `auditMutation` (general action log) and a dedicated
  `auditSecretReveal` channel that carries the reason verbatim.
  Critical invariant: neither channel ever logs the values, hashes
  of values, or any derivative — only the keys requested + reason.
  Binary content detection so non-UTF8 values render as
  sha256+length descriptors instead of crashing the UI render. The
  modal has per-key 60s auto-hide timers (each value's window
  starts when it becomes visible; restarts on re-show), and "copy"
  buttons transition to "copied!" for 1.5s. **KubeBolt Cloud upgrade**
  (specced) layers cryptographic chain-of-custody, SIEM export,
  retention policies, approval gates, and JIT reveal tokens.
- **Apply new manifest from UI** (Tier 2 #10, PR #8) — **Hybrid OSS**.
  `POST /resources/:type/:ns` with a YAML or JSON body. The "+ New"
  CTA in the global topbar opens a kind picker, namespace picker,
  hand-curated starter templates per kind (18 kinds, 1-2 starters
  each — Pod-netshoot, Deployment-nginx, Service ClusterIP,
  ConfigMap, Secret Opaque, Job, CronJob, Ingress, etc.), and the
  same CodeMirror 6 + lang-yaml + oneDark editor as the YAML detail
  tab. Pre-flight validation surfaces operator errors with clean
  messages before the apiserver round-trip: URL/body kind
  consistency ("URL targets X but body declares kind=Y"), apiVersion
  consistency, namespace consistency, single-document-only guard,
  metadata.generateName not supported in v1. Apiserver errors
  translate cleanly: AlreadyExists → 409 with "use the YAML editor
  to update"; IsInvalid → 422 with the apiserver message verbatim.
  Status, managedFields, and last-applied-configuration are stripped
  from the body so paste-from-`kubectl get -o yaml` workflows don't
  carry stale state. Post-create navigation to the new resource's
  detail page. **KubeBolt Cloud upgrade** (specced) layers org policy
  enforcement (Kyverno / OPA / DSL), required-field templates,
  approval workflows for high-impact kinds, Secret-creation
  policies.
- **Resource toolbar Actions ▾ menu** (PR #8). The Tier 1 + Tier 2
  build-out grew the resource detail toolbar to 8-9 buttons on
  workloads. Refactor keeps each kind's most-used actions inline
  (Set image + Restart for workloads; Trigger + Suspend/Resume for
  CronJobs; Cordon + Drain for Nodes; Reveal for Secrets) and
  groups the rest under a single Wrench-icon Actions ▾ dropdown.
  When the menu would only contain Edit metadata (most non-workload
  kinds), the menu is promoted inline so the operator doesn't pay a
  click for a single-entry dropdown. Refresh / Describe / Delete
  picked up icons (RefreshCw / FileText / Trash2) so the whole
  toolbar reads as a consistent icon-then-label rhythm.
- **Read-after-DELETE tombstones** in the recent-writes overlay
  (Tier 2 #10 follow-up, PR #8). After deleting a resource, the
  cascade-reaped dependents (Deployment → ReplicaSet → Pods) stayed
  visible in list views for a few seconds while the informer cache
  caught up. Extended `RecentWritesOverlay` with deletion
  tombstones (10s TTL) and an owner-ref walk that masks indirect
  cascade dependents (Pod → ReplicaSet → tombstoned Deployment;
  Pod → Job → tombstoned CronJob). Six unit tests cover the
  tombstone path; suite is `-race` clean.
- **Read-after-write overlay extended to cordon/uncordon and
  cronjob suspend/resume** (PR #9). The `RecentWritesOverlay`
  added earlier in this release (PR #7) for `deployments.paused`
  is now wired into `nodes.unschedulable` and `cronjobs.suspend`.
  Manual Refresh inside the 5s overlay window keeps the
  post-mutation state visible regardless of informer-cache lag.
- **Copilot pricing for xAI Grok and MiniMax** (PR #10). Three Grok
  variants (4.3, 4.20, 4-1 fast — input/output only) and four
  MiniMax variants (M2.7 / M2.5 + highspeed — includes cache
  read/write tiers). New `docs/guides/copilot-providers.md` covers
  env-var setup and pricing characteristics for every supported
  provider. README's multi-provider list updated.

### Changed

- **Resource detail toolbar layout** — see "Resource toolbar
  Actions ▾ menu" above. Net effect: workload toolbars went from
  ~9 buttons inline to 4 inline + a dropdown.
- **Scale modal** — Scale moved from an inline-toolbar popover to a
  focused modal so it can be triggered from the new Actions menu
  without an awkward anchor mismatch (the popover would have
  anchored to a now-hidden button). Same modal pattern as Set
  image / Set resources / Set env. Enter-to-submit, autofocus.
- **Standalone agent manifests** (`deploy/agent/kubebolt-agent-{metrics,reader,operator}.yaml`)
  bumped from `agent:v0.2.0` to `agent:v0.2.2` so fresh installs
  pick up the leader-election self-heal + Hubble flow-aggregator
  fixes shipped in the agent's own 0.2.x cycle.

### Fixed

- **Pricing-prefix nondeterminism** in
  `apps/api/internal/copilot/pricing.go`. `PricingFor` was iterating
  `modelPricing` to find the longest matching prefix; Go's map
  iteration order is randomized, so once two keys overlapped
  (`minimax-m2.7` vs `minimax-m2.7-highspeed`, `gpt-5` vs
  `gpt-5-mini`), the function returned different prices on different
  invocations. Fix: pre-sort keys longest-first; the most specific
  key always wins. Guarded by
  `TestPricingFor_LongestPrefixWins`.
- **Secret-reveal auto-hide window** (Tier 2 #9, in-vivo
  iteration). Initial impl reset the global timer on every
  mousemove / keydown / scroll inside the modal, which made the
  60s auto-hide unpredictable: any cursor movement extended it
  indefinitely. Replaced with per-key fixed windows — predictable
  to the operator and the right semantic for shoulder-surfing
  protection (60 seconds, no exceptions, regardless of activity).
  Re-shows after auto-hide restart their own per-key timer.
- **Edit-metadata modal layout** for variable-width action
  buttons (REMOVE/UNDO text vs X icon for new rows). Without a
  fixed-width action slot, the input columns shifted across rows
  depending on which kind of action button rendered. Fixed-width
  `w-16` slot now keeps every input column aligned regardless of
  state.

## [1.8.0] — 2026-05-04

Resilience and first-use UX release. Agent-proxy clusters now survive
backend restarts; the post-restart reconnect window is no longer a
disruptive blank page; first-boot installs with zero clusters get a
clean empty-state with an Add-cluster CTA instead of a generic
"Cluster unreachable" page; and the Integrations catalog renders even
when no cluster is connected so a fresh install can browse what's
installable before connecting anything.

### Added

- **Persistent agent registry.** New `agents` BoltDB bucket captures
  every agent Hello (capabilities, displayName from
  `KUBEBOLT_AGENT_CLUSTER_NAME`, node, version) on connect and stamps
  `DisconnectedAt` on clean Unregister. On boot, records advertising
  the `kube-proxy` capability are replayed into
  `manager.agentProxyContexts` **before** the gRPC server starts
  accepting traffic — the cluster selector keeps showing every
  previously-connected agent-proxy cluster from the moment the
  backend boots, instead of going blank for the ~30s reconnect
  window. Records older than 24h with a non-zero `DisconnectedAt`
  are pruned (configurable via
  `KUBEBOLT_AGENT_REGISTRY_PRUNE_HORIZON`).
- **Connector auto-recovery.** When an agent registers and the
  manager has an agent-proxy context whose connector is currently
  failed (typical post-restart race: UI auto-switches before the
  agent has reconnected), `AddAgentProxyCluster` now spawns a
  goroutine that re-runs `connectToContextLocked` so the cluster
  recovers without a manual click on Retry. Pairs with a `cluster:connected`
  WebSocket broadcast that invalidates `['clusters']` +
  `['cluster-overview']` immediately on receipt, instead of waiting
  up to 30s for TanStack Query's next refetch tick.
- **Fast-fail on no-agent connect.** `connectToContextLocked` checks
  `agentRegistry.CountByCluster()` before `Connector.Start()` and
  bails sub-millisecond when zero agents are registered for that
  cluster_id — the user gets a 503 immediately instead of waiting
  the full `WaitForCacheSync(20s)` on list calls that were always
  going to fail. Auto-recovery then takes over once the agent dials
  in.
- **No-clusters empty state.** Layout detects `clusters: []` (Go's
  nil-slice JSON shape) and renders a centered `Cable` icon + "No
  clusters configured" + admin-only "Add cluster" CTA pointing at
  `/clusters`. The Topbar's selector reads "No clusters" instead of
  the prior misleading "loading…", and the dropdown stays
  interactive so admins reach Manage Clusters from there.
- **Waiting-for-agent empty state.** Distinct from "Cluster
  unreachable" — when the connector failed because no agent has
  registered yet (transient post-restart), Layout shows a spinning
  Loader2 + "Waiting for agent to register" copy and **no Retry
  button** (clicking it just re-fast-fails). The page auto-heals via
  the `cluster:connected` WS broadcast.
- **Platform routes bypass.** `/clusters`, `/admin/*`, and
  `/settings` always render their own page regardless of cluster
  state — so the user can manage clusters / users / integrations
  from inside an empty-state without any chicken-and-egg trap.
- **Integrations catalog without a cluster.** `/integrations` and
  `/integrations/{id}` left the `requireConnector` middleware
  group; handlers degrade to metadata-only with `StatusNotInstalled`
  + Health.Message="No cluster connected" when `conn==nil`. The
  Integrations page shows an info banner and disables Install /
  Manage buttons (with explanatory tooltips) until a cluster is
  available — install routes still 503 server-side so the gate is
  enforced regardless of UI state.
- **Workload Monitor coverage banner**, promised in 1.7.0 NOTES.
  Detects when fewer pods are reporting samples than declared
  replicas and renders an amber "Partial coverage — KubeBolt Agent
  has data for X of N replicas" banner that distinguishes a
  scheduling gap from a healthy chart. (Implementation landed in
  the priority-knobs commit; this release also fixes a label-name
  bug below.)
- **`make dev-clean` / `make dev-api-clean` targets.** Boot the API
  against an empty kubeconfig synthesized at
  `/tmp/kb-empty-kubeconfig.yaml` on every invocation — useful for
  testing the persistent-registry boot-restore path and the
  no-clusters empty-state UX without touching `~/.kube/config`.
- **Agent-proxy tunnel idle timeout + audit log** (partial — idle
  timeout and audit; max-duration / quotas / Prometheus metrics
  deferred). Every SPDY tunnel opened through
  the agent (exec, port-forward, file browser) now ships with a
  watchdog goroutine that closes the tunnel when no Read/Write has
  happened for `KUBEBOLT_AGENT_TUNNEL_IDLE_TIMEOUT` (default 5m) —
  catches orphan tunnels left behind when the agent crashes
  mid-session and the upstream HTTP client doesn't notice the EOF.
  Each tunnel emits one INFO log line on open and one on close with
  cluster_id, agent_id, request_id, path, reason
  (`local close` / `peer EOF` / `peer stream_closed: <reason>` /
  `multiplexor slot closed` / `idle timeout`), duration, and
  `bytes_in`/`bytes_out` — single grep'able lifecycle record per
  session.
- **Dashboard split into Overview / Capacity / Reliability sub-tabs.**
  The previous single-page Overview was carrying both the at-a-glance
  scan ("is everything fine?") and the investigation surface ("why
  is this slow / over-provisioned?"). They wanted different
  attention budgets, so they're now lenses on the same dashboard,
  driven by a sub-nav under the Topbar with `LayoutDashboard` /
  `Gauge` / `Activity` icons. The Sidebar's Overview item and the
  Topbar's Dashboard pill stay active across all three sub-tabs;
  active state is centralized in `apps/web/src/utils/routes.ts` so
  future sub-tabs land in one place. Active underline switched from
  `kb-accent` (brand green, reserved for Kobi / health-OK signals)
  to `status-info` (blue, the same selection color the Sidebar and
  Topbar use), which unifies the "I'm here" palette across the
  app.
- **Capacity sub-tab.** Investigation surface for "how is the cluster
  consuming, and is it sized right for what it's actually doing?"
  Same `RangeSelector` + `DataFreshnessIndicator` as Overview.
  Panels: 2×2 trends grid (CPU / Memory / Network / Filesystem) with
  overlaid deploy markers + tooltip-grouped "X deploys here" for
  same-bucket rollouts; **Recent Deploys** table backed by a new
  `/deploys` endpoint that walks ReplicaSet creation timestamps and
  emits `DeployEvent[]` with namespace/kind/name/deployedAt/image;
  **Top Workloads · CPU** ranks cluster-wide consumers using a
  `label_replace` chain that collapses ReplicaSet names to their
  Deployment (recovers the user-visible workload from the agent's
  one-step ownerRef enrichment); **Right-sizing Recommendations**
  applies deterministic rules (NEAR-LIMIT if P95 ≥ 80% × limit,
  OVER-PROV if P95 < 50% × request with absolute floor of 50m / 100Mi,
  NO-SPECS for workloads with neither). Each panel ships with an
  Ask-Kobi affordance — panel-level for summarization, plus per-row
  on Recent Deploys and Right-sizing where each row is its own
  actionable investigation; single-row payloads switch the prompt
  builder to a singular phrasing so the LLM stays narrow instead of
  re-summarizing the list.
- **Reliability sub-tab.** L7 lens on what the cluster is actually
  serving — surfaces only when Hubble HTTP metrics are flowing into
  VictoriaMetrics (`useHubbleAvailable` probe), so empty clusters
  don't see a "needs Hubble" placeholder. Five panels: **Cluster
  error rate** chart split into 4xx (amber) and 5xx (red) series so
  the tooltip answers "client mistakes or server breakage?" at a
  glance, with a `tooltipExtra` slot showing absolute volume context
  (total req/s, error req/s) at the hovered timestamp;
  **Top Workloads · Traffic** with a stacked status_class
  distribution bar, per-class chips with absolute rates, and a
  sparkline of req/s; **Top Workloads · Latency** with a prominent
  160×20 sparkline and an inline `min..max` range derived from the
  trend array (no extra query) — status breakdown lives in the
  tooltip only to avoid duplicating Traffic; **Error Hot-spots**
  ranks pod-to-pod (collapsed to workload) flows by absolute error
  req/s, not percentage, so a low-volume but consistently-failing
  flow doesn't get buried; **Network Drops** surfaces L4 flows with
  `verdict=dropped` from `pod_flow_events_total` — the early-warning
  channel for NetworkPolicy violations and connection refused that
  the HTTP panels miss because they only see traffic that completed
  the handshake. Per-row Kobi on Error Hot-spots and Network Drops
  for focused investigation. Cross-cutting: shared
  `StatusDistribution` module with `useWorkloadStatusDist` hook so
  Traffic and Latency dedupe the same VM round-trip via TanStack
  Query's queryKey cache.
- **`MetricChart` `tooltipExtra` slot.** Optional callback receiving
  the hovered unix timestamp and returning JSX rendered below the
  standard payload, behind a divider. Lets a page surface
  out-of-band context (a separate range query, a joined map) without
  forcing every chart in the app to learn about it. Default
  behavior unchanged for charts that don't pass the prop. Also
  added `'percent'` to `UnitKind` (label `%`, divisor 1) and an
  `errorRate` accent (red `#ef4056`) to `METRIC_ACCENTS`.
- **`PanelInquiry` Kobi triggers.** Five new panel kinds in
  `apps/web/src/services/copilot/triggers.ts`:
  `top_consumers_cpu`, `right_sizing`, `recent_deploys`,
  `top_workloads_traffic`, `error_hotspots`, `top_latency`,
  `network_drops`. Each carries multi-row (lead/close) phrasing for
  panel-level Ask-Kobi and singular phrasing (`singleLead` /
  `singleClose`) for per-row Ask-Kobi, with operational hints baked
  in where useful — e.g. `error_hotspots` reminds the LLM that
  4xx points at the caller while 5xx points at the receiver, and
  `network_drops` enumerates likely causes (NetworkPolicy,
  connection refused, host firewall, pod down) so the model doesn't
  have to guess.

### Changed

- **Welcome before Register on the agent gRPC handshake.** Server
  now sends the Welcome envelope BEFORE adding the agent to the
  registry, closing a race where the new connector auto-retry could
  route a kube_request through the multiplexor while a DaemonSet
  pod was still mid-handshake — the agent's reader bailed with
  `expected Welcome, got KubeRequest` and went into a 1-minute
  backoff. With this fix the multiplexor only ever sees agents that
  have completed handshake.
- **`agents` BoltDB bucket** added to `auth.NewStore` schema. Lives
  in the same database file as `users`, `tenants`, etc. Backwards-
  compatible: missing on first boot of an upgraded install, created
  on next start.
- **WebSocket message types** add `cluster:connected` for connector
  recovery events. Frontend `useWebSocket` invalidates
  `['clusters']` + `['cluster-overview']` immediately on receipt,
  bypassing the existing 2s overview-debounce.

### Fixed

- **Workload Monitor "Partial coverage" banner false-fired on every
  multi-replica workload.** The count query grouped by `pod` (Prom
  convention) but the agent shipper emits the label as `pod_name`;
  grouping by a non-existent label collapsed every matching series
  into one bucket, so `count(...)` returned 1 regardless of how
  many replicas were observed. Switched to `by (pod_name)`. Verified
  against VictoriaMetrics: same selector returned 2 for a 2-replica
  deployment with the corrected label, vs 1 with the old one.
- **Agent flow aggregator silently dropped every `verdict=dropped`
  flow** (`packages/agent/internal/flows/aggregator.go`). The
  pod-to-pod path filtered out flows whose direction wasn't `EGRESS`
  to avoid double-counting forwarded traffic — each forwarded
  packet appears twice (egress on the source node, ingress on the
  destination), and we keep the egress observation. But Cilium
  emits dropped flows with `TRAFFIC_DIRECTION_UNKNOWN` (the SYN was
  rejected before direction classification kicked in) and they
  appear exactly once at the denial point. The EGRESS filter was
  swallowing every drop in clusters with NetworkPolicies active, so
  `pod_flow_events_total{verdict="dropped"}` never reached
  VictoriaMetrics and the new Reliability tab's Network Drops panel
  was perma-empty regardless of how many drops were actually
  happening — its empty state ("NetworkPolicies are passing —
  nothing's silently blocked") was a false positive in the worst
  way: looked reassuring, said nothing about reality. Fix: bypass
  the `is_reply` and `EGRESS-only` checks when verdict is
  `dropped`. Verified end-to-end against a temporary
  `CiliumNetworkPolicy` with `ingressDeny`: drops appeared in
  `cilium hubble observe`, in
  `pod_flow_events_total{verdict="dropped"}` in VM, and in the
  Network Drops panel within ~30s.
- **Sub-tabs active underline used `kb-accent` (brand green)
  instead of `status-info` (selection blue).** Inconsistent with
  every other "I'm here" indicator in the app — Sidebar items, the
  Topbar Dashboard pill, etc. all use blue. Switched to
  `border-status-info`; brand green stays reserved for Kobi /
  health-OK signals so the two color meanings don't collide.
- **Sidebar's Overview item and Topbar's Dashboard pill went
  inactive on `/capacity` and `/reliability`.** Both used
  `<NavLink to="/" end>`, which only matches the exact `/` route —
  but conceptually the dashboard is a single surface with three
  sub-tabs. Active state is now driven by `isDashboardPath()` from
  `apps/web/src/utils/routes.ts`, which checks the pathname
  against a centralized `DASHBOARD_PATHS` list. Future sub-tabs
  add to one place.

## [1.7.0] — 2026-05-01

Quality-of-life release focused on the day-to-day operator views: list
pages stop reordering on you, Node detail finally shows what's
allocated and who's eating it, and Cluster Map's Traffic layout
explains itself instead of going blank when there's nothing to draw.

### Added

- **Node detail: Allocation panel + Top consumers + schedulable
  indicator.** New section on the Node Overview tab shows the sum of
  pod requests and limits across allocatable for both CPU and memory,
  with bars colored by saturation (green < 75%, amber 75–90%, red ≥ 90%)
  and an overcommit overlay when limits exceed allocatable. Below it,
  a Top Consumers panel lists the 5 pods with the highest CPU and
  memory requests on the node. Plus a Pods count vs max-pods readout
  and Schedulable indicator (cordoned shows in amber). Answers the
  triage question "is this node full and who's behind it?" without
  shelling out to `kubectl describe node`.
- **Node detail: Pods tab.** Lists every pod scheduled on the node
  with the same CPU/Memory cells used elsewhere. Powered by a new
  `?node=` filter on `/resources/pods` that the agent-proxy and direct
  paths both support.
- **Click-to-filter on the Node column** in the Pods list. Hover any
  Node cell to reveal a filter icon; clicking scopes the list to that
  node via a `?node=` URL param. A chip below the filter bar shows the
  active filter and clears it. URL-shareable so a triage link to "pods
  on node X" can be sent over Slack without recreating the filter.
- **Sortable CPU and Memory columns** on Pods, Deployments,
  StatefulSets, DaemonSets, Jobs lists. Click the header to sort by
  absolute usage in millicores or bytes. The accessor matches what's
  rendered in the cell so the order doesn't lie.

### Changed

- **WebSocket informer events no longer broad-invalidate `['resources']`**
  on every change. On active clusters that was firing dozens of
  invalidations per second, drowning the user-configured refresh
  interval and causing visible mid-second list reorders. Lists now
  refresh on the configured cadence; targeted invalidation after
  explicit mutations (Kobi Execute, Scale / Restart / Delete) keeps the
  post-action freshness UX. Detail pages, cluster overview, and
  topology still WS-invalidate (the latter two debounced 2s).
- **Resource list sort defaults to name asc and persists per resource
  type** in localStorage. The backend also pre-sorts by name when no
  `?sort=` is given so paginated lists are stable across consecutive
  requests — without this, a single item could drift between page 1
  and page 2 because the informer cache is map-iterated.
- **Pagination control centered** below resource lists so the floating
  Kobi sigil no longer covers the Next-page button on small viewports.
- **Cluster Map Traffic layout** now distinguishes "agent missing" from
  "agent connected but no flows arriving" with two distinct CTAs, both
  centered on an empty canvas. Previously the second case rendered as
  a totally blank page with no explanation.
- **Workloads-by-namespace section** on the Overview dashboard sorts
  workloads alphabetically inside each namespace; without this they
  came out in random informer-cache order on every refresh. The header
  also now reads "Workloads by namespace" (was the half-Spanish
  "Workloads por namespace").

### Notes

A bug to be aware of (not fixed in this release): the workload Monitor
charts on Deployment / StatefulSet / DaemonSet detail pages multiply
limit / request reference lines by replica count but the data series
sums whatever VictoriaMetrics has — when the agent doesn't cover every
node carrying a replica (saturated node, NoSchedule taint, etc.), the
chart shows ample headroom while individual pods are at limit. Issue
tracked; defensive coverage-gap banner planned for the next release.

## [1.6.1] — 2026-04-30

Patch release with two changes: a relicense to Apache 2.0 (the standard
for cloud-infrastructure projects in the CNCF / Hashicorp / Kubernetes
ecosystem), and a `go vet` fix that was failing CI on `main` since
the agent-proxy work introduced an if-true scope idiom the lostat
checker cannot follow. v1.6.0 stays MIT — Apache 2.0 applies starting here.

### Changed

- **License: MIT → Apache 2.0.** Apache 2.0 brings explicit patent grant
  and patent retaliation, explicit trademark protection (the license
  does NOT grant rights to use the KubeBolt or Kobi names), and the
  procurement-friendly profile that virtually every enterprise legal
  team has pre-approved. The relicense covers files updated in this
  commit: `LICENSE` (full Apache 2.0 standard text + project copyright),
  new `NOTICE` file (per Apache 2.0 best practice), README badge and
  License section, both helm charts' `artifacthub.io/license`, the
  homebrew formula template, and the AboutModal UI. Prior commits
  remain under MIT (which permits the relicense); v1.6.0 binaries
  already in the wild stay MIT for their consumers.

### Fixed

- **`go vet` cancel-leak warning** in `apps/api/internal/cluster/connector.go`.
  The kube-system UID lookup wrapped its context in an `if ...; true { }`
  block intended to limit the variable scope, but `defer cancel()` runs
  at function exit regardless of block scope, so the construct was a
  no-op the lostat checker could not analyze. Replaced with a plain
  `cancel`/`defer` pair. Behavior identical, CI green.
- **Flaky `TestValidateAccessToken_RejectsTampered`** (~6% failure rate)
  in `apps/api/internal/auth/jwt_test.go`. The test flipped the last
  char of the JWT's base64url signature to invalidate it, but a base64url
  signature's last char carries only 4 meaningful bits + 2 filler bits,
  so distinct chars with the same 4-bit prefix decode to the same byte
  — flipping the last char to 'A' or 'B' fell into that equivalence class
  for 4 of 64 valid signatures. The test now flips a char in the middle
  of the signature, where all 6 bits are meaningful and any flip
  guarantees an invalid signature. Behavior of the validation code is
  unchanged; the test just stopped lying.

### Notes

The release CI pipeline gained two improvements during the v1.6.0
release attempt that landed in v1.6.0 itself but are worth flagging
for operators tracking the release infrastructure:

- `apps/api/Dockerfile` now expects the repo root as build context
  (because `apps/api/go.mod` has a replace directive into
  `../../packages/proto`). The release workflow uses `context: .` and
  `file: apps/api/Dockerfile` to match.
- `publish-chart` now gates on `build-api` and `build-web` succeeding
  so a failed image build no longer leaves a broken chart pointing at
  a non-existent image.

Both fixes are present in v1.6.0 (commit `19dcba4`).

---

## [1.6.0] — 2026-04-30

Feature release with three large-scale streams:

- **Kobi** — the AI Copilot becomes a named agent with a senior-SRE
  voice and a visual identity (Sigil + state-aware avatar).
- **Cluster mutations via the AI Copilot** — propose / confirm /
  execute pattern so the LLM can recommend state-changing actions
  without ever holding the cluster credential. Operator clicks
  Execute; mutation runs under the operator's RBAC role.
- **Agent-as-K8s-API-proxy** — the agent can tunnel arbitrary
  Kubernetes API requests (including SPDY upgrades for exec, files,
  port-forward) so KubeBolt operates on clusters where it has no
  direct control-plane access.

Plus per-tenant agent-ingest auth, real-time UX hardening, Cluster Map
flow-classification fixes, and prompt-cache cost optimizations.

No API breakage for the API/web surface. The agent protocol changed
(AgentChannel v2, KubeStreamData/Ack), so operators with deployed
agents must upgrade to **agent-v0.2.0+** — released on its own track
on 2026-04-29 and required for any A/B agent-channel functionality.

### Added

- **Cluster mutations via the AI Copilot** — propose / confirm / execute
  pattern. The LLM emits a structured `ActionProposal` payload as a tool
  result; the frontend renders it as an interactive card; the operator
  clicks **Execute** (or **Dismiss**); the existing mutation endpoint
  runs under the **operator's** RBAC role, never the LLM's. Closes the
  prompt-injection vector for state-changing operations. Four actions
  shipped:
  - `propose_restart_workload` — rollout restart (Deployment / STS / DaemonSet)
  - `propose_scale_workload` — scale to N replicas (0 to pause)
  - `propose_rollback_deployment` — `kubectl rollout undo`, default to previous
  - `propose_delete_resource` — destructive, irreversible, three stacked
    safeguards: blast-radius preview computed server-side (owned pods,
    services left without endpoints, orphaned HPAs, retained PVCs from
    StatefulSets, pods that mount the ConfigMap/Secret), typing-to-confirm
    for `risk=high`, RBAC Admin required at the endpoint. HPAs are part
    of the whitelist as of this release.
- **Real-time UX: WebSocket invalidates detail-page + topology queries**
  (Phase 1.10 — Real-Time UX Hardening). The WS handler used to invalidate
  only list views; now it also invalidates `['resource-detail', type, ns,
  name]` so detail pages reflect Pending → ContainerCreating → Running
  transitions instantly, plus topology graph invalidation debounced to
  2s to match the backend's rebuild cadence. Cluster-scoped resources
  match on `namespace='_'` (the placeholder the detail route uses for
  Nodes etc.).
- **Kobi — agent identity, voice, and visual mark** replaces "AI Copilot"
  - **Sigil**: a deconstructed K with an intelligence dot, four states
    (static / watching / investigating / awaiting). Color encodes state:
    emerald for idle, amber for active tool calls, sky for proposal
    pending operator decision. The avatar background tints in the same
    colour family at small render sizes so transitions are perceptible.
    Assets in `apps/web/src/assets/kobi/sigil/`.
  - **Three-layer system prompt** (~50KB rendered) embedded into the
    binary via `//go:embed`:
    - `kobi-identity.md` — core identity, voice principles, language
      mirroring, model-agnostic ("you are Kobi" — may acknowledge
      Anthropic Claude or OpenAI GPT only when asked directly).
    - `kobi-copilot.md` — Copilot-mode communication contract, with
      explicit rules for quantification, scope discipline on resource
      metrics, scannability, and the closing-investigation shape
      (mechanism → impact → options → pick).
    - `kobi-few-shots.md` — voice examples in canonical Kobi register
      plus anti-patterns (no marketing language, no performative warmth,
      no emoji warning markers, no vague impact claims).
  - **Operational appendix** preserves every existing Copilot capability
    (tool catalog, proposal whitelist, get_pod_logs intent heuristics,
    redaction policy, error handling) but rephrased without `⚠️` markers
    that conflict with Kobi's voice.
  - **Awaiting state wired** to pending action proposals (the operator
    has a card waiting for Execute / Dismiss). Sigil + avatar transition
    to sky tones; back to emerald after Execute or Dismiss.
  - **UI rebrand**: chat panel header, message avatars, toggle launcher,
    Ask Kobi buttons (Insights, Events, Resource Detail, External
    Endpoint, Cluster Map, Metric Charts), proposal card header, sidebar
    admin entry, About modal. Internal identifiers (component names,
    hooks, types, endpoint paths) unchanged — purely UX-visible.
- **Agent-as-K8s-API-proxy**
  - The agent can now proxy arbitrary Kubernetes API requests back to
    the apiserver, so KubeBolt can drive clusters it has no direct
    access to. Backend wires this through `AgentProxyTransport` with a
    watch adapter and a `ClusterAccess` factory selecting between
    `local` and `agent-proxy` modes per cluster.
  - **SPDY upgrade tunneling** on the channel so exec, file browsing
    and port-forward all work end-to-end through the proxy. Connection /
    Upgrade headers now preserved on upgrade requests; SPDY tunnel
    plumbing in API exec/files/portforward; `CancelRequest` no-op
    silences a noisy client-go warning.
  - **Auto-registration** of agent-proxy clusters (opt-in via
    `KUBEBOLT_AGENT_PROXY_ENABLED`). Agent forwards its cluster name in
    `Hello.Labels`; backend suffixes display name with `(via agent)` so
    operators can tell at a glance.
  - **Multi-agent per cluster** support — the channel multiplexor now
    serves N agents per cluster (DaemonSets ship one per node).
  - **Operator-tier RBAC manifest** for agents that need full proxy
    access.
- **Agent ingest auth**
  - Bearer-token authentication on the agent ingest gRPC channel, with
    optional mTLS and Kubernetes ServiceAccount projected-token review
    via the apiserver TokenReview API.
  - Per-tenant token storage in BoltDB with admin REST endpoints
    (`/admin/tenants/...`) for token CRUD.
  - **Admin UI** at `/admin/agent-tokens` for token issuance and
    revocation (single-tenant in OSS; multi-tenant flagged
    `ENTERPRISE-CANDIDATE`).
  - Helm chart values for auth + TLS + projected SA token mount on the
    agent side; tokenreviews RBAC + agent ingest service template on
    the API side.
  - End-to-end tests in `apps/api/internal/agent/e2e_*` that spin up a
    kind cluster and exercise the auth flow.
- **Per-tenant rate limiter** on agent ingest (token-bucket per tenant,
  flagged `ENTERPRISE-CANDIDATE`).
- **`propose_delete_resource`** now supports HPAs in addition to the
  prior whitelist.
- **Make targets** for agent deployment with auth (`agent-deploy-auth`)
  and a manifest template with the ingest-token mount.

### Changed

- **Kobi system prompt is byte-stable across requests** (Phase 6). The
  `clusterName` and `currentPath` are no longer interpolated into the
  system text — they're prepended to the operator's first user message
  via a new `BuildSessionContext` helper. Anthropic's prompt cache now
  hits the same prefix regardless of cluster, view, or operator,
  cutting `cache_creation` writes for warm sessions. Validated A/B on
  the demo cluster: cross-restart cache survival, view-switch tolerance,
  and reachable cache_write = 0 in optimal warm-cache conditions.
- **Voice tuning** during Kobi rollout (two rounds, captured in
  `kobi-few-shots.md` anti-patterns):
  - Quantify whenever you have the number — no "varias peticiones por
    segundo" when logs gave you "~15–20 req/s per pod".
  - Completeness on overview-shape requests — list every namespace, not
    a filtered "interesting" subset.
  - Range of options when proposing actions — three options ordered by
    impact including "do nothing", not a binary "yes/no".
  - Be explicit about scope in resource metrics — per-pod vs aggregate
    vs per-node, always labelled, and the math has to close.
- **Admin "Copilot Usage"** renamed to **"Kobi Usage"**. Same analytics,
  same per-session cost breakdown — just reflects the renamed agent.
- **Cluster auto-registration** suffixes agent-proxy cluster display
  names with `(via agent)` so operators can distinguish them from
  locally-configured clusters.
- **Topology query** consolidated into the standard `useResources` hook
  shape, gaining a 60-second `refetchInterval` fallback (in case the WS
  handler is disconnected) and `retry: 2` to survive transient backend
  hiccups. Real-time freshness still driven by the WS handler; the
  poll is the safety net.

### Fixed

- **Cluster Map: Hubble flow misclassification of pod IPs as external.**
  When Hubble dropped the destination identity (resolver race against pod
  restarts, identity propagation, or hostNetwork hops), pod-to-pod flows
  ended up in the synthetic "external" region. Now the backend recovers
  the mapping from cluster state already in memory (pod IPs from the
  lister, PodCIDR ranges from nodes): IP-matches-pod → rewrite as
  pod-to-pod; IP-in-PodCIDR-but-stale → drop; IP-outside-all-PodCIDRs
  → keep external, attach hostname from recent DNS if available. New
  `PodLister` / `NodeLister` accessors on the Connector for callers
  that need informer state without re-querying the API server.
- **Topbar z-index** raised so the cluster switcher and global search
  stay above admin overlays (was at z-200, same as `IntegrationDetailPanel`;
  now z-400).
- **Copilot config fetch race**: `/copilot/config` now waits for
  AuthProvider's silent-refresh init() before firing, so the chat
  toggle no longer requires a manual page refresh on first load when
  the auth token wasn't yet attached.
- **Agent-proxy SPDY tunnel** previously dropped Connection / Upgrade
  headers, breaking exec/files/portforward through the proxy. Headers
  now preserved end-to-end.
- **Agent integrations admin** pre-flights now check existing operator
  RBAC before re-creating, preventing duplicate ClusterRoleBindings on
  re-install.
- **Release workflow**: pre-release tags (`-rc`, `-beta`, `-alpha`) and
  agent-only releases no longer claim "Latest" on the repo's releases
  page.
- **`get_kubebolt_docs`** scope expanded to cover Kobi-rebranded surfaces
  (panel toggle, sigil states, awaiting transitions).

### Breaking — agent only

These changes affect operators with deployed agents only. The API/web
surface is unchanged for users without agents.

- **Protocol bump: AgentChannel v2** replaces AgentIngest v1
  (`feat(proto)!: AgentChannel v2`). A v0.1.x agent will not connect to
  a 1.6.0 backend.
- **`KubeStreamData` / `KubeStreamAck`** are new proto messages required
  for the SPDY upgrade tunnels (`feat(proto)!: KubeStreamData + KubeStreamAck`).
- **Agent v0.2.0** ships these protocol changes plus 3-tier RBAC
  (metrics / reader / operator) and the OSS distribution shape (helm
  chart + raw manifest). Released independently on the `agent-v*` tag
  track on 2026-04-29.

**Upgrade path:** bump backend to 1.6.0 + update agent images to
`agent-v0.2.0` (or later). Helm chart bumps both in lock-step.

### Known issues (carried forward)

- `/cluster/overview` still returns zero for `health.insights.*` counters.
- Tool-result JSON truncation is still byte-aligned.

### What's next

- Phase 4 of Kobi launch — inline 👍/👎 feedback per response — deferred
  until production traffic is meaningful.
- Multi-user / multi-cluster cache sharing benefit of Phase 6 not yet
  measured (single-user A/B only); production usage will quantify.

---

## [1.5.1] — 2026-04-22

Patch release focused on making auto-compact reliable. The 1.5.0 trigger
sometimes failed to fire on follow-up questions, and when it did fire it
often freed little because the bulky tool_results lived in the preserved
tail. A third bug could truncate a Copilot response when a mid-request
compact stubbed the active turn's tool_results before the LLM had
processed them.

### Fixed

- **Auto-compact trigger misses on round 0 of follow-up questions.**
  The backend underestimated context size because `ApproxTokens(messages)`
  ignored the system prompt plus tool definitions (~15–20k tokens) and
  was loose on JSON-dense tool results. The frontend now carries the
  provider-reported usage of the previous round as a hint; the backend
  seeds its check from that value so round 0 sees the same number the
  UI shows. A server-side system-and-tools overhead estimate closes the
  gap when the hint is absent.
- **Compacts that freed nothing ("1 turn folded · 25k → 25k").** The
  bulky tool_results lived in the preserved tail, not in the folded
  history, so folding old turns alone rarely saved much. Compact now
  stubs tool_results in the preserved tail too. The LLM keeps user
  text, assistant text and tool_call metadata intact and can re-fetch
  raw data on demand.
- **Response truncated after mid-request compact.** A compact fired
  between rounds could stub the active turn's tool_results before the
  LLM had synthesized them, producing responses like "the output was
  truncated." `stubToolResults` now protects every message from the
  last user-text onward. Two regression tests lock this in.

### Added

- `CompactResult.ToolResultsStubbed` plus SSE/REST exposure so the UI
  banner and the admin usage drill-down can explain what the compact
  did, not just "N turns folded".
- Auto-compact falls back to stubbing tool_results in earlier turns
  when there aren't enough turns to fold. Short conversations with a
  heavy tool call now benefit too.
- Handler logs `copilot auto-compact noop` with a reason when neither
  folding nor stubbing applies, ending the "triggered without applied"
  mystery in the logs.

### Known issues (unchanged from 1.5.0)

- `/cluster/overview` still returns zero for `health.insights.*`.
- Tool-result JSON truncation is still byte-aligned.

---

## [1.5.0] — 2026-04-22

Major release centered on production-ready AI Copilot, multi-channel
notifications, admin analytics and a test suite that covers both
backend and frontend.

### Added

- **AI Copilot — conversation memory**
  - Auto-compact folds older turns into a summary when the context
    approaches the configured budget × threshold (80% default), using
    the provider's cheap-tier model (Haiku 4.5 / gpt-4o-mini) so the
    compaction itself barely spends tokens.
  - Manual "new session with summary" (scissors icon in the panel)
    folds the entire transcript into a single summary so the user can
    pivot topics without losing context.
  - Tool history now persists across turns — the backend returns the
    full messages array on `done` and the frontend replaces its state
    with it. Matches the accumulative context model documented by
    Anthropic and OpenAI.
  - Session counter in the panel shows the real input size reported by
    the provider (input + cache reads + cache creations), not a
    client-side approximation.
  - Transcript auto-clears on a successful cluster switch — prior
    conversation wouldn't apply to the new cluster's resources.
- **AI Copilot — product knowledge base**
  - New `get_kubebolt_docs` tool with ~25 hand-curated topics covering
    UI surfaces, admin pages, configuration and keyboard shortcuts.
  - Tool description inlines the topic list so the LLM discovers keys
    without a round-trip; fuzzy-match fallback for off-by-one keys.
- **AI Copilot — scope guardrail**
  - System prompt now defines in-scope (Kubernetes, DevOps/SRE
    supporting cluster ops, KubeBolt) vs out-of-scope topics.
  - Out-of-scope questions get a one-sentence polite refusal with a
    redirect, never a partial answer.
- **AI Copilot — contextual triggers**
  - "Ask Copilot" buttons added to Insight cards, Resource Detail
    headers (Pods, Deployments, StatefulSets, Services, Nodes), and
    Warning events in the Events page.
  - Each button pre-loads a template prompt with the relevant context
    (cluster, namespace, name, symptom) and launches the Copilot panel.
- **AI Copilot — multi-provider support & caching**
  - GPT-5 / o-series compatibility via `max_completion_tokens`.
  - Anthropic prompt caching (`cache_control: ephemeral`) on system
    prompt + tool definitions.
  - OpenAI automatic caching parsed from `prompt_tokens_details.cached_tokens`
    and normalized to the Anthropic convention.
  - Fallback provider with auto-retry on 429 / 5xx.
- **Admin — Copilot Usage analytics** (`/admin/copilot-usage`)
  - Tiles: sessions, tokens billed + cache hit %, estimated USD cost
    (list-price per provider/model), avg duration + compact counts.
  - Stacked-bar timeseries chart (cache read / fresh input / output).
  - Top tools chart with call counts and error rates.
  - Recent sessions table with drill-down modal showing tool
    breakdown and compact events.
  - BoltDB-backed retention: 30 days / 5000 entries cap.
  - Configurable range (24h / 7d / 30d) with refresh button.
- **Admin — Notifications global settings**
  - Master enable/disable toggle.
  - Base URL for deep links in messages.
  - Resolved-insight alerts.
  - Email digest modes: instant / hourly / daily.
- **Structured logging**
  - `log/slog` JSON logger with daily rotation.
  - Per-session copilot logs include token breakdown, tool calls, tool
    bytes, duration, fallback flag and compaction events.
- **Testing**
  - 86 Go backend tests covering copilot, auth, config, insights,
    notifications and admin API handlers (race detector enabled in CI).
  - 14 frontend tests under vitest + jsdom for trigger prompt builders,
    suggestion generator and compact endpoint serialization.
  - CI now runs `go vet`, `go test -race` and `npm test` before build.

### Changed

- Context window sizes corrected: Claude Sonnet 4.6 and Opus 4.6/4.7 now
  report their true 1M-token budgets.
- AskCopilotButton refreshed with gradient + ring + hover glow to
  distinguish the AI entry points from the standard UI chrome.
- Admin pages (Clusters, Users, Notifications) use the full content
  width with a 3-column notification channel grid.
- Pre-release tags (`-rc`, `-beta`, `-alpha`) are auto-detected in the
  release workflow so the GitHub Release is correctly marked.

### Fixed

- Copilot chat panel: assistant messages no longer overflow the panel
  on long responses.
- Input textarea returns focus automatically after the Copilot finishes
  responding, so the user can keep typing without clicking.
- Conversation memory: removed tool-result elision (which was actively
  invalidating provider prompt caches) in favor of compaction. Measured
  sessions saw ~2× reduction in billed tokens once the caches stay warm
  across questions.
- Usage store: prune by cap now iterates the cursor instead of relying
  on `b.Stats()`, which didn't reflect pending writes inside a
  transaction and left the bucket one entry over the cap.

### Known issues

- `/cluster/overview` currently returns zero for `health.insights.*`
  counters because `Connector.GetOverview` doesn't pass the active
  insights through `GetHealth`. Pending for a follow-up release.
- Tool-result JSON truncation is byte-aligned; a structure-aware
  truncator is on the roadmap.

---

## [1.4.0] — 2026-03-28

Previous stable release. See git history for commits in range
[`v1.3.0..v1.4.0`](https://github.com/clm-cloud-solutions/kubebolt/compare/v1.3.0...v1.4.0).

## Earlier

Release history for 1.0.x through 1.3.0 is available in the GitHub
releases page: <https://github.com/clm-cloud-solutions/kubebolt/releases>.
