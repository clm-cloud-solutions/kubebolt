package kobiplan

import (
	"fmt"
	"sort"
	"strings"

	"k8s.io/apimachinery/pkg/api/resource"
)

// Where a Helm release keeps a container's resources (plans-05). A step on a
// Helm-owned workload is applied in the release's values: a change made in
// the cluster is undone by the next helm upgrade. The path is found in the
// release's own values, never guessed from the chart's name.

// FindResourcesPath finds the block in a release's values that sets one
// container's resources: a `resources` map whose cpu and memory requests and
// limits are exactly the container's live ones. Several blocks can match (two
// components with the same defaults): a block under a section the values turn
// off (`enabled: false`) does not deploy anything and drops out first; then
// the one whose path names the workload or the container wins, and a tie is
// no answer. Only maps are walked: a list index is not a path anyone can hand
// to Helm. A container with no cpu or memory set matches nothing (an empty
// block would match every container).
func FindResourcesPath(values map[string]any, live ContainerResources, names ...string) ([]string, bool) {
	if live.Requests.empty() && live.Limits.empty() {
		return nil, false
	}
	var matches, enabled [][]string
	for _, b := range resourcesBlocks(values) {
		if sameResources(b.block, live) {
			matches = append(matches, b.path)
			if !b.disabled {
				enabled = append(enabled, b.path)
			}
		}
	}
	switch {
	case len(matches) == 1:
		return matches[0], true
	case len(enabled) == 1:
		return enabled[0], true
	case len(enabled) > 1:
		matches = enabled
	}
	return bestByName(matches, names)
}

// FindDriftedPath is the block the release keeps the container's resources
// in when none matches the live ones: someone changed the workload outside
// Helm, and the release's values still hold what the next upgrade puts back.
// The block is the one, among those not turned off, whose path names the
// workload or the container; a tie, or none, is no answer. values is what
// that block sets, in the step's shape.
func FindDriftedPath(values map[string]any, names ...string) (path []string, set ContainerResources, ok bool) {
	var paths [][]string
	blocks := map[string]map[string]any{}
	for _, b := range resourcesBlocks(values) {
		if !b.disabled {
			paths = append(paths, b.path)
			blocks[strings.Join(b.path, ".")] = b.block
		}
	}
	path, ok = bestByName(paths, names)
	if !ok {
		return nil, ContainerResources{}, false
	}
	block := blocks[strings.Join(path, ".")]
	return path, ContainerResources{Requests: sideOf(block["requests"]), Limits: sideOf(block["limits"])}, true
}

type valuesBlock struct {
	path     []string
	block    map[string]any
	disabled bool
}

// resourcesBlocks lists every `resources` map in the values, in key order,
// marking those under a section with `enabled: false`.
func resourcesBlocks(values map[string]any) []valuesBlock {
	var out []valuesBlock
	var walk func(m map[string]any, path []string, disabled bool)
	walk = func(m map[string]any, path []string, disabled bool) {
		if on, ok := m["enabled"].(bool); ok && !on {
			disabled = true
		}
		keys := make([]string, 0, len(m))
		for k := range m {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			child, ok := m[k].(map[string]any)
			if !ok {
				continue
			}
			next := append(append([]string{}, path...), k)
			if k == "resources" {
				out = append(out, valuesBlock{path: next, block: child, disabled: disabled})
				continue
			}
			walk(child, next, disabled)
		}
	}
	walk(values, nil, false)
	return out
}

// bestByName picks the path that names the workload or the container most;
// a tie, or no name at all, is no answer.
func bestByName(paths [][]string, names []string) ([]string, bool) {
	best, bestScore, tie := -1, 0, false
	for i, p := range paths {
		s := pathScore(p, names)
		switch {
		case s > bestScore:
			best, bestScore, tie = i, s, false
		case s == bestScore:
			tie = true
		}
	}
	if best < 0 || tie || bestScore == 0 {
		return nil, false
	}
	return paths[best], true
}

// sideOf reads a values block's requests or limits as the step's resources.
func sideOf(v any) *Resources {
	m, _ := v.(map[string]any)
	if m == nil {
		return nil
	}
	r := &Resources{}
	if q, ok := m["cpu"]; ok && q != nil && fmt.Sprint(q) != "" {
		s := fmt.Sprint(q)
		r.CPU = &s
	}
	if q, ok := m["memory"]; ok && q != nil && fmt.Sprint(q) != "" {
		s := fmt.Sprint(q)
		r.Memory = &s
	}
	if r.CPU == nil && r.Memory == nil {
		return nil
	}
	return r
}

// pathScore counts the path's segments the workload or container name
// contains: admissionController in kyverno-admission-controller.
func pathScore(path, names []string) int {
	var ns []string
	for _, n := range names {
		if n = alnum(n); n != "" {
			ns = append(ns, n)
		}
	}
	score := 0
	for _, seg := range path {
		s := alnum(seg)
		switch s {
		case "resources", "container", "containers", "main":
			continue
		}
		if len(s) < 3 {
			continue
		}
		for _, n := range ns {
			if strings.Contains(n, s) {
				score++
				break
			}
		}
	}
	return score
}

func alnum(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// sameResources says whether a values block sets exactly the container's
// cpu and memory, request and limit (other resources are not compared).
func sameResources(block map[string]any, live ContainerResources) bool {
	return sameSide(block["requests"], live.Requests) && sameSide(block["limits"], live.Limits)
}

func sameSide(v any, live *Resources) bool {
	m, _ := v.(map[string]any)
	var lcpu, lmem *string
	if live != nil {
		lcpu, lmem = live.CPU, live.Memory
	}
	return sameQuantity(m["cpu"], lcpu) && sameQuantity(m["memory"], lmem)
}

func sameQuantity(v any, live *string) bool {
	if v == nil || v == "" {
		return live == nil
	}
	if live == nil {
		return false
	}
	a, err := resource.ParseQuantity(fmt.Sprint(v))
	if err != nil {
		return false
	}
	b, err := resource.ParseQuantity(*live)
	if err != nil {
		return false
	}
	return a.Cmp(b) == 0
}

// ValuesPatch is the values document that sets one container's change at
// path: only the dimensions the step changes.
func ValuesPatch(path []string, change ContainerResources) map[string]any {
	leaf := map[string]any{}
	if m := quantityMap(change.Requests); len(m) > 0 {
		leaf["requests"] = m
	}
	if m := quantityMap(change.Limits); len(m) > 0 {
		leaf["limits"] = m
	}
	var out any = leaf
	for i := len(path) - 1; i >= 0; i-- {
		out = map[string]any{path[i]: out}
	}
	m, _ := out.(map[string]any)
	return m
}

func quantityMap(r *Resources) map[string]any {
	if r == nil {
		return nil
	}
	m := map[string]any{}
	if r.CPU != nil {
		m["cpu"] = *r.CPU
	}
	if r.Memory != nil {
		m["memory"] = *r.Memory
	}
	return m
}

// mergePatch merges src into dst key by key (the steps of one release share
// one values file).
func mergePatch(dst, src map[string]any) {
	for k, v := range src {
		dm, dok := dst[k].(map[string]any)
		sm, sok := v.(map[string]any)
		if dok && sok {
			mergePatch(dm, sm)
			continue
		}
		dst[k] = v
	}
}
