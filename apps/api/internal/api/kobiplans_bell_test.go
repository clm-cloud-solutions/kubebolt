package api

import (
	"context"
	"testing"

	"github.com/kubebolt/kubebolt/apps/api/internal/kobiplan"
	"github.com/kubebolt/kubebolt/apps/api/internal/usernotify"
)

func planWithSteps(status kobiplan.Status, results ...*kobiplan.VerificationResult) kobiplan.Plan {
	p := kobiplan.Plan{ID: "p1", ClusterID: "c1", Title: "Right-size checkout", Status: status}
	for i, r := range results {
		s := kobiplan.Step{ID: string(rune('a' + i)), Target: kobiplan.Target{Type: "deployments", Name: "worker-" + string(rune('a'+i))}}
		s.Verification.Result = r
		p.Steps = append(p.Steps, s)
	}
	return p
}

var (
	passed = &kobiplan.VerificationResult{Passed: true}
	failed = &kobiplan.VerificationResult{Passed: false, Detail: "OOMKilled twice"}
)

func TestPlanBellMessage(t *testing.T) {
	t.Run("a step failing for the first time asks for action", func(t *testing.T) {
		before := planPassStartOf(planWithSteps(kobiplan.StatusExported, nil, nil))
		after := planWithSteps(kobiplan.StatusExported, passed, failed)
		msg, ok := planBellMessage(before, after)
		if !ok || msg.Kind != usernotify.KindPlanCheckFailed || !msg.NeedsAction {
			t.Fatalf("msg = %+v, %v", msg, ok)
		}
		if msg.DedupeKey != "plan:p1" || msg.Link != "/plans/p1" || msg.ClusterID != "c1" {
			t.Fatalf("msg = %+v", msg)
		}
		if msg.Body != "Right-size checkout: worker-b failed its checks (OOMKilled twice). Roll it back from the plan." {
			t.Fatalf("body = %q", msg.Body)
		}
	})

	t.Run("a step that keeps failing says nothing new", func(t *testing.T) {
		before := planPassStartOf(planWithSteps(kobiplan.StatusExported, nil, failed))
		after := planWithSteps(kobiplan.StatusExported, nil, failed)
		if msg, ok := planBellMessage(before, after); ok {
			t.Fatalf("repeated failure notified: %+v", msg)
		}
	})

	t.Run("verified updates the same notice, informative", func(t *testing.T) {
		before := planPassStartOf(planWithSteps(kobiplan.StatusExported, failed))
		after := planWithSteps(kobiplan.StatusVerified, passed)
		msg, ok := planBellMessage(before, after)
		if !ok || msg.Kind != usernotify.KindPlanVerified || msg.NeedsAction || msg.DedupeKey != "plan:p1" {
			t.Fatalf("msg = %+v, %v", msg, ok)
		}
		if msg.Title != "Plan verified: Right-size checkout" {
			t.Fatalf("title = %q", msg.Title)
		}
	})

	t.Run("a verified plan measured again is not news", func(t *testing.T) {
		before := planPassStartOf(planWithSteps(kobiplan.StatusVerified, passed))
		if _, ok := planBellMessage(before, planWithSteps(kobiplan.StatusVerified, passed)); ok {
			t.Fatal("re-measuring a verified plan notified")
		}
	})

	t.Run("nothing moved, nothing to say", func(t *testing.T) {
		before := planPassStartOf(planWithSteps(kobiplan.StatusExported, nil))
		if _, ok := planBellMessage(before, planWithSteps(kobiplan.StatusExported, nil)); ok {
			t.Fatal("an idle pass notified")
		}
	})

	t.Run("the start is a snapshot, not the plan Verify edits", func(t *testing.T) {
		p := planWithSteps(kobiplan.StatusExported, nil)
		start := planPassStartOf(p)
		p.Steps[0].Verification.Result = failed // what Verify does, in place
		if _, ok := planBellMessage(start, p); !ok {
			t.Fatal("the in-place edit leaked into the start")
		}
	})
}

// planAudience: a team of two, plus the plan's author.
type planAudience struct{}

func (planAudience) User(_ context.Context, _, id string) (usernotify.Member, bool, error) {
	if id == "author" {
		return usernotify.Member{UserID: id, Role: usernotify.RoleEditor}, true, nil
	}
	return usernotify.Member{}, false, nil
}
func (planAudience) ClusterTeam(context.Context, string, string) ([]usernotify.Member, error) {
	return []usernotify.Member{{UserID: "t1", Role: usernotify.RoleViewer}, {UserID: "t2", Role: usernotify.RoleAdmin}}, nil
}
func (planAudience) OrgAdmins(context.Context, string) ([]usernotify.Member, error) { return nil, nil }

func TestNotifyPlanPass_ReachesTheAuthorOrTheTeam(t *testing.T) {
	s := withUserNotifyStore(t)
	prev := userNotifier()
	SetUserNotifier(usernotify.NewNotifier(s, planAudience{}, nil))
	t.Cleanup(func() { SetUserNotifier(prev) })
	h := &handlers{}
	count := func(user string) int {
		page, _, _ := s.List(context.Background(), "org-1", user, usernotify.ListQuery{Clusters: usernotify.ClusterFilter{All: true}})
		return len(page)
	}

	mine := planWithSteps(kobiplan.StatusExported, failed)
	mine.Source.UserID = "author"
	h.notifyPlanPass(context.Background(), "org-1", planPassStartOf(planWithSteps(kobiplan.StatusExported, nil)), mine)
	if count("author") != 1 || count("t1") != 0 {
		t.Fatalf("author %d, team %d: a person's plan goes to that person", count("author"), count("t1"))
	}

	nobodys := planWithSteps(kobiplan.StatusExported, failed)
	nobodys.ID = "p2"
	h.notifyPlanPass(context.Background(), "org-1", planPassStartOf(planWithSteps(kobiplan.StatusExported, nil)), nobodys)
	if count("t1") != 1 || count("t2") != 1 {
		t.Fatalf("team %d/%d: a plan nobody made goes to the cluster's team", count("t1"), count("t2"))
	}
}
