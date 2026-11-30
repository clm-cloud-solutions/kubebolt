//go:build !ee

package usernotify

// editionCategories: the Community edition has the kinds it produces —
// Kobi Plans, cluster contact and critical insights. Approvals, credits,
// payment and the agent reminder belong to the Enterprise edition.
var editionCategories = map[Category]bool{
	CategoryPlans:           true,
	CategoryClusterContact:  true,
	CategoryInsightCritical: true,
}
