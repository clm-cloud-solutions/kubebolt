import { useState, useRef, useEffect } from 'react'
import { NavLink, useNavigate, useLocation } from 'react-router-dom'
import { isDashboardPath } from '@/utils/routes'
import { useScope } from '@/utils/scope'
import { Search, Server, ChevronDown, Check, Sun, Moon, Cable, ExternalLink, X, LogOut, KeyRound, Settings, Plus, PanelLeftClose, PanelLeftOpen, Building2, Users, LayoutDashboard, Network, Boxes, Shield } from 'lucide-react'
import { SearchModal } from '@/components/shared/SearchModal'
import { NewResourceModal } from '@/components/resources/NewResourceModal'
import { UpdateAvailableChip } from '@/components/layout/UpdateAvailableChip'
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
import { api, API_ORIGIN } from '@/services/api'
import { useTheme } from '@/contexts/ThemeContext'
import { DensityControl } from '@/components/layout/DensityControl'
import { useAdminLanding } from '@/hooks/useAdminLanding'
import { useElementWidth } from '@/hooks/useElementWidth'
import { useAuth } from '@/contexts/AuthContext'
import { useCopilot } from '@/contexts/CopilotContext'
import { parseClusterDisplayName } from '@/utils/cluster'
import type { ClusterOverview, ClusterInfo } from '@/types/kubernetes'
import type { UserRole } from '@/types/auth'
import type { Freshness } from '@/utils/freshness'

interface TopbarProps {
  overview?: ClusterOverview
  // Whether the active cluster is answering (Layout reads its overview poll).
  connection?: Freshness
  // Sidebar collapse state, owned by Layout. The toggle button lives here
  // (top-left of the topbar) instead of inside the sidebar header so the
  // logo stays the only thing in the sidebar's top-left corner and the
  // button never has to compete with it for the 56px collapsed width.
  sidebarCollapsed: boolean
  onToggleSidebar: () => void
}

// Header widths (px) at which the bar can afford its labels — measured with
// every label shown and the cluster name at its full cap.
const TOPBAR_WIDE = 1400
const TOPBAR_ROOMY = 1040

export function Topbar({ overview, connection = 'live', sidebarCollapsed, onToggleSidebar }: TopbarProps) {
  // The bar decides what to label by ITS OWN width, not the window's. With
  // Kobi docked the window is still past `xl`, so the bar spelled out every
  // label in ~1000px: "Cluster Map" and "2 nodes" broke onto two lines and the
  // cluster name was cut to a few letters. Two tiers, read by the children
  // through the named group `tb`:
  //   wide  — room for every label (Dashboard, Cluster Map, nodes, Search, New)
  //   roomy — room for the Fleet label and the node chip
  // Unmeasured (0: before layout, or no ResizeObserver in tests) counts as
  // both, which is what the breakpoints used to give a wide window.
  const [headerRef, headerWidth] = useElementWidth<HTMLElement>()
  const wide = headerWidth === 0 || headerWidth >= TOPBAR_WIDE
  const roomy = headerWidth === 0 || headerWidth >= TOPBAR_ROOMY
  const [open, setOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [newResourceOpen, setNewResourceOpen] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const queryClient = useQueryClient()
  const { hasRole } = useAuth()
  const isAdmin = hasRole('admin')
  const location = useLocation()
  // The Dashboard pill represents the dashboard surface as a whole,
  // not the / route specifically — it should stay active across
  // every sub-tab (Overview / Capacity / Reliability) so the user
  // always knows which mode they're in.
  const dashboardActive = isDashboardPath(location.pathname)
  // Altitud de la pantalla. En global (Home / Fleet / Security / Admin) el
  // chrome que DESCRIBE el cluster activo no sólo sobra: miente. Un pill LIVE
  // verde y "2 nodes" junto a una portada que está resumiendo cuatro clusters
  // se lee como que esos números son de lo que estás mirando.
  const scope = useScope()
  const inCluster = scope === 'cluster'

  // Salir a global desmonta el modal de "New", pero su estado seguiría en true
  // y volvería a abrirse solo al entrar en el siguiente cluster — sobre un
  // cluster distinto del que lo abrió, que es la confusión que este gating
  // existe para evitar.
  useEffect(() => {
    if (!inCluster) setNewResourceOpen(false)
  }, [inCluster])

  // Cluster management (add / rename / delete) lives on /clusters —
  // the dropdown only routes there. Keeps the switcher focused on its
  // primary job (switching) and avoids duplicating the wizard wiring
  // in two places. Visible to admins regardless of deployment mode
  // since both kubeconfig and agent paths work in either.

  // Cmd+K / Ctrl+K global shortcut
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        setSearchOpen(true)
      }
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [])
  const navigate = useNavigate()
  const { theme, toggleTheme } = useTheme()
  const { clearHistory: clearCopilotHistory } = useCopilot()

  const { data: clusters } = useQuery({
    queryKey: ['clusters'],
    queryFn: api.listClusters,
    refetchInterval: 60_000,
  })

  const activeCluster = clusters?.find(c => c.active)
  // Metrics-only active cluster has no connector → the Cluster Map (live resource
  // graph) can't render, so hide its toggle.
  const isMetricsOnly = activeCluster?.mode === 'metrics-only'
  // /clusters returns `null` (not `[]`) when there are zero contexts —
  // Go's nil-slice JSON shape. Treat null and [] identically.
  const noClusters = clusters !== undefined && (clusters === null || clusters.length === 0)
  // 3-way state: known-empty, known-active, still-loading. Conflating
  // empty with "loading..." (the prior bug) misled users into thinking
  // the API was hung when in fact there was simply nothing to load.
  const clusterName = activeCluster
    ? parseClusterDisplayName(activeCluster)
    : noClusters
      ? 'No clusters'
      : (overview?.clusterName || 'loading...')
  const nodeCount = overview?.nodes?.total ?? '-'
  const healthStatus = overview?.health?.status || 'unknown'
  const dotColor = noClusters
    ? 'bg-kb-text-tertiary'
    : healthStatus === 'healthy' ? 'bg-status-ok' : healthStatus === 'warning' ? 'bg-status-warn' : 'bg-status-error'

  const switchMutation = useMutation({
    mutationKey: ['switch-cluster'],
    // Stay pending until the NEW cluster's overview is loaded, so the single
    // centered "Connecting" overlay covers the whole switch — no overlay-then-
    // page-spinner double, and the previous cluster's name never flashes
    // under the header. Pooled switches resolve near-instantly; a first-time
    // connect keeps the overlay up for its ~20s sync.
    mutationFn: async (context: string) => {
      let switchErr: unknown = null
      try {
        await api.switchCluster(context)
      } catch (e) {
        switchErr = e
      }
      // The overview query is a single shared key. Cancel whatever is in flight
      // BEFORE refetching: /cluster/overview can take seconds over an agent-
      // proxy channel, so a request fired for the PREVIOUS cluster may still be
      // pending — React Query would otherwise dedupe our refetch onto it and we
      // (and the cache) would get the old cluster's data. Cancelling discards
      // that stale in-flight response; the refetch then starts a fresh fetch,
      // now that the backend is on the new cluster. Awaiting it to a TERMINAL
      // state (fresh data, or 503 on a failed connect) before the mutation
      // resolves keeps the single centered overlay up until Layout can show the
      // right thing — never the previous cluster's snapshot.
      await queryClient.cancelQueries({ queryKey: ['cluster-overview'] })
      await queryClient.refetchQueries({ queryKey: ['cluster-overview'] })
      if (switchErr) throw switchErr
    },
    onMutate: (context: string) => {
      // Immediately mark the selected cluster as active — don't wait for the server round-trip
      queryClient.setQueryData(['clusters'], (old: ClusterInfo[] | undefined) =>
        old?.map(c => ({ ...c, active: c.context === context }))
      )
      setOpen(false)
    },
    onSuccess: () => {
      // Wipe the Copilot transcript — prior conversation referenced the
      // previous cluster's resources and would mislead the LLM on the new
      // one. The user re-engages with a fresh session on the new cluster.
      clearCopilotHistory()
      queryClient.invalidateQueries()
      navigate('/')
    },
    onError: () => {
      queryClient.invalidateQueries()
    },
  })

  // Close dropdown on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    if (open) document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [open])

  // The dropdown is interactive when there's more than one cluster to
  // pick from OR when the admin has access to the manage link.
  //
  // Y siempre en ámbito global, donde el desplegable ya no es sólo un selector:
  // es la puerta de ENTRADA al cluster. Sin esto, un usuario no-admin con un
  // solo cluster —nada que elegir, ningún enlace de gestión— se quedaba en
  // Home sin ninguna forma de volver a entrar desde la barra superior.
  const hasMultipleClusters = clusters && clusters.length > 1
  const dropdownInteractive = hasMultipleClusters || isAdmin || !inCluster

  return (
    <header
      ref={headerRef}
      data-wide={wide}
      data-roomy={roomy}
      className="group/tb h-[52px] bg-kb-surface/80 backdrop-blur-md border-b border-kb-border flex items-center justify-between px-4 shrink-0 relative z-[400]"
    >
      {/* Left side */}
      <div className="flex items-center gap-3 group-data-[wide=true]/tb:gap-4 min-w-0">
        {/* Sidebar toggle — anchors visually to the sidebar's right edge
            since it sits at the topbar's leftmost position. */}
        <button
          type="button"
          onClick={onToggleSidebar}
          title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          className="p-1 rounded-md text-kb-text-secondary hover:text-kb-text-primary hover:bg-kb-card transition-colors"
        >
          {sidebarCollapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
        </button>
        {/* Divider — separates the layout-control (toggle) from the
            cluster/dashboard controls that follow. Negative margins
            override the parent flex gap-4 to pull both sides tighter
            (8px each side instead of 16px) without changing spacing
            between the other top-level items. */}
        <div className="w-px h-5 bg-kb-border -mx-2" aria-hidden />

        {/* Miga de vuelta — la salida.
            Al subir Home, Fleet y Security al menú global, entrar en un cluster
            dejaba al usuario sin ninguna forma visible de volver: había que
            adivinar que "Manage clusters", dentro del desplegable del selector,
            era la puerta. Esto la pone donde se busca, a la izquierda del
            nombre del cluster y leyéndose como lo que es: estás DENTRO de algo.

            Navegar a Fleet NO cambia el cluster activo. El ámbito es función de
            la ruta y el cluster es estado del cliente, así que volver a entrar
            te devuelve donde estabas — que es justo lo que permite que la
            salida sea barata. */}
        {inCluster && (
          <>
            <NavLink
              to="/fleet"
              title="Back to fleet"
              className="flex items-center gap-1.5 text-xs font-mono text-kb-text-tertiary hover:text-kb-text-primary transition-colors shrink-0"
            >
              <Boxes className="w-3.5 h-3.5" />
              <span className="hidden group-data-[roomy=true]/tb:inline">Fleet</span>
            </NavLink>
            <span className="text-kb-text-tertiary text-xs shrink-0" aria-hidden>/</span>
          </>
        )}

        {/* Cluster selector */}
        <div className="relative" ref={dropdownRef}>
          <button
            onClick={() => dropdownInteractive && setOpen(!open)}
            title={
              inCluster
                ? (activeCluster?.context || clusterName)
                : `Enter ${clusterName}${activeCluster?.context ? ` — ${activeCluster.context}` : ''}`
            }
            className={`flex items-center gap-2 px-2.5 py-1 rounded-md bg-kb-card border border-kb-border transition-colors ${
              dropdownInteractive ? 'cursor-pointer hover:border-kb-border-active' : 'cursor-default'
            }`}
          >
            <span className={`w-2 h-2 rounded-full ${dotColor} ${noClusters ? '' : 'animate-pulse-live'}`} />
            <span className="text-xs font-mono text-kb-text-primary truncate max-w-[110px] group-data-[wide=true]/tb:max-w-[200px]">{clusterName}</span>
            {dropdownInteractive && (
              <ChevronDown className={`w-3 h-3 text-kb-text-tertiary transition-transform ${open ? 'rotate-180' : ''}`} />
            )}
          </button>

          {/* Dropdown — also renders when the cluster list is empty so
              admins still reach the "Manage clusters" entry; the prior
              `&& clusters` guard treated null/[] as "don't render" and
              left the chevron flipping with no popup behind it. */}
          {open && (
            <div className="absolute top-full left-0 mt-1 w-72 bg-kb-card border border-kb-border rounded-lg shadow-xl z-50 py-1 overflow-hidden">
              {clusters && clusters.length > 0 ? (
                <>
                  <div className="px-3 py-1.5 text-[9px] font-mono uppercase tracking-[0.1em] text-kb-text-tertiary">
                    Clusters ({clusters.length})
                  </div>
                  {clusters.map((cl) => (
                    <button
                      key={cl.context}
                      // CAMBIAR y ENTRAR no son lo mismo, y el selector sólo
                      // sabía cambiar. Estando en global con cluster1 ya
                      // seleccionado, pulsarlo no hacía nada —no hay nada que
                      // cambiar— así que para volver a su detalle había que
                      // irse a otro cluster y regresar, o entrar por Fleet.
                      //
                      // El cluster activo se PRESERVA al salir a global (es lo
                      // que hace barata la salida), de modo que en global casi
                      // siempre pulsas el que ya está activo. Ahí ese clic
                      // tiene que ser la puerta de entrada.
                      //
                      // Dentro de un cluster se queda como estaba: pulsar el
                      // activo no hace nada porque ya estás dentro.
                      onClick={() => {
                        if (!cl.active) {
                          // El switch ya navega a la portada del cluster en su
                          // onSuccess, así que cambiar desde global también entra.
                          switchMutation.mutate(cl.context)
                          return
                        }
                        setOpen(false)
                        if (!inCluster) navigate('/')
                      }}
                      disabled={switchMutation.isPending}
                      title={cl.context}
                      className={`w-full text-left px-3 py-2 flex items-center gap-2 transition-colors ${
                        cl.active
                          ? 'bg-status-info-dim'
                          : 'hover:bg-kb-card-hover'
                      } ${switchMutation.isPending ? 'opacity-50' : ''}`}
                    >
                      <span className={`w-2 h-2 rounded-full shrink-0 ${cl.active ? 'bg-status-ok' : 'bg-kb-text-tertiary'}`} />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs text-kb-text-primary truncate">{parseClusterDisplayName(cl)}</span>
                          {cl.mode === 'metrics-only' && (
                            <span className="shrink-0 px-1.5 py-0.5 rounded-full text-[8px] font-mono uppercase tracking-wider bg-status-info-dim text-status-info">
                              Monitored-only
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] font-mono text-kb-text-tertiary truncate">{cl.server}</div>
                      </div>
                      {/* El check dice "seleccionado", que en global se lee como
                          "no hay nada que hacer aquí" — justo lo contrario de
                          la verdad. Ahí la fila activa anuncia que es una
                          puerta; dentro del cluster, donde sí es sólo un
                          estado, sigue siendo un check. */}
                      {cl.active && (inCluster ? (
                        <Check className="w-3.5 h-3.5 text-status-ok shrink-0" />
                      ) : (
                        <span className="shrink-0 text-[10px] font-mono text-kb-accent">Open →</span>
                      ))}
                    </button>
                  ))}
                </>
              ) : (
                <div className="px-3 py-2 text-[10px] font-mono uppercase tracking-[0.1em] text-kb-text-tertiary">
                  No clusters configured
                </div>
              )}

              {isAdmin && (
                <>
                  <div className="border-t border-kb-border my-1" />
                  <button
                    type="button"
                    onClick={() => { setOpen(false); navigate('/clusters') }}
                    className="w-full text-left px-3 py-2 flex items-center gap-2 text-kb-text-secondary hover:bg-kb-card-hover hover:text-kb-text-primary transition-colors"
                  >
                    <Settings className="w-3.5 h-3.5 shrink-0" />
                    <span className="text-xs">Manage clusters</span>
                    <span className="ml-auto text-[10px] text-kb-text-tertiary">add / rename / delete</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* View toggle. Dashboard + Cluster Map are the operator's two
            primary lenses on the cluster — they deserve sans-serif at the
            same scale as other primary nav, not a small uppercase-mono
            chip that reads as metadata.

            Sólo en ámbito de cluster: las dos llevan a pantallas del cluster
            activo, así que desde Home eran un salto de altitud disfrazado de
            cambio de vista. */}
        {inCluster && (
        <div className="flex rounded-md border border-kb-border overflow-hidden">
          <NavLink
            to="/"
            title="Dashboard"
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors ${
              dashboardActive
                ? 'bg-kb-elevated text-kb-text-primary'
                : 'bg-kb-card text-kb-text-secondary hover:text-kb-text-primary'
            }`}
          >
            <LayoutDashboard className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden group-data-[wide=true]/tb:inline">Dashboard</span>
          </NavLink>
          {!isMetricsOnly && (
            <NavLink
              to="/map"
              title="Cluster Map"
              className={({ isActive }) =>
                `flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors border-l border-kb-border ${
                  isActive ? 'bg-kb-elevated text-kb-text-primary' : 'bg-kb-card text-kb-text-secondary hover:text-kb-text-primary'
                }`
              }
            >
              <Network className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden group-data-[wide=true]/tb:inline">Cluster Map</span>
            </NavLink>
          )}
        </div>
        )}
      </div>

      {/* Right side — three grouped zones separated by vertical dividers:
            (1) cluster state pills — LIVE / port-forwards / node count.
                All three share the same chip shell so they read as one
                row of state indicators rather than mixed standalone bits.
            (2) tools — search / new resource / theme toggle.
            (3) user — profile menu (own zone since it's identity, not
                action or state).
          The 1px dividers match the sidebar-toggle separator pattern. */}
      <div className="flex items-center gap-3">
        {/* — Cluster state group —
            Los tres primeros describen el CLUSTER ACTIVO, así que sólo salen en
            su ámbito. El chip de actualización no: habla de la versión de
            KubeBolt, que es de la instalación entera, y esconderlo en Home
            —donde más gente aterriza— sería esconder el aviso justo en la
            pantalla con más ojos. */}
        <div className="flex items-center gap-2">
          {inCluster && (
            <>
              {/* Connection state — whether the cluster is answering, not
                  whether it is healthy (that is the Overview's job). It used to
                  be a fixed "Live", which kept saying so over a dead cluster. */}
              <ConnectionPill state={connection} />

              {/* Active port-forwards (renders nothing when 0 active) */}
              <PortForwardIndicator />
            </>
          )}

          {/* Update-available chip (renders nothing until backend
              confirms a newer stable release on GitHub) */}
          <UpdateAvailableChip />

          {/* Node count — matched to the LIVE / FWD chip shell so the
              three read as one row instead of "two pills + raw text". */}
          {inCluster && (
            <div className="hidden group-data-[roomy=true]/tb:flex items-center gap-1.5 px-2 py-1 rounded-md whitespace-nowrap bg-kb-card border border-kb-border text-kb-text-secondary">
              <Server className="w-3.5 h-3.5" />
              <span className="text-[10px] font-mono font-medium uppercase tracking-[0.08em]">{nodeCount}<span className="hidden group-data-[wide=true]/tb:inline"> nodes</span></span>
            </div>
          )}
        </div>

        <div className="w-px h-5 bg-kb-border" aria-hidden />

        {/* — Tools group — */}
        <div className="flex items-center gap-2">
          {/* Search trigger */}
          <button
            onClick={() => setSearchOpen(true)}
            title="Search (⌘K)"
            className="flex items-center justify-center group-data-[wide=true]/tb:justify-start gap-2 px-2.5 group-data-[wide=true]/tb:w-52 group-data-[wide=true]/tb:pl-3 group-data-[wide=true]/tb:pr-2 py-1.5 bg-kb-card border border-kb-border rounded-md text-xs text-kb-text-tertiary hover:border-kb-border-active transition-colors"
          >
            <Search className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden group-data-[wide=true]/tb:block flex-1 text-left">Search...</span>
            <kbd className="hidden group-data-[wide=true]/tb:inline-block px-1.5 py-0.5 rounded text-[9px] font-mono bg-kb-bg border border-kb-border">⌘K</kbd>
          </button>
          {/* On /fleet the palette opens already fanned out across the org —
              the page's whole premise is cross-cluster, so defaulting to the
              active cluster there would contradict it. Everywhere else the
              active cluster is the right default. This is the ONLY search
              affordance: Fleet deliberately has no in-page duplicate. */}
          {searchOpen && (
            <SearchModal
              // El mismo criterio que el botón de arriba, aplicado a la
              // búsqueda: en global no hay "este cluster" que valga, así que
              // ⌘K abre en flota. Sustituye a `pathname === '/fleet'`, la
              // segunda inferencia por string que la tabla de ámbitos vino a
              // eliminar — y que dejaba a ⌘K en Home buscando dentro de un
              // cluster que la página no está mostrando.
              initialScope={inCluster ? 'cluster' : 'fleet'}
              onClose={() => setSearchOpen(false)}
            />
          )}

          {/* New resource — crea desde manifiesto EN EL CLUSTER ACTIVO, así que
              sólo existe en su ámbito.
              Se quedó cuando S5 escondió el resto del cromo de cluster (LIVE,
              nodos, port-forwards, el toggle Dashboard/Map), y es el que peor
              aguantaba el descuido: los demás sólo describen mal: éste ESCRIBE.
              `createResource` viaja con la cabecera X-KubeBolt-Cluster del
              seleccionado, de modo que en global aplicaba un manifiesto contra
              el último cluster activo — invisible, porque en global ya no
              enseñamos cuál es. Un dato que engaña se corrige mirando otra vez;
              un Deployment creado en el cluster equivocado, no.
              Etiquetar el botón con el cluster de destino era la alternativa,
              pero pone la carga en que el usuario lea una etiqueta antes de
              cada clic, y Home no es sitio para escribir manifiestos: la ruta
              honesta es entrar al cluster —un clic, y el menú entero lo
              confirma— y crear ahí. */}
          {inCluster && (
            <>
              <button
                onClick={() => setNewResourceOpen(true)}
                title="Create a new resource from a manifest"
                className="flex items-center gap-1.5 px-2.5 py-1.5 bg-kb-card border border-kb-border rounded-md text-xs text-kb-text-secondary hover:border-kb-border-active hover:text-kb-text-primary transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                <span className="hidden group-data-[wide=true]/tb:inline">New</span>
              </button>
              {newResourceOpen && <NewResourceModal onClose={() => setNewResourceOpen(false)} />}
            </>
          )}

          {/* Density, then the theme: how the app looks (DensityControl) */}
          <DensityControl />

          {/* Theme toggle */}
          <button
            type="button"
            onClick={toggleTheme}
            className="p-1.5 rounded-md text-kb-text-tertiary hover:text-kb-text-primary hover:bg-kb-card border border-kb-border transition-colors"
            title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
          >
            {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>
        </div>

        <div className="w-px h-5 bg-kb-border" aria-hidden />

        {/* — User group — */}
        <UserMenu />
      </div>
    </header>
  )
}

function PortForwardIndicator() {
  const [open, setOpen] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null)

  const { data: forwards } = useQuery({
    queryKey: ['port-forwards'],
    queryFn: api.listPortForwards,
    refetchInterval: 5_000,
  })

  const active = forwards?.filter(f => f.status === 'active') ?? []

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    if (open) document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [open])

  async function stopForward(id: string) {
    try {
      await api.deletePortForward(id)
    } catch {}
  }

  if (active.length === 0) return null

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 px-2 py-1 rounded-md bg-status-info-dim text-status-info hover:bg-status-info/20 transition-colors"
      >
        <Cable className="w-3.5 h-3.5" />
        <span className="text-[10px] font-mono font-medium uppercase tracking-[0.08em]">
          {active.length} fwd{active.length !== 1 ? 's' : ''}
        </span>
      </button>

      {open && (
        <div className="absolute top-full right-0 mt-1 w-80 bg-kb-card border border-kb-border rounded-lg shadow-xl z-50 py-1 overflow-hidden">
          <div className="px-3 py-1.5 text-[9px] font-mono uppercase tracking-[0.1em] text-kb-text-tertiary">
            Active Port Forwards
          </div>
          {active.map(pf => {
            // Link through the backend's /pf/{id}/ reverse proxy (same origin),
            // NOT host:localPort — the local port lives on the backend pod and
            // is unreachable from the browser when the backend is remote. Must
            // stay in sync with PortForwardButton.tsx (Option A, Sprint 2).
            const url = `${API_ORIGIN}/pf/${pf.id}/`
            return (
              <div key={pf.id} className="px-3 py-2 flex items-center gap-2 hover:bg-kb-card-hover transition-colors">
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-kb-text-primary truncate">{pf.pod}</div>
                  <div className="text-[10px] font-mono text-kb-text-tertiary">{pf.namespace} · port {pf.remotePort} → {pf.localPort}</div>
                </div>
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="p-1 rounded text-status-ok hover:bg-status-ok-dim transition-colors"
                  title="Open in new tab"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
                <button
                  onClick={() => stopForward(pf.id)}
                  className="p-1 rounded text-kb-text-tertiary hover:text-status-error hover:bg-status-error-dim transition-colors"
                  title="Stop forward"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

const ROLE_COLORS: Record<UserRole, string> = {
  admin: 'bg-status-error-dim text-status-error',
  editor: 'bg-status-info-dim text-status-info',
  viewer: 'bg-status-ok-dim text-status-ok',
}

function UserMenu() {
  const { user, isAuthEnabled, logout } = useAuth()
  const [open, setOpen] = useState(false)
  const [changingPw, setChangingPw] = useState(false)
  const [currentPw, setCurrentPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [pwError, setPwError] = useState<string | null>(null)
  const [pwSuccess, setPwSuccess] = useState(false)
  const [pwSaving, setPwSaving] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const navigate = useNavigate()
  const adminLanding = useAdminLanding()

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setOpen(false)
        setChangingPw(false)
      }
    }
    if (open) document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [open])

  if (!isAuthEnabled || !user) return null

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault()
    setPwError(null)
    setPwSaving(true)
    try {
      await api.changePassword(currentPw, newPw)
      setPwSuccess(true)
      setCurrentPw('')
      setNewPw('')
      setTimeout(() => { setChangingPw(false); setPwSuccess(false) }, 1500)
    } catch (err) {
      setPwError(err instanceof Error ? err.message : 'Failed to change password')
    } finally {
      setPwSaving(false)
    }
  }

  async function handleLogout() {
    await logout()
    navigate('/login', { replace: true })
  }

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        onClick={() => setOpen(!open)}
        className="w-7 h-7 rounded-full bg-kb-accent/20 flex items-center justify-center text-[11px] font-mono font-bold text-kb-accent hover:bg-kb-accent/30 transition-colors uppercase"
        title={`${user.username} (${user.role})`}
      >
        {user.username[0]}
      </button>

      {open && (
        <div className="absolute top-full right-0 mt-1 w-64 bg-kb-card border border-kb-border rounded-lg shadow-xl z-50 overflow-hidden">
          {/* User info */}
          <div className="px-4 py-3 border-b border-kb-border">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-full bg-kb-elevated flex items-center justify-center text-xs font-mono font-bold text-kb-text-secondary uppercase">
                {user.username[0]}
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-xs font-medium text-kb-text-primary truncate">{user.name || user.username}</div>
                <div className="text-[10px] text-kb-text-tertiary truncate">{user.email || user.username}</div>
              </div>
              <span className={`px-1.5 py-0.5 rounded-full text-[9px] font-mono font-medium uppercase ${ROLE_COLORS[user.role]}`}>
                {user.role}
              </span>
            </div>
          </div>

          {/* Org / team context — the user's place in the hierarchy */}
          {(user.org || user.team) && (
            <div className="px-4 py-2.5 border-b border-kb-border space-y-1.5">
              {user.org && (
                <div className="flex items-center gap-2 text-[10px]">
                  <Building2 className="w-3 h-3 shrink-0 text-kb-text-tertiary" />
                  <span className="text-kb-text-tertiary">Organization</span>
                  <span className="ml-auto font-medium text-kb-text-secondary truncate">{user.org.name}</span>
                </div>
              )}
              {user.team && (
                <div className="flex items-center gap-2 text-[10px]">
                  <Users className="w-3 h-3 shrink-0 text-kb-text-tertiary" />
                  <span className="text-kb-text-tertiary">Team</span>
                  <span className="ml-auto font-medium text-kb-text-secondary truncate">{user.team.name}</span>
                </div>
              )}
            </div>
          )}

          {/* Actions */}
          {!changingPw ? (
            <div className="py-1">
              {/* Administration — el destino que este menú no ofrecía.
                  Un usuario en producción preguntó cómo llegar a la parte
                  administrativa de su cuenta estando dentro de un cluster. La
                  respuesta era pulsar «Fleet» en el topbar, que nombra sus
                  CLUSTERS y no su CUENTA. Aquí es donde va el instinto en
                  cualquier producto web.

                  Navegar no cambia el cluster activo: eso es estado del backend,
                  no de la ruta, así que se vuelve donde se estaba. */}
              {adminLanding && (
                <button
                  onClick={() => { setOpen(false); navigate(adminLanding) }}
                  className="w-full text-left px-4 py-2 flex items-center gap-2 text-xs text-kb-text-secondary hover:text-kb-text-primary hover:bg-kb-card-hover transition-colors"
                >
                  <Shield className="w-3.5 h-3.5" />
                  <span>Administration</span>
                </button>
              )}
              <button
                onClick={() => setChangingPw(true)}
                className="w-full text-left px-4 py-2 flex items-center gap-2 text-xs text-kb-text-secondary hover:text-kb-text-primary hover:bg-kb-card-hover transition-colors"
              >
                <KeyRound className="w-3.5 h-3.5" />
                Change password
              </button>
              <button
                onClick={handleLogout}
                className="w-full text-left px-4 py-2 flex items-center gap-2 text-xs text-status-error hover:bg-status-error-dim transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" />
                Sign out
              </button>
            </div>
          ) : (
            <form onSubmit={handleChangePassword} className="p-3 space-y-2">
              {pwError && <div className="px-2 py-1 rounded bg-status-error-dim text-status-error text-[10px]">{pwError}</div>}
              {pwSuccess && <div className="px-2 py-1 rounded bg-status-ok-dim text-status-ok text-[10px]">Password changed</div>}
              <input
                type="password"
                value={currentPw}
                onChange={e => setCurrentPw(e.target.value)}
                placeholder="Current password"
                required
                className="w-full px-2 py-1 text-xs bg-kb-bg border border-kb-border rounded text-kb-text-primary placeholder-kb-text-tertiary focus:outline-none focus:border-kb-accent"
              />
              <input
                type="password"
                value={newPw}
                onChange={e => setNewPw(e.target.value)}
                placeholder="New password (min. 8 chars)"
                required
                minLength={8}
                className="w-full px-2 py-1 text-xs bg-kb-bg border border-kb-border rounded text-kb-text-primary placeholder-kb-text-tertiary focus:outline-none focus:border-kb-accent"
              />
              <div className="flex gap-2">
                <button type="button" onClick={() => setChangingPw(false)} className="flex-1 px-2 py-1 text-[10px] border border-kb-border rounded text-kb-text-secondary hover:bg-kb-card-hover transition-colors">Cancel</button>
                <button type="submit" disabled={pwSaving || pwSuccess} className="flex-1 px-2 py-1 text-[10px] font-medium text-white bg-kb-accent rounded hover:bg-kb-accent/90 disabled:opacity-50 transition-colors">
                  {pwSaving ? 'Saving...' : 'Save'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  )
}

const CONNECTION: Record<Freshness, { label: string; title: string; chip: string; dot: string; text: string }> = {
  live: {
    label: 'Live',
    title: 'The cluster is answering on schedule',
    chip: 'bg-status-ok-dim',
    dot: 'bg-status-ok animate-pulse-live',
    text: 'text-status-ok',
  },
  delayed: {
    label: 'Delayed',
    title: 'The cluster missed its last refresh: what you see may be out of date',
    chip: 'bg-status-warn-dim',
    dot: 'bg-status-warn',
    text: 'text-status-warn',
  },
  offline: {
    label: 'Disconnected',
    title: 'The cluster is not answering: what you see is the last known state',
    chip: 'bg-status-error-dim',
    dot: 'bg-status-error',
    text: 'text-status-error',
  },
  connecting: {
    label: 'Connecting',
    title: 'Waiting for the cluster\'s first answer',
    chip: 'bg-kb-elevated',
    dot: 'bg-kb-text-tertiary',
    text: 'text-kb-text-secondary',
  },
}

function ConnectionPill({ state }: { state: Freshness }) {
  const c = CONNECTION[state]
  return (
    <div className={`flex items-center gap-1.5 px-2 py-1 rounded-md ${c.chip}`} title={c.title}>
      <span className={`w-1.5 h-1.5 rounded-full ${c.dot}`} />
      <span className={`text-[10px] font-mono font-medium uppercase tracking-[0.08em] ${c.text}`}>{c.label}</span>
    </div>
  )
}
