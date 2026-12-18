package main

import (
	"context"
	crypto_rand "crypto/rand"
	"embed"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/kubebolt/kubebolt/apps/api/internal/agent"
	"github.com/kubebolt/kubebolt/apps/api/internal/agent/channel"
	"github.com/kubebolt/kubebolt/apps/api/internal/api"
	"github.com/kubebolt/kubebolt/apps/api/internal/audit"
	"github.com/kubebolt/kubebolt/apps/api/internal/auth"
	"github.com/kubebolt/kubebolt/apps/api/internal/cluster"
	"github.com/kubebolt/kubebolt/apps/api/internal/config"
	"github.com/kubebolt/kubebolt/apps/api/internal/copilot"
	"github.com/kubebolt/kubebolt/apps/api/internal/fieldmanager"
	"github.com/kubebolt/kubebolt/apps/api/internal/findings"
	"github.com/kubebolt/kubebolt/apps/api/internal/insights"
	"github.com/kubebolt/kubebolt/apps/api/internal/integrations"
	"github.com/kubebolt/kubebolt/apps/api/internal/logging"
	"github.com/kubebolt/kubebolt/apps/api/internal/mcpcatalog"
	"github.com/kubebolt/kubebolt/apps/api/internal/mcpgateway"
	"github.com/kubebolt/kubebolt/apps/api/internal/models"
	"github.com/kubebolt/kubebolt/apps/api/internal/notifications"
	"github.com/kubebolt/kubebolt/apps/api/internal/opsmetrics"
	"github.com/kubebolt/kubebolt/apps/api/internal/settings"
	"github.com/kubebolt/kubebolt/apps/api/internal/updatecheck"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
	"github.com/kubebolt/kubebolt/apps/api/internal/websocket"
	"k8s.io/client-go/dynamic"
)

// version is set at build time via -ldflags.
var version = "dev"

// frontendFS embeds the production-built React frontend.
// When building the single binary, copy apps/web/dist/ to apps/api/cmd/server/web/dist/
// before running go build. If the directory doesn't exist, the binary works in API-only mode.
//
//go:embed all:web/dist
var embeddedFS embed.FS

const helpText = `KubeBolt %s — The AI operations platform for Kubernetes

USAGE:
  kubebolt [flags]

FLAGS:
  --kubeconfig PATH         Path to kubeconfig file (default: $KUBECONFIG or ~/.kube/config)
  --port N                  HTTP server port (default: 8080)
  --host ADDR               Bind address (default: 0.0.0.0)
  --open                    Auto-open browser on start
  --metric-interval N       Metrics polling interval in seconds (default: 30)
  --insight-interval N      Insight evaluation interval in seconds (default: 60)
  --version                 Print version and exit
  --help                    Show this help message

ENVIRONMENT VARIABLES:
  Configuration is also loaded from a '.env' file in the current directory.
  CLI flags > system env vars > .env file > defaults.

  Logging:
    KUBEBOLT_LOG_LEVEL              debug | info (default) | warn | error
    KUBEBOLT_LOG_FORMAT             text (default) | json
    KUBEBOLT_LOG_DIR                When set, tees logs to $DIR/kubebolt.log
    KUBEBOLT_AI_DEBUG               legacy; "1" forces LOG_LEVEL=debug

  Authentication:
    KUBEBOLT_AUTH_ENABLED           Enable login (default: true)
    KUBEBOLT_ADMIN_PASSWORD         Initial admin password (generated if unset)
    KUBEBOLT_JWT_SECRET             JWT signing secret (persisted in DB if unset)
    KUBEBOLT_DATA_DIR               Directory for user database (default: ./data)

  AI Copilot (optional, BYO key):
    KUBEBOLT_AI_PROVIDER            anthropic | openai
    KUBEBOLT_AI_API_KEY             Provider API key (enables copilot)
    KUBEBOLT_AI_MODEL               Model name (uses provider default if unset)
    KUBEBOLT_AI_BASE_URL            Custom endpoint for self-hosted providers

EXAMPLES:
  # Connect to current kubeconfig context
  kubebolt

  # Specific kubeconfig and port
  kubebolt --kubeconfig ~/.kube/prod.yaml --port 3000

  # Auto-open browser on start
  kubebolt --open

  # Use a .env file in the current directory for configuration
  echo "KUBEBOLT_ADMIN_PASSWORD=MyPass123" > .env
  kubebolt

LINKS:
  Website:       https://clm-cloud-solutions.github.io/kubebolt/
  Documentation: https://clm-cloud-solutions.github.io/kubebolt/docs.html
  GitHub:        https://github.com/clm-cloud-solutions/kubebolt
  License:       MIT
`

// fatal logs at error level with the given message/attrs and exits with code 1.
func fatal(msg string, args ...any) {
	slog.Error(msg, args...)
	os.Exit(1)
}

func main() {
	// Capture every KUBEBOLT_* env var as the FIRST thing main() does,
	// before any flag parsing or subsystem init can mutate the process
	// environment. Surfaced via /admin/settings/booted-with so operators
	// can answer "what did Helm wire into this container?" without
	// kubectl-exec to inspect /proc/1/environ.
	bootEnv := api.SnapshotKubeboltEnv(os.Environ())

	// Must run before anything can build a Kubernetes client: client-go parses
	// its feature gates from the environment on first read and caches them.
	// Placed after the snapshot on purpose — booted-with reports what Helm wired
	// in, not what we injected on top of it. See watchlist_gate.go.
	configureWatchListClient()

	// Enterprise-only one-shot subcommands (e.g. migrate-bolt-to-pg). No-op in
	// OSS; in EE it runs and exits the process if invoked, otherwise returns
	// and normal boot continues.
	runEESubcommands()

	cfg := config.DefaultConfig()

	var host string
	var showVersion bool
	var openBrowser bool
	var resetAdminPassword string

	flag.Usage = func() {
		fmt.Fprintf(os.Stderr, helpText, version)
	}

	flag.StringVar(&cfg.Kubeconfig, "kubeconfig", "", "Path to kubeconfig file")
	flag.IntVar(&cfg.Port, "port", cfg.Port, "HTTP server port")
	flag.StringVar(&host, "host", "0.0.0.0", "Bind address")
	flag.IntVar(&cfg.MetricInterval, "metric-interval", cfg.MetricInterval, "Metrics polling interval in seconds")
	flag.IntVar(&cfg.InsightInterval, "insight-interval", cfg.InsightInterval, "Insight evaluation interval in seconds")
	flag.BoolVar(&openBrowser, "open", false, "Auto-open browser on start")
	flag.BoolVar(&showVersion, "version", false, "Print version and exit")
	flag.StringVar(&resetAdminPassword, "reset-admin-password", "", "Reset the admin user's password to the given value, then exit. For helm: kubectl exec deploy/kubebolt-api -- kubebolt --reset-admin-password=NEW")
	flag.Parse()

	if showVersion {
		fmt.Printf("KubeBolt %s\n", version)
		os.Exit(0)
	}

	// Reset-admin-password mode: open the auth DB, change the admin
	// user's password hash, exit. Bypasses the rest of the boot path
	// because we don't want to spin up a server while we're rotating
	// credentials. Mirrors `grafana-cli admin reset-admin-password`.
	if resetAdminPassword != "" {
		if err := runResetAdminPassword(resetAdminPassword); err != nil {
			fmt.Fprintf(os.Stderr, "reset-admin-password: %v\n", err)
			os.Exit(1)
		}
		fmt.Fprintln(os.Stderr, "admin password reset OK")
		os.Exit(0)
	}
	// Env-var path for the helm upgrade flow: helm sets
	// KUBEBOLT_RESET_ADMIN_PASSWORD on the deployment, the new pod
	// (with strategy=Recreate the old one is already gone, so the
	// BoltDB lock is free) runs the reset and CONTINUES normal boot
	// — server starts as usual with the new password active. The
	// operator removes the value on the next helm upgrade.
	if v := strings.TrimSpace(os.Getenv("KUBEBOLT_RESET_ADMIN_PASSWORD")); v != "" {
		if err := runResetAdminPassword(v); err != nil {
			fatal("reset-admin-password env failed", slog.String("error", err.Error()))
		}
		slog.Info("admin password reset via KUBEBOLT_RESET_ADMIN_PASSWORD; remove this env var on the next upgrade")
	}

	// Load .env file (if present) before reading any config.
	// System env vars take precedence — .env only fills in gaps.
	config.LoadDotEnv(".env")

	// Install the structured logger as early as possible, after .env is loaded
	// so KUBEBOLT_LOG_* vars from the file are honored.
	logging.Setup(logging.LoadOptionsFromEnv())

	if cfg.Kubeconfig == "" {
		if env := os.Getenv("KUBECONFIG"); env != "" {
			cfg.Kubeconfig = env
		} else {
			home, _ := os.UserHomeDir()
			cfg.Kubeconfig = home + "/.kube/config"
		}
	}

	// Check if frontend is embedded
	var frontendFS fs.FS
	if dir, err := fs.Sub(embeddedFS, "web/dist"); err == nil {
		if _, err := fs.Stat(dir, "index.html"); err == nil {
			frontendFS = dir
			slog.Info("embedded frontend detected")
		}
	}

	mode := "api-only"
	if frontendFS != nil {
		mode = "single-binary"
	}
	slog.Info("kubebolt starting",
		slog.String("version", version),
		slog.String("kubeconfig", cfg.Kubeconfig),
		slog.String("listen", fmt.Sprintf("%s:%d", host, cfg.Port)),
		slog.String("mode", mode),
	)

	// The external MCP connectors' catalog. Built this early so an invalid
	// catalog stops the boot before anything else starts, and built whether
	// or not the gateway runs: the router lists it either way.
	mcpCatalog := mustMCPCatalog()

	// Create WebSocket hub
	wsHub := websocket.NewHub()
	opsmetrics.WSClients(wsHub.ClientCount)
	go wsHub.Run()

	// Create Cluster Manager (handles connector, collector, engine lifecycle)
	manager, err := cluster.NewManager(
		cfg.Kubeconfig,
		wsHub,
		time.Duration(cfg.MetricInterval)*time.Second,
		time.Duration(cfg.InsightInterval)*time.Second,
	)
	if err != nil {
		fatal("failed to create cluster manager", slog.String("error", err.Error()))
	}
	defer manager.Stop()

	// Load copilot configuration from KUBEBOLT_AI_* env vars
	copilotCfg := config.LoadCopilotConfig()
	if copilotCfg.Enabled {
		attrs := []any{
			slog.String("provider", copilotCfg.Primary.Provider),
			slog.String("model", copilotCfg.Primary.Model),
		}
		if copilotCfg.Fallback != nil {
			attrs = append(attrs,
				slog.String("fallbackProvider", copilotCfg.Fallback.Provider),
				slog.String("fallbackModel", copilotCfg.Fallback.Model),
			)
		}
		slog.Info("AI copilot enabled", attrs...)
	} else {
		slog.Info("AI copilot disabled (KUBEBOLT_AI_API_KEY not set)")
	}

	// Load auth configuration from KUBEBOLT_AUTH_* env vars
	authCfg := config.LoadAuthConfig()

	var authHandlers *auth.Handlers
	// refreshTokens is the auth store's refresh-token side, hoisted for the
	// retention pass. Nil when auth is off.
	var refreshTokens refreshTokenPruner
	var tenantHandlers *auth.TenantHandlers
	var agentAuthBundle *agent.AuthenticatorBundle
	var copilotUsage copilot.SessionStore
	// copilotConversations persists per-user Kobi transcripts for history +
	// resume. Wired alongside copilotUsage inside the authCfg.Enabled block
	// (needs the open BoltDB). Interface type so it stays nil-safe.
	var copilotConversations copilot.ConversationStore
	// copilotFeedback keeps the 👍/👎 on Kobi's answers (doc #67, phase 1c),
	// next to the transcripts and pruned with them. Nil without persistence:
	// the feedback endpoints then answer 503.
	var copilotFeedback copilot.FeedbackStore
	// kobiPlans keeps Kobi Plans (kobiplan.Plan): each plan's current version
	// and every earlier one. Nil without persistence. plans-03 hands it to
	// create_plan; until then only the retention pass reads it.
	var kobiPlans copilot.PlanStore
	// userNotify keeps the personal notifications bell: one notice per
	// person, read by the six /notifications routes and pruned after 30 days.
	// Nil without persistence: the routes then answer 404 and the web shows
	// no bell. bellUsers is who the bell can reach (the auth store).
	var userNotify usernotify.Store
	var bellUsers userLookup
	// settingsRuntime backs UI-editable config (spec #09). Nil when auth
	// is disabled — same gate as the rest of the admin surface, since
	// persistence requires BoltDB to be open. Constructed inside the
	// authCfg.Enabled block where `store` and the JWT secret exist.
	var settingsRuntime *settings.Runtime
	// Hoisted out of the auth-enabled scope so the API router can see
	// it for the agent integration's "issue token + create Secret"
	// flow (router-level handler talks to the same store the agent
	// gRPC interceptor validates against).
	var tenantsStore auth.TenantStore
	// Ingest tokens live in their own store now (no longer inlined in the
	// tenant record) — the base for SaaS/EE per-token cluster scoping. Same
	// BoltDB-only gating as tenantsStore. Interface type so the nil check in
	// the factory / handlers is a true nil (not a typed-nil interface).
	var ingestTokenStore auth.IngestTokenStore
	// Persistent agent registry — only enabled when auth is on (the
	// BoltDB file only exists in that path). When nil, the in-memory
	// registry survives a backend restart by losing all state, same
	// as pre-Sprint-A.5 behavior.
	var agentStore channel.AgentStore
	// Persistent insights store (Sprint 0) — same BoltDB-only gating as
	// agentStore. nil → engines run in-memory-only (pre-Sprint-0 behavior).
	var insightStore insights.InsightStore
	var episodeReader insights.EpisodeReader
	var insightPolicySvc *api.InsightPolicyService
	// Security findings + runtime events (E2 SEC-C/E) — same BoltDB-only gating.
	var findingsStore findings.Store
	var eventStore findings.EventStore
	// Durable mutation-audit store (Sprint 1) — same BoltDB-only gating.
	// nil → mutations are slog-audited only (pre-Sprint-1 behavior).
	var actionAuditStore audit.Store

	// W1 metering seam. OSS is free + unmetered, so this is the no-op impl;
	// EE injects a Postgres-backed UsageStore here. Constructed unconditionally
	// (no DB needed) so the handlers always hold a non-nil store and call sites
	// record unconditionally. EE's wiring swaps this single assignment.
	// Metering seam: OSS no-op, EE Postgres when KUBEBOLT_DB_DSN is set.
	usageStore := newUsageStore()

	// Fleet-wide Prom remote_write limit defaults (Phase 3 Day 1-3).
	// Loaded once at startup from KUBEBOLT_PROM_WRITE_DEFAULT_* env
	// vars and shared between two consumers:
	//   - TenantHandlers (renders the "defaults" view of /admin/tenants/:id/limits)
	//   - PromRateLimiter (enforces these when a tenant has no override)
	// Loading outside the auth block means rate limiting works even
	// when auth is disabled — operators still want the bucket gate
	// against a misbehaving Prom in single-tenant deployments.
	promLimitsCfg := config.LoadPromWriteLimitsConfig()
	promLimitsEffective := auth.EffectiveLimits{
		WriteSamplesPerSec: promLimitsCfg.WriteSamplesPerSec,
		WriteBurstSamples:  promLimitsCfg.WriteBurstSamples,
		MaxActiveSeries:    promLimitsCfg.MaxActiveSeries,
		AllowCustomSeries:  promLimitsCfg.AllowCustomSeries,
	}

	// Notifications env baseline. Loaded here (before authCfg.Enabled
	// block) so both the settings runtime and the boot-time notifier
	// wiring below see the same config snapshot. Hot-reload via the
	// admin Settings PUT handler swaps the live manager state at runtime;
	// this remains the fallback layer for any field not overridden.
	envNotifCfg := config.LoadNotificationsConfig()

	// General settings env baseline (display name, default refresh
	// interval). Trivially hot-reloadable — no live subsystem caches
	// these values; the UI reads them per request.
	envGeneralCfg := config.LoadGeneralConfig()

	if authCfg.Enabled {
		slog.Info("authentication enabled")

		// EE seam: when KUBEBOLT_DB_DSN is set, openBoltStore returns (nil, nil)
		// — a fully Postgres-backed EE never opens (or locks) a kubebolt.db file.
		// OSS always opens BoltDB. Downstream boltHandle(store) goes through boltHandle,
		// which is nil-safe, and the factories ignore the nil handle under DSN.
		store, err := openBoltStore(authCfg.DataDir)
		if err != nil {
			fatal("failed to open auth store", slog.String("error", err.Error()))
		}
		if store != nil {
			defer store.Close()
		}

		// EE seam: user + refresh-token operations go through this AuthStore so
		// the Enterprise build can back them with Postgres (KUBEBOLT_DB_DSN). In
		// OSS it IS the bolt store. Settings/DB ops below stay on `store`.
		authStore := newAuthStore(store)
		refreshTokens = authStore // hoist for the retention pass's expired-session prune
		// EE seam: global install settings (jwt_secret + UI config) go through
		// this SettingStore so a multi-replica Cloud deployment shares one table.
		settingStore := newSettingStore(store)
		// EE seam: PER-ORG UI settings (Copilot today) go through this
		// OrgSettingStore — an RLS table in EE so a second org's config is
		// invisible at the engine level; the Bolt store (single default tenant)
		// in OSS.
		orgSettingStore := newOrgSettingStore(store)

		// Resolve JWT secret: env var > persisted in DB > generate and persist
		if !authCfg.JWTSecretFromEnv {
			if secret, err := settingStore.GetSetting("jwt_secret"); err == nil {
				authCfg.JWTSecret = secret
				slog.Info("JWT secret loaded from database")
			} else {
				secret := make([]byte, 32)
				if _, err := crypto_rand.Read(secret); err != nil {
					fatal("failed to generate JWT secret", slog.String("error", err.Error()))
				}
				if err := settingStore.SetSetting("jwt_secret", secret); err != nil {
					fatal("failed to persist JWT secret", slog.String("error", err.Error()))
				}
				authCfg.JWTSecret = secret
				slog.Info("JWT secret generated and persisted to database")
			}
		}

		// Tenants store FIRST — it auto-seeds the "default" tenant, which must
		// exist before SeedAdmin: in EE the user's org_id resolves to the
		// default tenant (the admin REST surface lets operators create more,
		// issue tokens, rotate / revoke). In OSS the order is immaterial.
		ts, err := newTenantStore(boltHandle(store))
		if err != nil {
			fatal("failed to open tenants store", slog.String("error", err.Error()))
		}
		tenantsStore = ts

		// With the per-request RLS model (no global org pin), boot-time writes to
		// RLS-protected tables (users, team_members) must explicitly carry the
		// default org so their inserts pass the org policy. OSS: WithTenantID is
		// a harmless context value the BoltDB store ignores.
		seedCtx := context.Background()
		if dt, err := tenantsStore.GetDefaultTenant(); err == nil && dt != nil {
			seedCtx = auth.WithTenantID(seedCtx, dt.ID)
		}

		seeded, err := auth.SeedAdmin(seedCtx, authStore, authCfg.InitialAdminPassword)
		if err != nil {
			fatal("failed to seed admin user", slog.String("error", err.Error()))
		}
		// Print the admin password banner ONLY when we actually created
		// the admin user AND it was a generated password (env-supplied
		// passwords are already known to the operator). On subsequent
		// restarts this branch is skipped — the password printed at first
		// boot is the only one that's valid.
		//
		// In-cluster (helm install) we ALSO persist the generated password
		// to a Secret in the backend's own namespace so operators can
		// recover it even after rotating logs. Only on first boot, only
		// when not env-supplied — env-supplied passwords are the operator's
		// responsibility to track.
		if seeded {
			slog.Info("default admin user created", slog.String("username", "admin"))
			if !authCfg.AdminPasswordFromEnv {
				config.PrintAdminPasswordBanner(authCfg.InitialAdminPassword)
				if err := persistAdminPasswordSecret(authCfg.InitialAdminPassword); err != nil {
					slog.Warn("could not persist admin password to a Secret (the printed banner is the only copy)",
						slog.String("error", err.Error()),
					)
				}
			}
		}

		// Settings runtime is built HERE — before the JWT service —
		// because the resolved Auth() config (env baseline + BoltDB
		// override) feeds the JWT service's TTLs. Without this order
		// the JWT service would always use env TTLs and ignore any
		// previously-saved UI override across restarts.
		// Spec #09 V2 — the IngestChannel domain centralizes the env
		// baseline for the agent ↔ backend communication plane (auth
		// mode, rate limits, auto-registration, remote_write receiver,
		// tunnel timeouts). Consumer subsystems read live values via
		// settingsRuntime.IngestChannel() instead of os.Getenv directly.
		envIngestChannelCfg := config.LoadIngestChannelConfig()

		if rt, err := settings.NewRuntime(settingStore, orgSettingStore, copilotCfg, envNotifCfg, authCfg, envGeneralCfg, envIngestChannelCfg, authCfg.JWTSecret); err != nil {
			slog.Warn("settings runtime disabled — admin /settings endpoints unavailable",
				slog.String("error", err.Error()))
		} else {
			settingsRuntime = rt
			// Apply persisted Auth overrides onto the live authCfg so the
			// JWT service + handlers below pick up the resolved TTLs.
			// JWTSecret stays from the env/DB path above; only the
			// UI-editable subset of AuthConfig gets merged.
			resolvedAuth := rt.Auth()
			authCfg.AccessTokenExpiry = resolvedAuth.AccessTokenExpiry
			authCfg.RefreshTokenExpiry = resolvedAuth.RefreshTokenExpiry
			slog.Info("settings runtime initialised — admin UI can override env config")
		}

		jwtSvc := auth.NewJWTService(authCfg)
		authHandlers = auth.NewHandlers(authStore, jwtSvc, authCfg)

		// Attach cluster storage (uses the same BoltDB for persistence of
		// user-uploaded kubeconfigs and display name overrides).
		configsBucket, displayBucket, uidBucket := auth.ClusterBuckets()
		clusterStorage, err := newClusterStore(boltHandle(store), configsBucket, displayBucket, uidBucket)
		if err != nil {
			fatal("failed to open cluster store", slog.String("error", err.Error()))
		}
		// The selected cluster survives a restart (RestoreSelection below).
		manager.SetSelectionStore(orgSettingStore)
		if err := manager.SetStorage(clusterStorage); err != nil {
			slog.Warn("failed to attach cluster storage, uploaded clusters won't persist",
				slog.String("error", err.Error()))
		}

		// Attach the copilot usage store so admin analytics survive restarts.
		// Shares the same BoltDB file; bucket created by auth.NewStore.
		copilotUsage = newSessionStore(boltHandle(store), auth.CopilotSessionsBucket())

		// Persistent Kobi conversation store — full transcripts per user so
		// the operator can refresh / re-login and resume. Same BoltDB file;
		// bucket created by auth.NewStore. Retention + per-user cap come from
		// the environment (KUBEBOLT_COPILOT_CONVERSATION_*), defaulting to
		// 90d / 200 per user.
		convRetention, convMaxPerUser := copilot.ConversationStoreConfigFromEnv()
		copilotConversations = newConversationStore(boltHandle(store), auth.CopilotConversationsBucket(), convRetention, convMaxPerUser)
		if fb, err := newFeedbackStore(boltHandle(store), auth.CopilotFeedbackBucket()); err != nil {
			fatal("failed to open copilot feedback store", slog.String("error", err.Error()))
		} else {
			copilotFeedback = fb
			api.SetCopilotFeedbackStore(fb)
		}
		if ps, err := newPlanStore(boltHandle(store), auth.KobiPlansBucket(), auth.KobiPlanVersionsBucket()); err != nil {
			fatal("failed to open kobi plans store", slog.String("error", err.Error()))
		} else {
			kobiPlans = ps
			api.SetKobiPlanStore(ps)
			api.ConfigureKobiPlans()
		}
		if ns, err := newUserNotifyStore(boltHandle(store)); err != nil {
			fatal("failed to open notifications store", slog.String("error", err.Error()))
		} else {
			userNotify = ns
			bellUsers = authStore
			api.SetUserNotifyStore(ns)
			// A deleted person's notices and preferences go with them.
			authHandlers.SetUserDeletedHook(func(ctx context.Context, orgID, userID string) {
				if err := ns.DeleteUser(ctx, orgID, userID); err != nil {
					slog.Warn("could not delete a deleted user's notifications",
						slog.String("user_id", userID), slog.String("error", err.Error()))
				}
			})
		}

		// W1 identity-model bootstrap invariant: every install has a default
		// org (the auto-seeded "default" tenant) AND a default team under it.
		// OSS stays single-org + single-team, so the cluster(s) are implicitly
		// owned by this team — owner_team_id is an EE-only column (see the
		// ClusterStore seam comment), not modeled here. EnsureDefaultTeam is
		// idempotent: it returns the existing team on every boot after the first.
		teamStore, err := newTeamStore(boltHandle(store))
		if err != nil {
			fatal("failed to open team store", slog.String("error", err.Error()))
		}
		if dt, err := tenantsStore.GetDefaultTenant(); err == nil && dt != nil {
			// Boot-time team + membership writes carry the default org explicitly
			// (no global pin under per-request RLS). OSS ignores the ctx value.
			octx := auth.WithTenantID(context.Background(), dt.ID)
			team, err := teamStore.EnsureDefaultTeam(octx, dt.ID)
			if err != nil {
				fatal("failed to ensure default team", slog.String("error", err.Error()))
			}
			// Backfill: materialize membership for every existing user so the
			// org → team → user hierarchy is real, not implicit. Idempotent
			// (AddMember upserts), so this is a safe every-boot reconcile that
			// also picks up the seeded admin and any users created while an
			// older binary (pre-membership) was running. team_role "" = inherit
			// the org role; OSS teams never elevate.
			enrolled := 0
			if users, err := authStore.ListUsers(octx); err == nil {
				for i := range users {
					if _, err := teamStore.AddMember(octx, team.ID, users[i].ID, ""); err != nil {
						slog.Warn("default-team backfill: could not enroll user",
							slog.String("user_id", users[i].ID),
							slog.String("error", err.Error()),
						)
						continue
					}
					enrolled++
				}
			}
			slog.Info("default team ready",
				slog.String("team_id", team.ID),
				slog.String("org_id", dt.ID),
				slog.Int("members", enrolled),
			)
			// Wire the org/team context into the auth handlers so CreateUser /
			// DeleteUser keep membership in sync, /auth/me surfaces org+team,
			// and the /teams endpoints resolve the default org/team.
			authHandlers.SetOrgTeamContext(teamStore, tenantsStore, dt.ID, team.ID)
		}

		// Ingest-token store (Sprint A → W1 refactor). Tokens used to live
		// inlined under Tenant.IngestTokens; they now have their own buckets.
		// The newIngestTokenStore seam returns the BoltDB store (running the
		// one-time, idempotent inlined-token cutover) in OSS, and a Postgres
		// store in EE when KUBEBOLT_DB_DSN is set.
		its, err := newIngestTokenStore(boltHandle(store))
		if err != nil {
			fatal("failed to open ingest token store", slog.String("error", err.Error()))
		}
		ingestTokenStore = its

		// REST API tokens — long-lived bearer tokens for non-interactive
		// callers (service tokens kbs_ for Autopilot / EE; customer keys
		// kbk_ later). The newAPITokenStore seam returns the BoltDB store in
		// OSS, a Postgres store in EE when KUBEBOLT_DB_DSN is set. Wiring it
		// makes RequireAuth accept these in addition to the user-session JWT.
		apiTokenStore, err := newAPITokenStore(boltHandle(store))
		if err != nil {
			fatal("failed to open api token store", slog.String("error", err.Error()))
		}
		authHandlers.SetAPITokenStore(apiTokenStore)

		// Persistent agent registry. Restart-survival for the
		// agent-proxy cluster list — operators expect their dashboard
		// to keep showing connected clusters across `helm upgrade` of
		// the backend, not to "blank" until each agent reconnects.
		// Bucket already created in auth.NewStore; we just wire the
		// store + registry binding here.
		agentStore = newAgentStore(boltHandle(store), auth.AgentsBucket())

		// Persistent insights store (Sprint 0). Insight identities survive
		// restarts, scoped by tenant + cluster, feeding history + restart-safe
		// notification dedup + Kobi/Autopilot provenance. Bucket created in
		// auth.NewStore. tenantID = the auto-seeded "default" tenant in OSS.
		insightStore = newInsightStore(boltHandle(store), auth.InsightsBucket())
		// Insight lifecycle (2.1.0): the episode sink + expired watchdog, installed
		// BEFORE the manager connects and the engines evaluate so the first events
		// of the boot are not lost (the sink is package-level, so it reaches every
		// engine wherever it is born), and the rule-policy source for the same
		// reason.
		episodeReader = startEpisodeLifecycle(context.Background(), boltHandle(store), insightStore)
		insightPolicySvc = newInsightPolicyService(boltHandle(store), nil)
		findingsStore = newFindingsStore(boltHandle(store), auth.FindingsBucket())
		eventStore = newEventStore(boltHandle(store), auth.RuntimeEventsBucket())
		insightTenantID := auth.DefaultTenantName
		if dt, err := tenantsStore.GetDefaultTenant(); err == nil && dt != nil {
			insightTenantID = dt.ID
		}
		manager.SetInsightStore(insightStore, insightTenantID)

		// Durable mutation-audit store (Sprint 1). Persists every cluster
		// mutation (UI + Kobi-proposed) to the kobi_actions bucket so the
		// admin action-history view survives restarts. The cluster-id
		// resolver stamps the cluster the REQUEST resolved onto each record,
		// not whichever cluster a background context resolves to.
		actionAuditStore = newAuditStore(boltHandle(store), auth.KobiActionsBucket())
		api.SetAuditStore(actionAuditStore, func(ctx context.Context) string {
			if c := manager.Connector(ctx); c != nil {
				return c.ClusterUID()
			}
			return ""
		})

		// Build the agent authenticator. TokenReview mode is best-effort:
		// if there is no in-cluster client (KubeBolt running outside K8s,
		// e.g. via `go run`) the bundle still includes BearerIngestAuth
		// for SaaS / cross-cluster ingest tokens.
		factoryOpts := agent.LoadAuthenticatorOptionsFromEnv()
		// Spec #09 V2 — BoltDB override wins over the env-derived value
		// the Load function picked up. Restart-required field, so
		// pendingRestart will surface in the UI if this diverges from
		// what's been captured in the boot snapshot.
		if settingsRuntime != nil {
			factoryOpts.TokenReviewAudience = settingsRuntime.IngestChannel().AgentTokenAudience
		}
		factoryOpts.TenantsStore = tenantsStore
		factoryOpts.IngestTokenStore = ingestTokenStore
		if c, err := agent.NewInClusterKubeClient(); err == nil {
			factoryOpts.KubeClient = c
		} else {
			slog.Info("agent auth: in-cluster client unavailable; TokenReview mode skipped",
				slog.String("error", err.Error()),
			)
		}
		bundle, err := agent.BuildAuthenticator(context.Background(), factoryOpts)
		if err != nil {
			fatal("agent auth bundle", slog.String("error", err.Error()))
		}
		agentAuthBundle = bundle
		tenantHandlers = auth.NewTenantHandlers(tenantsStore, ingestTokenStore, promLimitsEffective, bundle.AsCacheInvalidators()...)

		// Now that the JWT service + admin handlers are wired with the
		// resolved authCfg, snapshot what the running process was built
		// from. Subsequent PUTs to /admin/settings/auth compare against
		// this baseline to compute pendingRestart.
		if settingsRuntime != nil {
			settingsRuntime.CaptureAuthBootSnapshot()
		}
	} else {
		slog.Info("authentication disabled (KUBEBOLT_AUTH_ENABLED=false)")
		authHandlers = auth.NewNoOpHandlers()
	}

	// The personal bell's single entry point. One org and no cluster
	// ownership here, so a cluster's notices go to every person of the org.
	// nil without persistence.
	bellNotifier := newBellNotifier(userNotify, nil, bellUsers, nil)
	api.SetUserNotifier(bellNotifier)
	bellCriticals := newBellInsights(bellNotifier)

	// Wire up Slack/Discord/Email notifiers from the env baseline loaded
	// above. BuildNotifiers + ConfigFromNotifications are shared with the
	// admin Settings → Notifications PUT handler so boot-time and hot-
	// reload produce the same notifier composition.
	var notifManager *notifications.Manager
	{
		// Resolved config = env baseline + any persisted UI overrides.
		// At boot we read settingsRuntime so admins keep their saved
		// notifications config across process restarts. When auth is
		// disabled (no settingsRuntime), env is the only layer.
		bootNotifCfg := envNotifCfg
		if settingsRuntime != nil {
			bootNotifCfg = settingsRuntime.Notifications(context.Background())
		}
		notifiers := notifications.BuildNotifiers(bootNotifCfg)
		if bootNotifCfg.SlackWebhookURL != "" {
			slog.Info("slack notifications enabled")
		}
		if bootNotifCfg.DiscordWebhookURL != "" {
			slog.Info("discord notifications enabled")
		}
		if bootNotifCfg.Email.Enabled() {
			slog.Info("email notifications enabled",
				slog.String("mode", bootNotifCfg.Email.DigestMode),
				slog.Int("recipients", len(bootNotifCfg.Email.To)),
			)
		}
		notifManager = notifications.NewManager(notifiers, notifications.ConfigFromNotifications(bootNotifCfg))
		switch {
		case !notifManager.MasterEnabled():
			slog.Info("notifications master-disabled (KUBEBOLT_NOTIFICATIONS_ENABLED=false)")
		case notifManager.Enabled():
			slog.Info("notifications configured",
				slog.String("minSeverity", notifManager.MinSeverity()),
				slog.Duration("cooldown", notifManager.Cooldown()),
				slog.Bool("includeResolved", notifManager.IncludeResolved()),
			)
		default:
			slog.Info("notifications disabled (no channels configured)")
		}
		// The channels and the bell share the insight hooks. The bell takes
		// critical ones only and does not depend on any channel being set up.
		channels := notifManager.MasterEnabled() && notifManager.Enabled()
		if channels || bellCriticals != nil {
			manager.SetOnNewInsight(func(clusterContext string, insight models.Insight) {
				if channels {
					notifManager.Enqueue(clusterContext, insight)
				}
				bellCriticals.onNewInsight(manager.ClusterDisplayName(insight.TenantID, clusterContext), insight)
			})
		}
		if (channels && notifManager.IncludeResolved()) || bellCriticals != nil {
			manager.SetOnResolvedInsight(func(clusterContext string, insight models.Insight) {
				if channels && notifManager.IncludeResolved() {
					notifManager.EnqueueResolved(clusterContext, insight)
				}
				// A critical that resolved updates its notice, if it has one.
				bellCriticals.onResolvedInsight(manager.ClusterDisplayName(insight.TenantID, clusterContext), insight)
			})
		}
	}
	// Ensure the email digest flusher (if any) drains on shutdown
	defer notifManager.Stop()

	// Cluster cold-connects read the informer cache-sync deadline live, so an
	// admin can bump it for slow/large clusters (Settings → General) with no
	// restart. Falls back to the env baseline when settings are unavailable
	// (auth disabled). Read per-connect; repeat switches stay instant (pool).
	manager.SetCacheSyncTimeoutProvider(func() time.Duration {
		if settingsRuntime != nil {
			return time.Duration(settingsRuntime.General(context.Background()).CacheSyncTimeoutSeconds) * time.Second
		}
		return time.Duration(config.LoadGeneralConfig().CacheSyncTimeoutSeconds) * time.Second
	})

	// Integrations registry. Populated here so adding a new adapter
	// is one line — the handlers pick it up automatically.
	integrationRegistry := integrations.NewRegistry()

	// VM probe client + active-cluster-UID closure — shared by every
	// integration card that needs to verify "samples are reaching THIS
	// backend" rather than just "the resource exists in the cluster".
	// Lifted out of the per-integration blocks so the Agent card (which
	// is registered unconditionally, regardless of auth) can use the
	// same probe surface as the Prometheus / Prometheus-read cards.
	//
	// Note on UID source: `ActiveAgentProxyClusterID` alone is
	// insufficient — it returns "" for direct-kubeconfig clusters
	// (EKS, GKE, AKS reached via the operator's local kubeconfig,
	// never through the agent proxy). Those clusters DO have a UID
	// (kube-system namespace UUID) but only the active Connector
	// knows it. We prefer the agent-proxy value when set (it's
	// available at boot before the Connector finishes) and fall
	// back to the Connector's value otherwise. Same selection the
	// handlers' `activeClusterUID()` helper uses.
	metricsStoreURL, metricsStoreActive := resolveMetricsStore(context.Background())
	vmProbeClient := integrations.NewVMProbeClient(metricsStoreURL, opsmetrics.VMClient("integrations", 5*time.Second))
	activeClusterUID := func() string {
		if uid := manager.ActiveAgentProxyClusterID(); uid != "" {
			return uid
		}
		if conn := manager.Connector(context.Background()); conn != nil {
			return conn.ClusterUID()
		}
		return ""
	}

	// Agent integration — registered unconditionally. The samplesProbe
	// closes the cross-backend false-positive (Fix #12 session 11-A
	// v3): without it, an operator's local kubebolt that has another
	// cluster's kubeconfig context would falsely report "Agent
	// installed" because the DaemonSet IS visible via kubeconfig, but
	// the agent itself is configured to ship to a DIFFERENT
	// KUBEBOLT_BACKEND_URL. The probe asks VM whether kubebolt_agent_info
	// samples tagged with this cluster's UID are arriving here.
	integrationRegistry.Register(integrations.NewAgent(activeClusterUID, vmProbeClient.AgentSamplesForCluster))

	// OpenCost: detection card + the pricing oracle behind the Cost dashboard.
	// Detection is a VM probe for node_total_hourly_cost samples tagged with this
	// cluster's UID — an OpenCost that is installed but shipping elsewhere reads
	// as "no cost samples reaching KubeBolt yet".
	integrationRegistry.Register(integrations.NewOpenCost(activeClusterUID, vmProbeClient.OpenCostSamplesForCluster))

	// Trivy Operator: detection card (E2 SEC-B). Its VulnerabilityReports
	// become CVE findings via the ingest sweep (SEC-C wiring).
	integrationRegistry.Register(integrations.NewTrivy())

	// Kyverno: detection card (E2 SEC-D). Failed PolicyReport results
	// become policy_violation findings via the same sweep.
	integrationRegistry.Register(integrations.NewKyverno())

	// Falco: detection card (E2 SEC-E). Events arrive via the bearer
	// ingest endpoint (/ingest/falco), not the sweep.
	integrationRegistry.Register(integrations.NewFalco())

	// Prometheus integrations are gated on the TenantsStore: detection
	// reads ingest-token usage from there as the heartbeat signal.
	// When auth is disabled the store isn't wired and the receiver
	// stamps every sample as "anonymous", so a per-tenant integration
	// card has no signal to read — skip registration entirely.
	if tenantsStore != nil {
		// Sample-presence probe (Fix #8 session 11-A v3): probes for
		// `prometheus_build_info` (Prom self-metric that the
		// kubebolt-agent never emits, even with Mode C broad
		// matchers) rather than `up` (which Mode C does ship from
		// GMP/AMP/AMW and would collide with the discriminator).
		integrationRegistry.Register(integrations.NewPrometheus(
			tenantsStore,
			ingestTokenStore,
			activeClusterUID,
			vmProbeClient.PromSamplesForCluster,
		))
		// Prometheus (read) — Mode C. Same vmProbeClient + same active
		// cluster UID closure; the only difference is the underlying
		// query (`kubebolt_promread_leader == 1` vs Prom-only metric).
		// Inside the same `tenantsStore != nil` block as Prometheus
		// because both depend on cluster_id stamping at the receiver.
		integrationRegistry.Register(integrations.NewPrometheusRead(
			activeClusterUID,
			vmProbeClient.PromreadActiveForCluster,
		))
	}

	// Resolve the agent auth enforcement that the router will surface
	// to the UI for "refuse proxy + empty auth on enforced backend"
	// gating. This mirrors the logic applied to agentAuthCfg.Enforcement
	// further down: env says X, but if app auth is disabled (no
	// agentAuthBundle), the agent gRPC server forces "disabled" — the
	// UI must reflect the EFFECTIVE mode, not the requested one.
	//
	// Spec #09 V2 — read the resolved value (env + BoltDB override)
	// via the settings runtime so UI changes take effect on next boot.
	// Falls back to env-only when the runtime isn't available (auth
	// disabled at app level → no persistent store).
	resolvedEnforcement := string(agent.EnforcementDisabled)
	authModeSource := os.Getenv("KUBEBOLT_AGENT_AUTH_MODE")
	if settingsRuntime != nil {
		authModeSource = settingsRuntime.IngestChannel().AgentAuthMode
	}
	if authModeSource != "" {
		if parsed, ok := agent.ParseEnforcement(authModeSource); ok {
			resolvedEnforcement = string(parsed)
		}
	}
	if agentAuthBundle == nil && resolvedEnforcement != string(agent.EnforcementDisabled) {
		resolvedEnforcement = string(agent.EnforcementDisabled)
	}

	// Receiver auth mode (separate from gRPC channel — operators can run
	// the agent gRPC enforced while keeping remote_write disabled, or
	// vice-versa). Same three-tier semantics. Default mirrors the gRPC
	// channel: disabled for Sprint A migration.
	// Spec #09 V2 — read via the settings runtime so BoltDB override
	// wins over env baseline. Captured at boot for the router (the
	// h.promWriteAuthMode field). Note: this is currently a boot-time
	// capture; flipping the mode in the UI requires a restart for the
	// handler to pick up the change. A future iteration could move the
	// mode read into the handler per-request like the enabled flag —
	// for now V2 ships the simpler "set at boot" semantic, surfaced
	// via pendingRestart in the masked render.
	resolvedPromWriteEnforcement := string(agent.EnforcementDisabled)
	promWriteAuthModeSource := os.Getenv("KUBEBOLT_REMOTE_WRITE_AUTH_MODE")
	if settingsRuntime != nil {
		promWriteAuthModeSource = settingsRuntime.IngestChannel().RemoteWriteAuthMode
	}
	if promWriteAuthModeSource != "" {
		if parsed, ok := agent.ParseEnforcement(promWriteAuthModeSource); ok {
			resolvedPromWriteEnforcement = string(parsed)
		} else {
			slog.Warn("remote_write auth mode has unknown value, defaulting to disabled",
				slog.String("value", promWriteAuthModeSource))
		}
	}
	// Same defense-in-depth as the gRPC path: if there's no
	// TenantsStore, enforced is impossible — downgrade to disabled
	// (with a loud WARN). The router-side handler also defends, so a
	// future code path that sets enforced via a different config
	// surface still fails closed.
	if tenantsStore == nil && resolvedPromWriteEnforcement == string(agent.EnforcementEnforced) {
		slog.Warn("KUBEBOLT_REMOTE_WRITE_AUTH_MODE=enforced but TenantsStore not wired — falling back to disabled",
			slog.String("hint", "set KUBEBOLT_AUTH_ENABLED=true to enable token validation"))
		resolvedPromWriteEnforcement = string(agent.EnforcementDisabled)
	}

	// Per-tenant Prom remote_write rate limiter (Phase 3 Day 3).
	// Reuses the same promLimitsEffective the tenant admin API uses
	// for "defaults" rendering — single source of truth means an
	// operator changing the env var moves both the admin UI's
	// "Defaults" view AND the enforcement layer in lockstep.
	promRateLimiter := api.NewPromRateLimiter(promLimitsEffective)

	// Per-tenant observability metrics (Phase 3 Day 5). Exposed at
	// /metrics in the standard Prom text-exposition format. The
	// global prometheus.DefaultRegisterer is fine for production —
	// tests pass a fresh registry to isolate (see prom_write_metrics
	// _test.go).
	promWriteMetrics := api.NewPromWriteMetrics(prometheus.DefaultRegisterer)

	// Ingest-time core/custom name filter (Layer 2 of the cardinality
	// cost-control plan). On the core-only floor it drops non-KubeBolt
	// ("custom") series before forwarding to VM; the per-tenant
	// AllowCustomSeries limit opts a tenant into keeping custom telemetry.
	// NameFilterEnabled is the fleet-wide kill-switch. Self-hosted OSS
	// deployments that want to keep their own remote_write'd metrics set
	// KUBEBOLT_PROM_WRITE_ALLOW_CUSTOM_SERIES=true (they own their VM).
	promNameFilter := api.NewPromNameFilter(promLimitsCfg.NameFilterEnabled, promLimitsEffective, promWriteMetrics)
	// Spec #09 V2 Item 5b — gRPC ingest counters powering the
	// /admin/ingest-activity panel. Same registry as promWriteMetrics
	// so the `/metrics` endpoint surfaces both ingest paths uniformly
	// (the panel queries them via PromQL after they're scraped into VM).
	agentGrpcMetrics := agent.NewGRPCIngestMetrics(prometheus.DefaultRegisterer)

	// Always-on (W2 §10.3): expose the connector-pool size on /metrics so
	// operators can watch the resident-runtime cost as agents connect.
	api.NewPoolMetricsCollector(prometheus.DefaultRegisterer, manager)

	// AI observability series (doc #67, phase 1): Kobi's health per cluster,
	// and the detail (tools, latency, fallback, tokens, cost, ratings).
	api.SetKobiMetrics(api.NewKobiMetrics(prometheus.DefaultRegisterer))

	// One series per replica, labelled with version and edition: the replica
	// count, version skew during a rollout, and the absence that says a
	// replica stopped reporting.
	edition := buildEdition
	if auth.MultiTenantEnabled {
		edition = "saas"
	}
	api.RegisterBuildInfo(prometheus.DefaultRegisterer, version, edition)

	// Per-tenant cardinality tracker (Phase 3 Day 4). Background
	// goroutine polls VM every 30s for `count by (tenant_id)
	// ({tenant_id!=""})` and caches the result. Pre-forward gate
	// uses the cache + per-tenant MaxActiveSeries cap to reject 413
	// when exceeded. nil only when there is no metrics store
	// (resolveMetricsStore: nothing configured and nothing answering on
	// localhost:8428) — never with the Helm chart, which always wires one.
	var promCardinality *api.CardinalityTracker
	vmURL := ""
	if metricsStoreActive {
		vmURL = metricsStoreURL
	}
	if vmURL != "" {
		promCardinality = api.NewCardinalityTracker(vmURL, promLimitsEffective, nil, 30*time.Second)
		// Hook the metrics gauge to the cardinality tracker so each
		// successful refresh updates kubebolt_prom_write_active_series.
		// The tracker doesn't reference the metrics package directly;
		// this callback is the bridge.
		promCardinality.OnSnapshot = promWriteMetrics.SetActiveSeries
		// Start the background refresh goroutine. It's tied to the
		// process lifetime via context.Background — the process
		// shuts down via SIGTERM, dragging the goroutine with it.
		go promCardinality.RunRefreshLoop(context.Background())
	}

	// Create API Router (with optional embedded frontend)
	// AgentRegistry is hoisted ABOVE NewRouter (vs the original
	// position after VMWriter creation below) because spec #09 V2
	// Item 5b adds /admin/agents which needs the registry threaded
	// through the router. The registry has no init-order dependencies
	// — it's a plain in-memory directory — so creating it early is
	// safe. SetAgentRegistry + SetStore wiring still runs further
	// down where the manager + Bolt store are available.
	agentRegistry := channel.NewAgentRegistry()
	// System › Health: live agent channels per replica, and the cost of a
	// request through the tunnel.
	channel.RegisterTransportMetrics(prometheus.DefaultRegisterer, agentRegistry)

	// updateCheckSvc drives the "new KubeBolt version available" chip.
	// Cache TTL 6h keeps GitHub API traffic well under the unauth
	// rate limit (60/h per IP) even with multiple backends sharing
	// egress NAT. Dev builds short-circuit inside the service — no
	// GitHub call ever leaves the process.
	updateCheckSvc := updatecheck.New(version, updatecheck.DefaultRepo, updatecheck.DefaultCacheTTL)

	// Findings ingest sweep (E2 SEC-C): every live cluster runtime gets
	// its CRD providers listed + normalized into the findings store on a
	// fixed cadence. Skipped when persistence is off (no store).
	if findingsStore != nil {
		trivyCRD, _ := integrations.NewTrivy().(integrations.CRDSignalProvider)
		kyvernoCRD, _ := integrations.NewKyverno().(integrations.CRDSignalProvider)
		sweeper := findings.NewSweeper(findingsStore,
			[]integrations.CRDSignalProvider{trivyCRD, kyvernoCRD},
			func(fn func(tenant, cluster string, dyn dynamic.Interface, owner findings.OwnerResolver)) {
				manager.ForEachLiveConnector(func(tenant, ctxName string, conn *cluster.Connector) {
					// Stamp the kube-system UID, not the kubeconfig context name.
					// The UID is this cluster's canonical identity everywhere else:
					// it is what the agent puts on every sample's cluster_id label,
					// what ClusterInfo.clusterId carries to the UI, and what the
					// Falco ingest path already stamps from its token. Using the
					// context name here would fork identity — one selector value
					// would match findings but not runtime events (or the metrics
					// roll-up), and the panel would go silently empty.
					//
					// Fall back to the context name when the UID is unknown (RBAC
					// couldn't read kube-system, or the connector isn't warm): a
					// stable-but-local id beats an empty one.
					clusterID := conn.ClusterUID()
					if clusterID == "" {
						clusterID = ctxName
					}
					// The connector doubles as the OwnerResolver: it already runs a
					// ReplicaSet informer, so collapsing a Trivy finding to its owning
					// Deployment costs a cache read rather than an apiserver round-trip
					// — which on an agent-proxy cluster would be seconds, per sweep.
					fn(tenant, clusterID, conn.Dynamic(), conn)
				})
			}, 0)
		go sweeper.Run(context.Background())
	}

	// External MCP connectors: read-only doors into the org's own AWS,
	// Google Cloud and Azure accounts, for Kobi. nil when off — no admin
	// routes, no cloud tools. Closed after the HTTP server drains, below.
	mcpGateway := newMCPGateway(mcpCatalog, settingsRuntime)

	// /health/db's ping: the edition's database, for an external monitor.
	api.SetDatabaseCheck(databaseCheck())
	router := api.NewRouter(manager, wsHub, cfg.CORSOrigins, copilotCfg, copilotUsage, copilotConversations, authHandlers, tenantHandlers, notifManager, integrationRegistry, resolvedEnforcement, tenantsStore, ingestTokenStore, resolvedPromWriteEnforcement, promRateLimiter, promCardinality, promNameFilter, promWriteMetrics, usageStore, findingsStore, eventStore, settingsRuntime, bootEnv, agentRegistry, updateCheckSvc, insightPolicySvc, episodeReader, mcpGateway, mcpCatalog)

	// Spec #09 V2 Item 5b — push the backend's own Prometheus
	// counters into VM every 30s so the /admin/ingest-activity panel
	// can query them via PromQL like every other dashboard in the
	// app. API and VM are co-located in every production topology
	// (same Helm release / same private network), so the write is
	// local — sub-millisecond latency, no firewall punchholes.
	// Reuses the same vmURL the cardinality tracker reads above
	// (constant once main has resolved KUBEBOLT_METRICS_STORAGE_URL).
	// Goroutine tied to process-lifetime context.Background — exits
	// when the process exits.
	if vmURL != "" {
		go api.SelfWriteMetricsToVM(context.Background(), prometheus.DefaultGatherer, vmURL)
	}

	// The external watcher (doc #67, O4): a second copy of the API's health
	// series to an outside Prometheus (e.g. Grafana Cloud), so the API being
	// down — the one failure it cannot report about itself — is noticed from
	// outside. Independent of VictoriaMetrics on purpose. Off unless
	// KUBEBOLT_EXTERNAL_METRICS_URL is set.
	if ext := api.ExternalMetricsConfigFromEnv(); ext.URL != "" {
		go api.PushMetricsExternally(context.Background(), prometheus.DefaultGatherer, ext)
	}

	// Meter per-org active-series cardinality from VM on a ticker. No-op unless
	// the edition + config support it (see cardinality_*.go).
	startCardinalityCollector(context.Background(), usageStore, vmURL)

	// Mount embedded frontend if available
	if frontendFS != nil {
		api.MountFrontend(router, frontendFS)
	}

	// Start HTTP server
	addr := fmt.Sprintf("%s:%d", host, cfg.Port)
	server := &http.Server{
		Addr:    addr,
		Handler: router,
	}

	go func() {
		url := fmt.Sprintf("http://localhost:%d", cfg.Port)
		if frontendFS != nil {
			slog.Info("kubebolt ready", slog.String("url", url))
		} else {
			slog.Info("kubebolt API running", slog.String("url", url))
		}

		if openBrowser {
			openURL(url)
		}

		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			fatal("HTTP server error", slog.String("error", err.Error()))
		}
	}()

	// Start agent ingest gRPC server (Phase 2 walking skeleton).
	// Listens on port 9090 and forwards samples to VictoriaMetrics.
	agentCtx, agentCancel := context.WithCancel(context.Background())
	defer agentCancel()

	agentAddr := os.Getenv("KUBEBOLT_AGENT_GRPC_ADDR")
	if agentAddr == "" {
		agentAddr = fmt.Sprintf("%s:9090", host)
	}

	// The agent ingest writes to the store the readers use, even when it did
	// not answer at boot: a VictoriaMetrics started later starts receiving.
	// A batch it fails to write for a passing reason (a restart) is held and
	// written again once it answers (agent.SpoolingWriter).
	writer := agent.NewSpoolingWriter(agent.NewVMWriter(metricsStoreURL), agent.DefaultIngestSpoolBytes, prometheus.DefaultRegisterer)
	go writer.Run(agentCtx)
	// AgentRegistry was created above NewRouter; wire it into the
	// cluster.Manager here so AddAgentProxyCluster can resolve
	// reachability via the live registry. Same effect as the
	// previous "create + wire" pair, just split across two sites
	// to accommodate the /admin/agents endpoint added in V2 Item 5b.
	manager.SetAgentRegistry(agentRegistry)

	// Tunnel idle timeout — set the package-level default so every
	// AgentProxyTransport spawned later (per-cluster, on connect)
	// inherits the operator-chosen value. Default 5m; 0 disables the
	// watchdog.
	if v := os.Getenv("KUBEBOLT_AGENT_TUNNEL_IDLE_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d >= 0 {
			channel.DefaultTunnelIdleTimeout = d
			slog.Info("agent-proxy tunnel idle timeout configured",
				slog.Duration("timeout", d),
			)
		} else {
			slog.Warn("invalid KUBEBOLT_AGENT_TUNNEL_IDLE_TIMEOUT, using default",
				slog.String("requested", v),
				slog.Duration("default", channel.DefaultTunnelIdleTimeout),
			)
		}
	}
	// Agent-proxy resilience timeouts — install-global IngestChannel PLATFORM
	// settings, tunable LIVE via Settings → Agents & Ingest (no restart). The env
	// baselines (KUBEBOLT_AGENT_PROXY_{CONNECT,STUCK,REQUEST}_TIMEOUT) flow through
	// config.LoadIngestChannelConfig; the package vars below are the fallback used
	// when settings are unavailable (auth disabled) and by the live providers wired
	// just after. Operators WIDEN under heavy agent concurrency or TIGHTEN to fail
	// faster; stuck=0 disables the watchdog.
	// The connect deadline and the stuck watchdog are idle budgets: neither is
	// applied below the request timeout plus headroom
	// (config.EffectiveIdleBudgetSeconds), or one slow page ends a connect, or
	// a channel, that is still receiving.
	icBaseline := config.LoadIngestChannelConfig()
	effectiveConnect := config.EffectiveIdleBudgetSeconds(icBaseline.ConnectTimeoutSeconds, icBaseline.RequestTimeoutSeconds)
	effectiveStuck := config.EffectiveIdleBudgetSeconds(icBaseline.StuckTimeoutSeconds, icBaseline.RequestTimeoutSeconds)
	cluster.DefaultConnectTimeout = time.Duration(effectiveConnect) * time.Second
	channel.StuckTimeout = time.Duration(effectiveStuck) * time.Second
	channel.DefaultProxyTimeout = time.Duration(icBaseline.RequestTimeoutSeconds) * time.Second
	slog.Info("agent-proxy resilience timeouts",
		slog.Duration("connect", cluster.DefaultConnectTimeout),
		slog.Duration("stuck", channel.StuckTimeout),
		slog.Duration("request", channel.DefaultProxyTimeout),
	)
	warnRaisedIdleBudget("connect", icBaseline.ConnectTimeoutSeconds, effectiveConnect, icBaseline.RequestTimeoutSeconds)
	warnRaisedIdleBudget("stuck", icBaseline.StuckTimeoutSeconds, effectiveStuck, icBaseline.RequestTimeoutSeconds)
	// Live providers read the resolved IngestChannel setting on each use (connect
	// deadline per cold connect, request timeout per proxied call). Fall back to
	// the env baseline via config when settingsRuntime is unavailable. The
	// stuck-watchdog provider is a Server option (WithStuckTimeoutFunc), wired at
	// NewServer below since it belongs to the ingest server.
	agentProxyConfig := func() config.IngestChannelConfig {
		if settingsRuntime != nil {
			return settingsRuntime.IngestChannel()
		}
		return config.LoadIngestChannelConfig()
	}
	// On-change observability: each provider logs when the resolved value
	// changes, AT THE POINT OF USE (next connect / watchdog tick / proxied
	// request). So a Settings → Agents & Ingest edit shows up in the API log
	// as proof the runtime picked it up live — no restart. atomic.Swap dedups
	// the log across the concurrent watchdog/request goroutines. The first read
	// logs the boot value (prev=0), which also confirms the env baseline.
	// A connect deadline or watchdog raised to the request-timeout floor is
	// logged as such, with the value someone configured.
	var lastConnectSecs, lastStuckSecs, lastRequestSecs atomic.Int64
	logTimeoutChange := func(name string, last *atomic.Int64, secs, configured, request int) {
		if prev := last.Swap(int64(secs)); prev != int64(secs) {
			slog.Info("agent-proxy timeout in effect (live from Settings → Agents & Ingest)",
				slog.String("timeout", name),
				slog.Int("seconds", secs),
				slog.Int64("previous_seconds", prev))
			warnRaisedIdleBudget(name, configured, secs, request)
		}
	}
	// pick returns the configured value; idle budgets are raised to the
	// request-timeout floor before they are applied.
	agentProxyTimeout := func(name string, last *atomic.Int64, idleBudget bool, pick func(config.IngestChannelConfig) int) time.Duration {
		ic := agentProxyConfig()
		configured := pick(ic)
		secs := configured
		if idleBudget {
			secs = config.EffectiveIdleBudgetSeconds(configured, ic.RequestTimeoutSeconds)
		}
		logTimeoutChange(name, last, secs, configured, ic.RequestTimeoutSeconds)
		return time.Duration(secs) * time.Second
	}
	manager.SetConnectTimeoutProvider(func() time.Duration {
		return agentProxyTimeout("connect", &lastConnectSecs, true, func(ic config.IngestChannelConfig) int { return ic.ConnectTimeoutSeconds })
	})
	channel.RequestTimeoutProvider = func() time.Duration {
		return agentProxyTimeout("request", &lastRequestSecs, false, func(ic config.IngestChannelConfig) int { return ic.RequestTimeoutSeconds })
	}
	stuckTimeoutProvider := func() time.Duration {
		return agentProxyTimeout("stuck", &lastStuckSecs, true, func(ic config.IngestChannelConfig) int { return ic.StuckTimeoutSeconds })
	}
	// Spec #09 V2 — hot-reload the tunnel idle timeout from the
	// settings runtime. A 30s ticker re-reads the value and rewrites
	// the package-level default; subsequent tunnel constructions pick
	// up the new value, in-flight tunnels keep their captured value
	// (you can't retroactively shorten the watchdog of a running
	// session). Race-tolerant — concurrent reads of a Duration are
	// safe on the platforms KubeBolt supports (atomic word write),
	// and either old/new value is a valid config. Tied to agentCtx so
	// the ticker stops cleanly on shutdown alongside the gRPC server.
	if settingsRuntime != nil {
		go func() {
			ticker := time.NewTicker(30 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-agentCtx.Done():
					return
				case <-ticker.C:
					channel.DefaultTunnelIdleTimeout = settingsRuntime.IngestChannel().AgentTunnelIdleTimeout
				}
			}
		}()
	}

	// Discover the cluster_id the backend itself runs in (the
	// kube-system namespace UID), best-effort. Hoisted ABOVE the
	// boot-restore loop so the loop's self-skip guard (BUG-3
	// regression below) has the value. Out-of-cluster dev runs
	// leave selfClusterID empty — the self-skip gates off in both
	// the boot-restore path AND the live-connect path that uses
	// agent.WithSelfClusterID(...) further down.
	selfClusterID := ""
	if kc, err := agent.NewInClusterKubeClient(); err == nil {
		if id, err := agent.DiscoverClusterID(context.Background(), kc); err == nil {
			selfClusterID = id
			slog.Info("backend self cluster_id discovered",
				slog.String("cluster_id", selfClusterID),
			)
		} else {
			slog.Info("backend self cluster_id discovery failed; agent-proxy self-skip disabled",
				slog.String("error", err.Error()),
			)
		}
	}

	// Persistence wiring + boot-time restore. When auth is disabled
	// (agentStore == nil) all of this is skipped and the registry
	// stays in-memory — same as pre-Sprint-A.5 behavior.
	if agentStore != nil {
		agentRegistry.SetStore(agentStore)

		// Replay persisted records so cluster.Manager's
		// agentProxyContexts is populated BEFORE the agent gRPC
		// server accepts traffic. Result: the cluster selector keeps
		// showing every previously-connected agent-proxy cluster from
		// the moment the backend boots, instead of "no clusters" for
		// the ~30s window each agent takes to reconnect.
		//
		// We only restore clusters whose agents advertised the
		// `kube-proxy` capability — a metrics-only agent (rbac.mode=
		// metrics) doesn't need an agent-proxy entry in the selector,
		// since it doesn't surface inventory through the tunnel.
		//
		// The display name uses the most-recent record per cluster
		// (sort by LastSeen descending). Multi-agent DaemonSets
		// converge on the same cluster name from KUBEBOLT_AGENT_
		// CLUSTER_NAME, so this picks any of them.
		// A process that owns its store alone (BoltDB) knows no agent is
		// connected yet: records the previous process left "connected" get a
		// disconnect stamp, so the prune horizon applies to them (see
		// BoltAgentStore.MarkAllDisconnected). A shared store (EE Postgres) is
		// skipped — other replicas hold live agents.
		if bs, ok := agentStore.(*channel.BoltAgentStore); ok {
			if n, err := bs.MarkAllDisconnected(time.Now().UTC()); err != nil {
				slog.Warn("failed to stamp agent records left connected by the previous process", slog.String("error", err.Error()))
			} else if n > 0 {
				slog.Info("agent records left connected by the previous process marked disconnected", slog.Int("count", n))
			}
		}
		records, err := agentStore.List()
		if err != nil {
			slog.Warn("failed to list persisted agent records on boot", slog.String("error", err.Error()))
		} else {
			seen := make(map[string]string)        // cluster_id → display name
			namedAt := make(map[string]time.Time)  // LastSeen of the record the name came from
			kubeProxyKeys := make(map[string]bool) // cluster_ids whose agent advertised kube-proxy
			for i := range records {
				rec := &records[i]
				if rec.HasKubeProxy() {
					kubeProxyKeys[rec.ClusterID] = true
				}
				// The name of the most recently seen record: an agent
				// installed long ago under another name must not rename
				// the cluster until its live agents say hello.
				if rec.DisplayName != "" && (seen[rec.ClusterID] == "" || rec.LastSeen.After(namedAt[rec.ClusterID])) {
					seen[rec.ClusterID] = rec.DisplayName
					namedAt[rec.ClusterID] = rec.LastSeen
				} else if _, ok := seen[rec.ClusterID]; !ok {
					seen[rec.ClusterID] = ""
				}
			}
			restored := 0
			skipped := 0
			skippedUnknown := 0
			for clusterID, displayName := range seen {
				// A record of an agent that did not know its cluster
				// (agent.UnknownClusterID) names no cluster: restoring it
				// brought back, on every boot, the phantom cluster the live
				// path no longer registers. The record stays until the prune
				// horizon removes it.
				if agent.IsUnknownClusterID(clusterID) {
					skippedUnknown++
					continue
				}
				// BUG-3 regression guard: never restore an agent-proxy
				// row for the backend's own cluster — already exposed
				// via in-cluster context. The live-connect path uses
				// the same agent.IsSelfCluster helper inside
				// maybeAutoRegisterCluster; without this check the
				// boot-restore path silently re-creates the duplicate
				// row every restart (cluster-validation BUG-3).
				if agent.IsSelfCluster(clusterID, selfClusterID) {
					slog.Debug("boot restore skipped: agent record matches backend's own cluster_id (already in-cluster)",
						slog.String("cluster_id", clusterID),
					)
					skipped++
					continue
				}
				var err error
				if kubeProxyKeys[clusterID] {
					_, err = manager.AddAgentProxyCluster(clusterID, displayName)
				} else {
					// Metrics-only cluster (agent shipped metrics, never advertised
					// kube-proxy) — restore it as monitored-only so it stays in the
					// selector across restarts.
					_, err = manager.AddMetricsOnlyCluster(clusterID, displayName)
				}
				if err != nil {
					slog.Warn("failed to restore agent-proxy cluster",
						slog.String("cluster_id", clusterID),
						slog.String("display_name", displayName),
						slog.String("error", err.Error()),
					)
					continue
				}
				restored++
			}
			if restored > 0 || skipped > 0 || skippedUnknown > 0 {
				slog.Info("processed persisted agent-proxy records on boot",
					slog.Int("restored", restored),
					slog.Int("skipped_self_cluster", skipped),
					slog.Int("skipped_unknown_cluster", skippedUnknown),
				)
			}
		}

		// Prune disconnected records older than the horizon. A record
		// for an agent currently connected (DisconnectedAt zero) never
		// expires — except in a store several replicas share, where each
		// replica refreshes the records of the agents it holds and a
		// connected record nobody refreshed for the horizon is pruned
		// (channel.LivenessStore). The horizon is configurable so SaaS
		// operators can shorten it if they don't want stale orgs in their
		// data set.
		//
		// Spec #09 V2 — the horizon is hot-reloadable. The ticker
		// re-reads `settingsRuntime.IngestChannel().AgentRegistryPruneHorizon`
		// on every tick, so UI changes take effect on the next hourly
		// pass without a restart. Falls back to the env-only baseline
		// when the runtime isn't available (auth-disabled mode).
		pruneJob := opsmetrics.NewJob("agent_registry_prune", time.Hour)
		liveness, _ := agentStore.(channel.LivenessStore)
		if liveness != nil {
			go channel.RunLivenessHeartbeat(agentCtx, agentRegistry, liveness, channel.LivenessHeartbeat)
		}
		// The bell's cluster contact (lost / back), over the agent records.
		go newContactDetector(agentStore, userNotify, bellNotifier,
			func(org, clusterID string) string {
				ctxName := "agent:" + clusterID
				if n := manager.ClusterDisplayName(org, ctxName); n != ctxName {
					return n
				}
				return ""
			}, contactLeader(agentCtx)).run(agentCtx)
		go func() {
			ticker := time.NewTicker(1 * time.Hour)
			defer ticker.Stop()
			fallbackHorizon := config.DefaultAgentRegistryPruneHorizon
			if v := os.Getenv("KUBEBOLT_AGENT_REGISTRY_PRUNE_HORIZON"); v != "" {
				if d, err := time.ParseDuration(v); err == nil && d > 0 {
					fallbackHorizon = d
				}
			}
			for {
				select {
				case <-agentCtx.Done():
					return
				case <-ticker.C:
					horizon := fallbackHorizon
					if settingsRuntime != nil {
						horizon = settingsRuntime.IngestChannel().AgentRegistryPruneHorizon
					}
					run := pruneJob.Start()
					removed, err := agentStore.Prune(time.Now().UTC().Add(-horizon))
					if err != nil {
						run.End()
						slog.Warn("agent registry prune failed", slog.String("error", err.Error()))
						continue
					}
					unseen := 0
					if liveness != nil {
						unseenHorizon := channel.UnseenHorizon(horizon)
						unseen, err = liveness.PruneUnseen(time.Now().UTC().Add(-unseenHorizon))
						if err != nil {
							run.End()
							slog.Warn("agent registry prune of unseen records failed", slog.String("error", err.Error()))
							continue
						}
					}
					run.OK()
					run.End()
					if removed > 0 || unseen > 0 {
						slog.Info("agent registry pruned",
							slog.Int("removed", removed),
							slog.Int("unseen", unseen),
							slog.Duration("horizon", horizon),
						)
					}
				}
			}
		}()
	}

	// The cluster selected before the restart, now that every persisted cluster
	// is registered again. Without it a backend whose kubeconfig names no
	// current context starts with nothing selected, and every cluster view
	// answers 503 "no cluster selected" (the default pick then covers it once an
	// agent says hello).
	manager.RestoreSelection()

	// History retention: insights + audit trail + Kobi conversations (and the
	// security findings / runtime events once their stores exist), per org, one
	// hourly pass with a first run shortly after boot (see retention.go).
	//
	// This REPLACES the two per-store tickers that pruned insights (7d) and the
	// audit trail (90d) with a tenant-less delete each. The stores' delete verbs
	// are org-scoped now — the shape the EE build needs under row-level
	// security, where an unscoped DELETE matches nothing and reports success —
	// so the pass iterates the org list; in OSS that is the single tenant.
	// Episodes join the pass through a type assertion: the lifecycle wiring
	// returns the read interface, but the store also prunes.
	episodePruner, _ := episodeReader.(orgPruner)
	deps := retentionDeps{
		tenants:       tenantsStore,
		insights:      insightStore,
		findings:      findingsStore,
		events:        eventStore,
		audit:         actionAuditStore,
		conversations: copilotConversations,
		feedback:      copilotFeedback,
		plans:         kobiPlans,
		notifications: userNotify,
		episodes:      episodePruner,
		refreshTokens: refreshTokens,
	}
	// Orphan sweep wiring (in-vivo 2026-09-15): the KEEP set is the manager's
	// registered identifiers plus every cluster the durable agent registry
	// still names — the agent-record union covers the window before a fresh
	// cluster's UID row is persisted. Any listing error fails CLOSED (skip).
	if findingsStore != nil {
		deps.findingsClusters = findingsStore
		deps.eventClusters = eventStore
		deps.registered = func(orgID string) (map[string]struct{}, bool) {
			keep, ok := manager.RegisteredClusterIdentifiers(orgID)
			if !ok {
				return nil, false
			}
			if agentStore != nil {
				recs, err := agentStore.List()
				if err != nil {
					return nil, false
				}
				for i := range recs {
					keep[recs[i].ClusterID] = struct{}{}
					keep[cluster.AgentProxyContextName(recs[i].ClusterID)] = struct{}{}
				}
			}
			return keep, true
		}
	}
	startRetention(agentCtx, deps)
	// Kobi Plans (plans-07): verify the exported plans hourly, measure their
	// impact, expire drafts nobody exported. Idempotent per plan.
	go api.RunKobiPlanSweep(agentCtx)

	// Auto-register agent-proxy clusters: when an agent advertises the
	// kube-proxy capability AND this flag is on, its cluster shows up
	// in ListClusters automatically. Off by default — single-cluster
	// self-hosted setups don't need it, and surprise discovery would
	// be hard to undo. Multi-cluster SaaS / fleet operators flip it on.
	// Spec #09 V2 — wrapped in a closure so the agent server reads the
	// live value on every registration. UI flips the toggle without
	// needing a restart: the next agent that connects sees the new
	// posture (currently-connected agents stay registered until they
	// reconnect). Falls back to the env-only value when the settings
	// runtime isn't wired (auth-disabled boot path).
	envAutoRegister := parseAutoRegisterFlag(os.Getenv("KUBEBOLT_AGENT_AUTOREGISTER_CLUSTERS"))
	autoRegisterFn := func() bool {
		if settingsRuntime != nil {
			return settingsRuntime.IngestChannel().AgentAutoRegisterClusters
		}
		return envAutoRegister
	}
	// Capture once for any boot-time decisions that depend on the
	// resolved value at startup (e.g., the boot-restore log line below
	// that mentions "autoregister=true").
	autoRegisterClusters := autoRegisterFn()
	if autoRegisterClusters {
		slog.Info("agent-proxy cluster auto-register enabled")
	}

	// selfClusterID already discovered above (before the boot-restore
	// loop) so both the boot path (BUG-3 fix) and the live-connect
	// path (BUG-2 fix) share the same value.
	ingestSrv := agent.NewServer(writer,
		agent.WithRegistry(agentRegistry),
		agent.WithClusterRegistrar(manager),
		agent.WithAutoRegisterClustersFunc(autoRegisterFn),
		// Live stuck-watchdog window (Settings → Agents & Ingest, no restart; 0 disables).
		agent.WithStuckTimeoutFunc(stuckTimeoutProvider),
		agent.WithGRPCIngestMetrics(agentGrpcMetrics),
		agent.WithSelfClusterID(selfClusterID),
		// Meter agent-ingested samples per tenant through the same usage seam
		// the remote_write path uses. No-op store by default.
		agent.WithUsageStore(usageStore),
	)

	// Sprint A migration window: enforcement defaults to "disabled" so
	// existing fleets without auth credentials keep working. Operators
	// flip KUBEBOLT_AGENT_AUTH_MODE=enforced to require credentials.
	//
	// Spec #09 V2 — read the resolved auth mode (env + BoltDB) via the
	// settings runtime so UI overrides win. Restart-required: the
	// running interceptor is wired with whatever this resolves to at
	// boot; subsequent UI changes flip pendingRestart in the masked
	// render and apply on the next restart.
	agentAuthCfg := agent.AuthConfig{
		Enforcement: agent.EnforcementDisabled,
	}
	agentAuthModeRaw := os.Getenv("KUBEBOLT_AGENT_AUTH_MODE")
	if settingsRuntime != nil {
		agentAuthModeRaw = settingsRuntime.IngestChannel().AgentAuthMode
	}
	if agentAuthModeRaw != "" {
		if parsed, ok := agent.ParseEnforcement(agentAuthModeRaw); ok {
			agentAuthCfg.Enforcement = parsed
		} else {
			slog.Warn("agent auth mode has unknown value, defaulting to disabled",
				slog.String("requested", agentAuthModeRaw),
			)
		}
	}
	// Plug the composite authenticator into the interceptor. Available
	// only when auth is enabled at the application level — without it,
	// there is no tenants store, so enforced/permissive cannot validate
	// anything. In that combination main.go below logs a warning and
	// the agent channel keeps running disabled.
	if agentAuthBundle != nil {
		agentAuthCfg.Authenticator = agentAuthBundle.Composite
	} else if agentAuthCfg.Enforcement != agent.EnforcementDisabled {
		slog.Warn("agent auth enforcement requested but app auth is disabled — falling back to disabled mode",
			slog.String("requested", string(agentAuthCfg.Enforcement)),
		)
		agentAuthCfg.Enforcement = agent.EnforcementDisabled
	}

	// Resolve the install's default tenant once at startup so the gRPC
	// interceptor's disabled / permissive-fallback paths stamp it on
	// AgentIdentity instead of leaving TenantID empty (which makes the
	// rate limiter bypass on the empty-key branch). Same purpose as the
	// HTTP path's resolveDefaultIngestTenant — keep all unauthenticated
	// flows bucketed against the operator's custom overrides on the
	// default tenant.
	//
	// Empty string here is intentional when tenantsStore is nil (auth
	// disabled at the app layer) — preserves the legacy bypass.
	if tenantsStore != nil {
		if dt, err := tenantsStore.GetDefaultTenant(); err == nil && dt != nil {
			agentAuthCfg.DefaultTenantID = dt.ID
		} else if err != nil {
			slog.Warn("could not resolve default tenant at startup for agent auth fallback",
				slog.String("error", err.Error()))
		}
	}

	// TLS (and optional mTLS) for the agent gRPC channel. Half-set env
	// surfaces as an error here so misconfigurations fail loud at boot.
	//
	// Spec #09 V2 — cert / key / clientCA file paths stay in env
	// (Bucket A — filesystem paths read at boot, not safely editable
	// from UI). RequireMTLS is the one knob in this section that the
	// UI can flip; we override the env-derived value with whatever the
	// settings runtime resolves (BoltDB wins over env). The CA bundle
	// must still be present in the filesystem for mTLS to make sense;
	// if RequireMTLS=true and no clientCA is loaded, LoadServerTLSFromEnv
	// already fails loud earlier.
	agentTLS, err := agent.LoadServerTLSFromEnv()
	if err != nil {
		fatal("agent TLS configuration invalid", slog.String("error", err.Error()))
	}
	if settingsRuntime != nil && agentTLS != nil {
		agentTLS.RequireMTLS = settingsRuntime.IngestChannel().AgentRequireMTLS
	}
	if agentTLS != nil && agentTLS.RequireMTLS {
		// Mirror to the auth interceptor so identity.TLSVerified is
		// re-checked post-auth, even though tls.RequireAndVerifyClientCert
		// already gates the handshake.
		agentAuthCfg.RequireMTLS = true
	}

	// Per-tenant rate limiter (ENTERPRISE-CANDIDATE). Off by default;
	// operator opts in via KUBEBOLT_AGENT_RATE_LIMIT_ENABLED=true. With
	// the OSS edition every tenant gets the same global config; the
	// SaaS edition will swap in plan-aware lookups.
	rateLimitCfg := auth.LoadRateLimitConfigFromEnv()
	if rateLimitCfg.Enabled {
		agentAuthCfg.RateLimiter = auth.NewRateLimiter(rateLimitCfg)
		slog.Info("agent ingest rate limit enabled",
			slog.Float64("requests_per_sec", rateLimitCfg.RequestsPerSec),
			slog.Float64("burst", rateLimitCfg.Burst),
		)
	}

	// Spec #09 V2 — capture the IngestChannel boot snapshot now that the
	// gRPC interceptor + TLS are wired with their resolved values.
	// Subsequent PUTs to /admin/settings/ingest-channel compare against
	// this baseline to compute pendingRestart for the three
	// restart-required fields (AgentAuthMode, AgentTokenAudience,
	// AgentRequireMTLS).
	if settingsRuntime != nil {
		settingsRuntime.CaptureIngestChannelBootSnapshot()
	}

	go func() {
		if err := agent.Listen(agentCtx, agentAddr, ingestSrv, agent.ListenOptions{
			Auth: agentAuthCfg,
			TLS:  agentTLS,
		}); err != nil {
			slog.Error("agent gRPC server error", slog.String("error", err.Error()))
		}
	}()

	// Flow data (pod_flow_events_total, etc.) arrives from the agent as
	// regular samples via StreamMetrics — no backend-side collector
	// lives here anymore. The agent is a better bridge to cluster-
	// internal sources like Hubble Relay because it works unchanged in
	// SaaS deployments where the backend is outside the customer's
	// cluster. See packages/agent/internal/flows/.

	// Graceful shutdown
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit

	slog.Info("shutting down")

	// The order matters. HTTP drains first: in-flight requests may still need
	// an agent's channel to reach their cluster, and a Kobi turn records its
	// usage when it ends. Then the access sessions server.Shutdown does not
	// wait for get their close recorded, the agents go, and only then is the
	// usage store's last batch flushed, with everything the requests and the
	// ingest recorded in it. It used to close the usage store first, so what the
	// requests still in flight recorded was dropped.
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), shutdownTimeout())
	defer shutdownCancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		slog.Error("HTTP server shutdown error", slog.String("error", err.Error()))
	}
	if n := api.CloseOpenAccessSessions("server shutdown"); n > 0 {
		slog.Info("access sessions closed on shutdown", slog.Int("sessions", n))
	}

	agentCancel()

	// Final drain of any buffered metering (EE Postgres usage store). No-op for
	// the OSS no-op store, which isn't an io.Closer.
	if c, ok := usageStore.(io.Closer); ok {
		if err := c.Close(); err != nil {
			slog.Warn("usage store flush on shutdown failed", slog.String("error", err.Error()))
		}
	}
	// After the server has drained, so no in-flight turn loses its binding
	// mid-call: this closes the provider sessions the gateway holds and waits
	// for those closes (the session DELETEs). It gets a budget of its own
	// because server.Shutdown may have spent all of shutdownCtx's.
	if mcpGateway != nil {
		gwCtx, gwCancel := context.WithTimeout(context.Background(), 5*time.Second)
		mcpGateway.Shutdown(gwCtx)
		gwCancel()
	}
	slog.Info("kubebolt stopped")
}

// newMCPGateway builds the external MCP connector gateway, or returns nil when
// the feature is off: with no settings runtime (auth/persistence disabled)
// there is nowhere to keep an org's connector configuration, and
// KUBEBOLT_MCP_CONNECTORS=false turns it off explicitly.
//
// Ambient credentials — AWS's default chain, Google's ADC, the Azure sidecar's
// single identity — are the machine's own, so they are offered only where the
// machine's owner is the only org: single-tenant installs. The
// KUBEBOLT_MCP_ALLOW_AMBIENT=true override exists for developing a
// multi-tenant build locally; the gateway logs a WARN at construction when it
// is on there, because every org would then read clouds as KubeBolt.
//
// cat is the catalog mustMCPCatalog built; the gateway gets that one, never a
// catalog of its own, so the gateway and the admin view cannot disagree.
func newMCPGateway(cat *mcpcatalog.Catalog, st *settings.Runtime) *mcpgateway.Gateway {
	if st == nil {
		slog.Info("mcp connectors: off — no settings runtime to keep an org's connectors in")
		return nil
	}
	if !mcpConnectorsEnabled(os.Getenv("KUBEBOLT_MCP_CONNECTORS")) {
		slog.Info("mcp connectors: off (KUBEBOLT_MCP_CONNECTORS)")
		return nil
	}
	azmcpURL := strings.TrimSpace(os.Getenv("KUBEBOLT_MCP_AZMCP_URL"))
	if azmcpURL == "" {
		azmcpURL = mcpcatalog.DefaultAzmcpURL
	}
	gw := mcpgateway.New(cat, st, mcpgateway.Options{
		MultiTenant:     auth.MultiTenantEnabled,
		AmbientAllowed:  mcpAmbientAllowed(auth.MultiTenantEnabled, os.Getenv("KUBEBOLT_MCP_ALLOW_AMBIENT")),
		AzmcpURL:        azmcpURL,
		AWSPrincipalARN: strings.TrimSpace(os.Getenv("KUBEBOLT_MCP_AWS_PRINCIPAL_ARN")),
		Registerer:      prometheus.DefaultRegisterer,
		Logger:          slog.Default(),
	})
	slog.Info("mcp connectors: on", slog.Int("connectors", len(cat.List())), slog.Bool("multiTenant", auth.MultiTenantEnabled))
	return gw
}

// parseAutoRegisterFlag interprets KUBEBOLT_AGENT_AUTOREGISTER_CLUSTERS.
// Empty string defaults to false. Accepts the same ergonomic spellings
// the agent's bool env vars use (1/0, true/false, yes/no, on/off,
// case-insensitive).
func parseAutoRegisterFlag(s string) bool {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "1", "t", "true", "yes", "y", "on":
		return true
	}
	return false
}

// persistAdminPasswordSecret writes the auto-generated admin password to
// a Kubernetes Secret in the backend's own namespace, on first boot only.
// Only meaningful in-cluster — outside (desktop binary, docker-compose),
// rest.InClusterConfig() fails and we silently skip.
//
// The Secret name is hardcoded "kubebolt-admin-password". We never
// overwrite an existing one — if it's already there, the operator
// already managed the password explicitly via auth.existingSecret on
// the chart and we shouldn't fight that.
func persistAdminPasswordSecret(password string) error {
	cfg, err := rest.InClusterConfig()
	if err != nil {
		// Not in-cluster — nothing to persist to.
		return nil
	}
	nsBytes, _ := os.ReadFile("/var/run/secrets/kubernetes.io/serviceaccount/namespace")
	ns := strings.TrimSpace(string(nsBytes))
	if ns == "" {
		return fmt.Errorf("could not determine self namespace")
	}
	client, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return fmt.Errorf("kubernetes client: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	const secretName = "kubebolt-admin-password"
	_, err = client.CoreV1().Secrets(ns).Get(ctx, secretName, metav1.GetOptions{})
	if err == nil {
		// Already exists — operator manages it themselves, leave alone.
		slog.Info("admin password Secret already exists, leaving untouched",
			slog.String("secret", secretName),
			slog.String("namespace", ns),
		)
		return nil
	}
	if !apierrors.IsNotFound(err) {
		return fmt.Errorf("check existing Secret: %w", err)
	}

	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      secretName,
			Namespace: ns,
			Labels: map[string]string{
				"app.kubernetes.io/name":       "kubebolt",
				"app.kubernetes.io/component":  "auth",
				"app.kubernetes.io/managed-by": "kubebolt-api",
			},
			Annotations: map[string]string{
				"kubebolt.io/generated-at": time.Now().UTC().Format(time.RFC3339),
			},
		},
		Type: corev1.SecretTypeOpaque,
		StringData: map[string]string{
			"password": password,
			"username": "admin",
		},
	}
	if _, err := client.CoreV1().Secrets(ns).Create(ctx, secret, metav1.CreateOptions{FieldManager: fieldmanager.Name}); err != nil {
		return fmt.Errorf("create Secret %s/%s: %w", ns, secretName, err)
	}
	slog.Info("admin password persisted to Kubernetes Secret",
		slog.String("secret", secretName),
		slog.String("namespace", ns),
		slog.String("retrieve_with", fmt.Sprintf("kubectl -n %s get secret %s -o jsonpath='{.data.password}' | base64 -d", ns, secretName)),
	)
	return nil
}

// runResetAdminPassword opens the auth BoltDB at the configured
// DataDir, looks up the admin user, and replaces the password hash
// with bcrypt(newPassword). Exits non-zero on any failure (db locked
// by a running api, admin user missing, etc.). Server intentionally
// not started — this is a one-shot maintenance command meant to run
// via `kubectl exec` against a temporarily-stopped pod (or a Job).
func runResetAdminPassword(newPassword string) error {
	if len(newPassword) < 8 {
		return fmt.Errorf("password too short (min 8 chars)")
	}
	authCfg := config.LoadAuthConfig()
	if authCfg.DataDir == "" {
		authCfg.DataDir = "./data"
	}
	// Skips BoltDB entirely under KUBEBOLT_DB_DSN (EE on Postgres); newAuthStore
	// then resets against Postgres with a nil Bolt handle.
	store, err := openBoltStore(authCfg.DataDir)
	if err != nil {
		return fmt.Errorf("open auth store: %w (is another kubebolt-api process holding the DB? scale the deployment to 0 or run this from a Job)", err)
	}
	if store != nil {
		defer store.Close()
	}
	// EE seam: reset against Postgres when KUBEBOLT_DB_DSN is set, else Bolt.
	authStore := newAuthStore(store)
	user, err := authStore.GetUserByUsername(context.Background(), "admin")
	if err != nil {
		return fmt.Errorf("admin user not found: %w (was the database ever seeded?)", err)
	}
	if err := authStore.UpdatePassword(context.Background(), user.ID, newPassword); err != nil {
		return fmt.Errorf("update password: %w", err)
	}
	return nil
}

// openURL opens the given URL in the default browser.
func openURL(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "linux":
		cmd = exec.Command("xdg-open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		return
	}
	cmd.Start()
}
