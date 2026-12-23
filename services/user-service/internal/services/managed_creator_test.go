package services

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/atto-sound/user-service/internal/models"
)

// Test data only: "QA0001" is no inmate anywhere.
func validAddCreatorRequest() *AddManagedCreatorRequest {
	name := "Test Creator"
	rel := "family"
	return &AddManagedCreatorRequest{
		InmateNumber:       " QA0001 ",
		InmateState:        "ct",
		CreatorName:        &name,
		Relationship:       &rel,
		ConsentToRecording: true,
		CreatorPassword:    "longenough",
		CreatorUsername:    " QA_Creator ",
		CreatorDisplayName: "Test Creator",
	}
}

func TestAddManagedCreatorRequestNormalize(t *testing.T) {
	r := validAddCreatorRequest()
	email, cc, phone, blank := " Someone@Example.COM ", "+1", "(203) 555-0102", "  "
	r.CreatorEmail, r.CreatorPhoneCountryCode, r.CreatorPhoneNumber, r.CreatorAvatar = &email, &cc, &phone, &blank
	r.normalize()
	if r.InmateNumber != "QA0001" || r.InmateState != "CT" || r.CreatorUsername != "qa_creator" {
		t.Fatalf("trim and case: %+v", r)
	}
	if *r.CreatorEmail != "someone@example.com" || *r.CreatorPhoneNumber != "2035550102" {
		t.Fatalf("email and phone: %q %q", *r.CreatorEmail, *r.CreatorPhoneNumber)
	}
	if r.CreatorAvatar != nil {
		t.Fatal("a blank avatar is no avatar")
	}
	// A country code without a number is dropped with it.
	r2 := validAddCreatorRequest()
	r2.CreatorPhoneCountryCode, r2.CreatorPhoneNumber = &cc, &blank
	r2.normalize()
	if r2.CreatorPhoneNumber != nil || r2.CreatorPhoneCountryCode != nil {
		t.Fatal("no phone means no country code either")
	}
}

func TestAddManagedCreatorRequestValidate(t *testing.T) {
	ok := validAddCreatorRequest()
	ok.normalize()
	if err := ok.Validate(); err != nil {
		t.Fatalf("a complete body must pass, got %v", err)
	}
	missing := map[string]func(r *AddManagedCreatorRequest){
		"no inmate number":        func(r *AddManagedCreatorRequest) { r.InmateNumber = "  " },
		"no state":                func(r *AddManagedCreatorRequest) { r.InmateState = "" },
		"no username":             func(r *AddManagedCreatorRequest) { r.CreatorUsername = "" },
		"no display name":         func(r *AddManagedCreatorRequest) { r.CreatorDisplayName = " " },
		"short password":          func(r *AddManagedCreatorRequest) { r.CreatorPassword = "short" },
		"punctuation only number": func(r *AddManagedCreatorRequest) { r.InmateNumber = "--" },
	}
	for name, mutate := range missing {
		r := validAddCreatorRequest()
		mutate(r)
		r.normalize()
		if err := r.Validate(); !errors.Is(err, ErrMissingRequired) {
			t.Errorf("%s: want ErrMissingRequired, got %v", name, err)
		}
	}
	bad := func(s string) *string { return &s }
	invalid := map[string]func(r *AddManagedCreatorRequest){
		"creatorUsername": func(r *AddManagedCreatorRequest) { r.CreatorUsername = "no spaces allowed" },
		"creatorPassword": func(r *AddManagedCreatorRequest) { r.CreatorPassword = string(make([]byte, 73)) },
		"creatorEmail":    func(r *AddManagedCreatorRequest) { r.CreatorEmail = bad("not-an-email") },
		"creatorPhoneNumber": func(r *AddManagedCreatorRequest) {
			r.CreatorPhoneCountryCode, r.CreatorPhoneNumber = bad("+1"), bad("12")
		},
		"creatorPhoneCountryCode": func(r *AddManagedCreatorRequest) { r.CreatorPhoneNumber = bad("2035550102") },
		"creatorAvatar":           func(r *AddManagedCreatorRequest) { r.CreatorAvatar = bad("javascript:alert(1)") },
		"creatorGenres": func(r *AddManagedCreatorRequest) {
			r.CreatorGenres = make([]string, maxListItems+1)
		},
	}
	for field, mutate := range invalid {
		r := validAddCreatorRequest()
		mutate(r)
		r.normalize()
		err := r.Validate()
		if !errors.Is(err, ErrInvalidField) || err.Error() != "invalid "+field {
			t.Errorf("%s: want invalid %s, got %v", field, field, err)
		}
	}
	// A Cloudinary public_id and an https URL are both an avatar.
	for _, avatar := range []string{"atto/avatars/avatar_a1b2c3_u332", "https://res.cloudinary.com/x/image/upload/a.jpg"} {
		r := validAddCreatorRequest()
		r.CreatorAvatar = &avatar
		r.normalize()
		if err := r.Validate(); err != nil {
			t.Errorf("avatar %q refused: %v", avatar, err)
		}
	}
}

func TestCanAddManagedCreator(t *testing.T) {
	now := time.Now()
	cases := []struct {
		name   string
		user   *models.User
		reason string // "" allowed
	}{
		{"standard account", &models.User{Role: models.RoleListener}, ""},
		{"representative adding another", &models.User{Role: models.RoleRepresentative}, ""},
		{"own creator", &models.User{Role: models.RoleCreator}, "creator"},
		{"managed creator", &models.User{Role: models.RoleCreator, IsManagedAccount: true}, "managed"},
		{"in deletion grace", &models.User{Role: models.RoleListener, DeactivatedAt: &now}, "deactivated"},
		{"unknown role", &models.User{Role: models.Role("admin")}, "role"},
	}
	for _, c := range cases {
		err := canAddManagedCreator(c.user)
		if c.reason == "" {
			if err != nil {
				t.Errorf("%s: want allowed, got %v", c.name, err)
			}
			continue
		}
		if !errors.Is(err, ErrCannotAddCreator) || CannotAddReason(err) != c.reason {
			t.Errorf("%s: want refused for %q, got %v", c.name, c.reason, err)
		}
	}
	if err := canAddManagedCreator(nil); !errors.Is(err, ErrAccountNotFound) {
		t.Errorf("no row: want ErrAccountNotFound, got %v", err)
	}
}

func TestRepresentativeUpdates(t *testing.T) {
	req := validAddCreatorRequest()
	req.normalize()
	got := representativeUpdates(&models.User{Role: models.RoleListener}, req)
	if got["role"] != string(models.RoleRepresentative) {
		t.Fatalf("a standard account becomes the representative, got %v", got["role"])
	}
	if got["inmate_number"] != "QA0001" || got["inmate_state"] != "CT" ||
		got["creator_name"] != "Test Creator" || got["relationship"] != "family" ||
		got["consent_to_recording"] != true {
		t.Fatalf("the representative's row keeps its creator's details, got %v", got)
	}
	if rep := representativeUpdates(&models.User{Role: models.RoleRepresentative}, req); rep != nil {
		t.Fatalf("a representative's row is left as it is, got %v", rep)
	}
}

func TestSameRequestCreator(t *testing.T) {
	var rep uint64 = 50
	mine := &models.User{ID: 51, Username: "qa_creator", RepresentativeID: &rep}
	var replay *creatorReplay
	if err := sameRequestCreator(mine, 50, "qa_creator"); !errors.As(err, &replay) || replay.creator.ID != 51 {
		t.Fatalf("the same request again is a replay of creator 51, got %v", err)
	}
	if err := sameRequestCreator(mine, 50, "other_name"); !errors.Is(err, ErrCreatorAlreadyAdded) {
		t.Fatalf("own creator under another username: want ErrCreatorAlreadyAdded, got %v", err)
	}
	if err := sameRequestCreator(mine, 50, ""); !errors.Is(err, ErrCreatorAlreadyAdded) {
		t.Fatalf("the check route (no username): want ErrCreatorAlreadyAdded, got %v", err)
	}
	if err := sameRequestCreator(mine, 77, "qa_creator"); !errors.Is(err, ErrInmateNumberTaken) {
		t.Fatalf("someone else's creator: want ErrInmateNumberTaken, got %v", err)
	}
	own := &models.User{ID: 52, Username: "voss", Role: models.RoleCreator}
	if err := sameRequestCreator(own, 50, "voss"); !errors.Is(err, ErrInmateNumberTaken) {
		t.Fatalf("an own creator is never a replay, got %v", err)
	}
}

func TestDuplicateKeyErr(t *testing.T) {
	cases := map[string]error{
		`ERROR: duplicate key value violates unique constraint "idx_phone_unique" (SQLSTATE 23505)`:   ErrCreatorPhoneTaken,
		`ERROR: duplicate key value violates unique constraint "idx_users_username" (SQLSTATE 23505)`: ErrUsernameTaken,
		`ERROR: duplicate key value violates unique constraint "idx_users_email" (SQLSTATE 23505)`:    ErrCreatorAlreadyAdded,
		`connection reset by peer`: nil,
	}
	for msg, want := range cases {
		if got := duplicateKeyErr(fmt.Errorf("attach: %w", errors.New(msg))); got != want {
			t.Errorf("%s: got %v, want %v", msg, got, want)
		}
	}
}
