package services

import (
	"errors"
	"testing"
	"time"

	"github.com/atto-sound/user-service/internal/models"
)

func validAddCreatorRequest() *AddManagedCreatorRequest {
	name := "Larry"
	rel := "family"
	return &AddManagedCreatorRequest{
		InmateNumber:       "278136",
		InmateState:        "CT",
		CreatorName:        &name,
		Relationship:       &rel,
		ConsentToRecording: true,
		CreatorPassword:    "longenough",
		CreatorUsername:    "larry_music",
		CreatorDisplayName: "Larry",
	}
}

func TestAddManagedCreatorRequestValidate(t *testing.T) {
	if err := validAddCreatorRequest().Validate(); err != nil {
		t.Fatalf("a complete body must pass, got %v", err)
	}
	cases := map[string]func(r *AddManagedCreatorRequest){
		"no inmate number":        func(r *AddManagedCreatorRequest) { r.InmateNumber = "  " },
		"no state":                func(r *AddManagedCreatorRequest) { r.InmateState = "" },
		"no username":             func(r *AddManagedCreatorRequest) { r.CreatorUsername = "" },
		"no display name":         func(r *AddManagedCreatorRequest) { r.CreatorDisplayName = " " },
		"short password":          func(r *AddManagedCreatorRequest) { r.CreatorPassword = "short" },
		"punctuation only number": func(r *AddManagedCreatorRequest) { r.InmateNumber = "--" },
	}
	for name, mutate := range cases {
		r := validAddCreatorRequest()
		mutate(r)
		if err := r.Validate(); !errors.Is(err, ErrMissingRequired) {
			t.Errorf("%s: want ErrMissingRequired, got %v", name, err)
		}
	}
}

func TestCanAddManagedCreator(t *testing.T) {
	now := time.Now()
	cases := []struct {
		name string
		user *models.User
		want bool
	}{
		{"standard account", &models.User{Role: models.RoleListener}, true},
		{"representative adding another", &models.User{Role: models.RoleRepresentative}, true},
		{"own creator", &models.User{Role: models.RoleCreator}, false},
		{"managed creator", &models.User{Role: models.RoleCreator, IsManagedAccount: true}, false},
		{"in deletion grace", &models.User{Role: models.RoleListener, DeactivatedAt: &now}, false},
		{"no row", nil, false},
	}
	for _, c := range cases {
		if got := canAddManagedCreator(c.user); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func TestRepresentativeUpdates(t *testing.T) {
	req := validAddCreatorRequest()
	got := representativeUpdates(&models.User{Role: models.RoleListener}, req)
	if got["role"] != string(models.RoleRepresentative) {
		t.Fatalf("a standard account becomes the representative, got %v", got["role"])
	}
	if got["inmate_number"] != "278136" || got["inmate_state"] != "CT" ||
		got["creator_name"] != "Larry" || got["relationship"] != "family" ||
		got["consent_to_recording"] != true {
		t.Fatalf("the representative's row keeps its creator's details, got %v", got)
	}
	if rep := representativeUpdates(&models.User{Role: models.RoleRepresentative}, req); rep != nil {
		t.Fatalf("a representative's row is left as it is, got %v", rep)
	}
}
