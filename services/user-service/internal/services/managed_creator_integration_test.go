//go:build integration

package services

// A signed in account adds its managed creator, against a throwaway Postgres:
//   USER_SERVICE_TEST_DSN="host=/tmp port=55433 user=postgres dbname=atto_users_test sslmode=disable" \
//     go test -tags integration ./internal/services -run IntegrationManagedCreator

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/atto-sound/user-service/internal/config"
	"github.com/atto-sound/user-service/internal/kafka"
	"github.com/atto-sound/user-service/internal/middleware"
	"github.com/atto-sound/user-service/internal/models"
	"github.com/atto-sound/user-service/internal/repositories"
)

type managedFixture struct {
	db       *gorm.DB
	users    *repositories.UserRepository
	svc      *SignupService
	listener *models.User
	otherRep *models.User // represents the creator that holds QA9001 in CT
}

func newManagedFixture(t *testing.T) *managedFixture {
	db := integrationDB(t)
	db.Exec("TRUNCATE signup_sessions, user_credentials RESTART IDENTITY CASCADE")
	f := &managedFixture{db: db, users: repositories.NewUserRepository(db)}
	jwt := middleware.NewJWTManager(&config.Config{JWTSecret: "test", JWTAccessExpiry: time.Minute, JWTRefreshExpiry: time.Hour})
	f.svc = NewSignupService(repositories.NewSignupRepository(db), f.users, jwt, kafka.NewProducer("127.0.0.1:1"), "http://127.0.0.1:1")

	email := "listener@example.com"
	f.listener = &models.User{Username: "listener", DisplayName: "Listener", Email: &email, Role: models.RoleListener}
	mustCreate(t, db, f.listener)
	ct := "CT"
	f.otherRep = &models.User{Username: "otherrep", DisplayName: "Other", Role: models.RoleRepresentative,
		InmateNumber: sp("QA9001"), InmateState: &ct}
	mustCreate(t, db, f.otherRep)
	cc, phone := "+1", "2035550199"
	mustCreate(t, db, &models.User{Username: "othercreator", DisplayName: "Other creator", Role: models.RoleCreator,
		IsManagedAccount: true, RepresentativeID: &f.otherRep.ID, InmateNumber: sp("QA9001"), InmateState: &ct,
		PhoneCountryCode: &cc, PhoneNumber: &phone})
	return f
}

func addRequest(number, username string) *AddManagedCreatorRequest {
	name, rel := "Test Creator", "family"
	return &AddManagedCreatorRequest{InmateNumber: number, InmateState: "CT", CreatorName: &name, Relationship: &rel,
		ConsentToRecording: true, CreatorPassword: "longenough", CreatorUsername: username, CreatorDisplayName: "Test Creator"}
}

func (f *managedFixture) creatorsOf(t *testing.T, repID uint64) []models.User {
	t.Helper()
	var out []models.User
	if err := f.db.Where("representative_id = ?", repID).Order("id").Find(&out).Error; err != nil {
		t.Fatal(err)
	}
	return out
}

func TestIntegrationManagedCreator_ListenerBecomesRepresentative(t *testing.T) {
	f := newManagedFixture(t)
	avatar := "atto/avatars/avatar_a1b2c3_u1"
	req := addRequest("QA0001", "qa_creator")
	req.CreatorAvatar = &avatar
	res, err := f.svc.AddManagedCreator(context.Background(), f.listener.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	if res.Replayed || res.User.Role != string(models.RoleRepresentative) || res.Tokens == nil || res.LinkedAccount == nil {
		t.Fatalf("unexpected answer %+v", res)
	}
	reloaded, _ := f.users.FindByID(f.listener.ID)
	if reloaded.Role != models.RoleRepresentative || strVal(reloaded.InmateNumber) != "QA0001" || strVal(reloaded.InmateState) != "CT" {
		t.Fatalf("the listener's row: %+v", reloaded)
	}
	creators := f.creatorsOf(t, f.listener.ID)
	if len(creators) != 1 {
		t.Fatalf("want one creator, got %d", len(creators))
	}
	c := creators[0]
	if c.Role != models.RoleCreator || !c.IsManagedAccount || c.Username != "qa_creator" || strVal(c.Avatar) != avatar {
		t.Fatalf("the creator: %+v", c)
	}
	if creds, _ := f.users.FindCredentialsByUserID(c.ID); creds == nil {
		t.Fatal("the creator can sign in with its own password")
	}
	ids, err := f.users.GetLinkedAccountIDs(f.listener.ID)
	if err != nil || len(ids) != 2 {
		t.Fatalf("linked accounts of the representative: %v %v", ids, err)
	}
}

func TestIntegrationManagedCreator_SameRequestTwiceMakesOne(t *testing.T) {
	f := newManagedFixture(t)
	first, err := f.svc.AddManagedCreator(context.Background(), f.listener.ID, addRequest("QA0002", "qa_twice"))
	if err != nil {
		t.Fatal(err)
	}
	// The same body again (the answer was lost): the same creator, replayed.
	second, err := f.svc.AddManagedCreator(context.Background(), f.listener.ID, addRequest("QA0002", "qa_twice"))
	if err != nil {
		t.Fatal(err)
	}
	if !second.Replayed || second.LinkedAccount.User.ID != first.LinkedAccount.User.ID {
		t.Fatalf("second answer: replayed=%v id=%d, first id=%d", second.Replayed, second.LinkedAccount.User.ID, first.LinkedAccount.User.ID)
	}
	// Another username for the same number: already added, still one creator.
	if _, err := f.svc.AddManagedCreator(context.Background(), f.listener.ID, addRequest("QA0002", "qa_other")); !errors.Is(err, ErrCreatorAlreadyAdded) {
		t.Fatalf("want ErrCreatorAlreadyAdded, got %v", err)
	}
	if n := len(f.creatorsOf(t, f.listener.ID)); n != 1 {
		t.Fatalf("want one creator, got %d", n)
	}
}

func TestIntegrationManagedCreator_DoubleTapAtOnceMakesOne(t *testing.T) {
	f := newManagedFixture(t)
	const taps = 6
	var wg sync.WaitGroup
	ids := make([]uint64, taps)
	errs := make([]error, taps)
	for i := 0; i < taps; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			res, err := f.svc.AddManagedCreator(context.Background(), f.listener.ID, addRequest("QA0003", "qa_race"))
			errs[i] = err
			if err == nil {
				ids[i] = res.LinkedAccount.User.ID
			}
		}(i)
	}
	wg.Wait()
	for i := range errs {
		if errs[i] != nil {
			t.Fatalf("tap %d failed: %v", i, errs[i])
		}
		if ids[i] != ids[0] {
			t.Fatalf("tap %d got creator %d, tap 0 got %d", i, ids[i], ids[0])
		}
	}
	if n := len(f.creatorsOf(t, f.listener.ID)); n != 1 {
		t.Fatalf("want one creator after %d simultaneous taps, got %d", taps, n)
	}
}

func TestIntegrationManagedCreator_Refusals(t *testing.T) {
	f := newManagedFixture(t)
	ctx := context.Background()

	// Someone else's creator holds the number (spacing and zeros do not hide it).
	if _, err := f.svc.AddManagedCreator(ctx, f.listener.ID, addRequest(" qa-9001 ", "qa_taken")); !errors.Is(err, ErrInmateNumberTaken) {
		t.Fatalf("number taken: got %v", err)
	}
	if err := f.svc.CheckManagedCreator(ctx, f.listener.ID, &AddManagedCreatorRequest{InmateNumber: "QA9001", InmateState: "ct"}); !errors.Is(err, ErrInmateNumberTaken) {
		t.Fatalf("check, number taken: got %v", err)
	}
	// The same number in another state is another person.
	if err := f.svc.CheckManagedCreator(ctx, f.listener.ID, &AddManagedCreatorRequest{InmateNumber: "QA9001", InmateState: "NY"}); err != nil {
		t.Fatalf("check, other state: got %v", err)
	}
	// Username, email and phone that belong to other accounts.
	if _, err := f.svc.AddManagedCreator(ctx, f.listener.ID, addRequest("QA0004", "othercreator")); !errors.Is(err, ErrUsernameTaken) {
		t.Fatalf("username taken: got %v", err)
	}
	r := addRequest("QA0004", "qa_email")
	email := "LISTENER@example.com"
	r.CreatorEmail = &email
	if _, err := f.svc.AddManagedCreator(ctx, f.listener.ID, r); !errors.Is(err, ErrCreatorEmailTaken) {
		t.Fatalf("email taken: got %v", err)
	}
	r = addRequest("QA0004", "qa_phone")
	cc, phone := "+1", "(203) 555-0199"
	r.CreatorPhoneCountryCode, r.CreatorPhoneNumber = &cc, &phone
	if _, err := f.svc.AddManagedCreator(ctx, f.listener.ID, r); !errors.Is(err, ErrCreatorPhoneTaken) {
		t.Fatalf("phone taken: got %v", err)
	}
	// Nothing was written by any refusal: still a listener with no creator.
	if u, _ := f.users.FindByID(f.listener.ID); u.Role != models.RoleListener {
		t.Fatalf("a refusal changed the role to %s", u.Role)
	}
	if n := len(f.creatorsOf(t, f.listener.ID)); n != 0 {
		t.Fatalf("a refusal made %d creators", n)
	}

	// Accounts that may not add a creator.
	var managed models.User
	f.db.Where("username = ?", "othercreator").First(&managed)
	if _, err := f.svc.AddManagedCreator(ctx, managed.ID, addRequest("QA0005", "qa_managed")); CannotAddReason(err) != "managed" {
		t.Fatalf("managed creator: got %v", err)
	}
	now := time.Now()
	gone := &models.User{Username: "leaving", DisplayName: "Leaving", Role: models.RoleListener, DeactivatedAt: &now}
	mustCreate(t, f.db, gone)
	if _, err := f.svc.AddManagedCreator(ctx, gone.ID, addRequest("QA0005", "qa_gone")); CannotAddReason(err) != "deactivated" {
		t.Fatalf("deactivated: got %v", err)
	}
	if _, err := f.svc.AddManagedCreator(ctx, 999999, addRequest("QA0005", "qa_nobody")); !errors.Is(err, ErrAccountNotFound) {
		t.Fatalf("no account: got %v", err)
	}
}

func TestIntegrationManagedCreator_RepresentativeAddsASecond(t *testing.T) {
	f := newManagedFixture(t)
	res, err := f.svc.AddManagedCreator(context.Background(), f.otherRep.ID, addRequest("QA0006", "qa_second"))
	if err != nil {
		t.Fatal(err)
	}
	if res.User.Role != string(models.RoleRepresentative) {
		t.Fatalf("role: %s", res.User.Role)
	}
	rep, _ := f.users.FindByID(f.otherRep.ID)
	if strVal(rep.InmateNumber) != "QA9001" {
		t.Fatalf("the representative's row keeps its first creator, got %q", strVal(rep.InmateNumber))
	}
	if n := len(f.creatorsOf(t, f.otherRep.ID)); n != 2 {
		t.Fatalf("want two creators, got %d", n)
	}
}
