package services

import (
	"context"
	"errors"
	"fmt"
	"log"
	"regexp"
	"strconv"
	"strings"

	"github.com/atto-sound/user-service/internal/models"
	"github.com/atto-sound/user-service/internal/repositories"
	"github.com/atto-sound/user-service/internal/validation"
	"golang.org/x/crypto/bcrypt"
)

// A signed in standard account adds the creator it represents (Settings,
// "Create creator account"). Until Dec 2026 the app ran this through the
// signup wizard, whose steps PATCH /signup/sessions/me: a signed in person has
// no signup session, so every step answered 401 "missing authorization
// header" (account 313, Android, Dec 18 2026) and the creator was never made.
// The old /auth/complete-registration that used to do it answers 426 since
// May 2026. This is the route that does it now, with the full session token.
//
// The inmate itself is checked the way the signup checks it: the app looks
// the number up in the state's DOC site on the consent step (the same screen
// in both flows), and the server holds one creator per number and state.

// ErrCannotAddCreator: the account asking is itself a creator (managed or
// own), or on its way out (deletion grace). Always a *cannotAddCreator.
var ErrCannotAddCreator = errors.New("this account cannot add a creator")

// ErrAccountNotFound: the token's subject has no row (deleted meanwhile).
var ErrAccountNotFound = errors.New("account not found")

// ErrCreatorAlreadyAdded: the asking account already represents a creator
// with this inmate number (under another username). Switch to it instead.
var ErrCreatorAlreadyAdded = errors.New("you already added the creator with this inmate number")

// ErrCreatorEmailTaken / ErrCreatorPhoneTaken: the creator's optional contact
// details already belong to another account.
var (
	ErrCreatorEmailTaken = errors.New("this email already belongs to another account")
	ErrCreatorPhoneTaken = errors.New("this phone number already belongs to another account")
)

// ErrInvalidField: a field is present but malformed. Always an *invalidField.
var ErrInvalidField = errors.New("invalid field")

// Machine readable codes the app keys its messages on (Error stays readable).
const (
	CannotAddCreatorCode    = "CANNOT_ADD_CREATOR"
	CreatorAlreadyAddedCode = "CREATOR_ALREADY_ADDED"
	CreatorEmailTakenCode   = "CREATOR_EMAIL_TAKEN"
	CreatorPhoneTakenCode   = "CREATOR_PHONE_TAKEN"
	UsernameTakenCode       = "USERNAME_TAKEN"
	InvalidFieldCode        = "INVALID_FIELD"
	MissingRequiredCode     = "MISSING_REQUIRED"
)

type cannotAddCreator struct{ reason string }

func (e *cannotAddCreator) Error() string        { return ErrCannotAddCreator.Error() + ": " + e.reason }
func (e *cannotAddCreator) Is(target error) bool { return target == ErrCannotAddCreator }

// CannotAddReason is why an account may not add a creator ("managed",
// "creator", "deactivated", "role"), or "" when err is something else.
func CannotAddReason(err error) string {
	var c *cannotAddCreator
	if errors.As(err, &c) {
		return c.reason
	}
	return ""
}

type invalidField struct{ field string }

func (e *invalidField) Error() string        { return "invalid " + e.field }
func (e *invalidField) Is(target error) bool { return target == ErrInvalidField }

// creatorReplay is the guard finding the creator this same request already
// made (double tap, retry after a dropped answer). Not a failure.
type creatorReplay struct{ creator *models.User }

func (e *creatorReplay) Error() string { return "creator already added by this request" }

const (
	minCreatorPasswordLength = 8
	// bcrypt only reads 72 bytes, and x/crypto refuses longer input.
	maxCreatorPasswordLength = 72
	maxListItems             = 20
)

var (
	creatorUsernameRe = regexp.MustCompile(`^[a-z0-9._]{3,30}$`)
	creatorEmailRe    = regexp.MustCompile(`^[^\s@]+@[^\s@]+\.[^\s@]+$`)
	countryCodeRe     = regexp.MustCompile(`^\+?[0-9]{1,4}$`)
	// A Cloudinary public_id (atto/avatars/avatar_x_u12) or an https URL.
	avatarRe = regexp.MustCompile(`^(https://[^\s]+|[A-Za-z0-9_./\-]+)$`)
)

// AddManagedCreatorRequest is the body of POST /users/me/managed-creator: the
// same fields the representative branch of the signup collects.
type AddManagedCreatorRequest struct {
	InmateNumber       string  `json:"inmateNumber"`
	InmateState        string  `json:"inmateState"`
	CreatorName        *string `json:"creatorName,omitempty"`
	Relationship       *string `json:"relationship,omitempty"`
	ConsentToRecording bool    `json:"consentToRecording"`

	CreatorEmail            *string  `json:"creatorEmail,omitempty"`
	CreatorPassword         string   `json:"creatorPassword"`
	CreatorUsername         string   `json:"creatorUsername"`
	CreatorDisplayName      string   `json:"creatorDisplayName"`
	CreatorPhoneCountryCode *string  `json:"creatorPhoneCountryCode,omitempty"`
	CreatorPhoneNumber      *string  `json:"creatorPhoneNumber,omitempty"`
	CreatorAvatar           *string  `json:"creatorAvatar,omitempty"`
	CreatorTypes            []string `json:"creatorTypes,omitempty"`
	CreatorGenres           []string `json:"creatorGenres,omitempty"`
}

// normalize trims every field, lower cases username and email, upper cases
// the state, and drops optional fields left blank. Pure.
func (r *AddManagedCreatorRequest) normalize() {
	r.InmateNumber = strings.TrimSpace(r.InmateNumber)
	r.InmateState = validation.NormalizeInmateState(r.InmateState)
	r.CreatorUsername = strings.ToLower(strings.TrimSpace(r.CreatorUsername))
	r.CreatorDisplayName = strings.TrimSpace(r.CreatorDisplayName)
	r.CreatorName = trimmedOrNil(r.CreatorName)
	r.Relationship = trimmedOrNil(r.Relationship)
	r.CreatorAvatar = trimmedOrNil(r.CreatorAvatar)
	if e := trimmedOrNil(r.CreatorEmail); e != nil {
		lower := strings.ToLower(*e)
		r.CreatorEmail = &lower
	} else {
		r.CreatorEmail = nil
	}
	r.CreatorPhoneCountryCode = trimmedOrNil(r.CreatorPhoneCountryCode)
	if p := trimmedOrNil(r.CreatorPhoneNumber); p != nil {
		digits := onlyDigits(*p)
		r.CreatorPhoneNumber = &digits
	} else {
		r.CreatorPhoneNumber = nil
	}
	if r.CreatorPhoneNumber == nil || *r.CreatorPhoneNumber == "" {
		r.CreatorPhoneNumber, r.CreatorPhoneCountryCode = nil, nil
	}
}

// validateInmate: what the consent step needs (also the check route). Pure.
func (r *AddManagedCreatorRequest) validateInmate() error {
	if validation.NormalizeInmateNumber(r.InmateNumber) == "" || r.InmateState == "" {
		return ErrMissingRequired
	}
	if len(r.InmateNumber) > 50 {
		return &invalidField{"inmateNumber"}
	}
	if len(r.InmateState) > 50 {
		return &invalidField{"inmateState"}
	}
	return nil
}

// Validate refuses a body that could not make a complete creator. Call after
// normalize. Pure.
func (r *AddManagedCreatorRequest) Validate() error {
	if err := r.validateInmate(); err != nil {
		return err
	}
	if r.CreatorUsername == "" || r.CreatorDisplayName == "" || r.CreatorPassword == "" {
		return ErrMissingRequired
	}
	if len(r.CreatorPassword) < minCreatorPasswordLength {
		return ErrMissingRequired
	}
	return r.validateOptional()
}

// validateOptional checks the shape of every field that is present. Pure.
func (r *AddManagedCreatorRequest) validateOptional() error {
	if r.CreatorUsername != "" && !creatorUsernameRe.MatchString(r.CreatorUsername) {
		return &invalidField{"creatorUsername"}
	}
	if len(r.CreatorDisplayName) > 100 {
		return &invalidField{"creatorDisplayName"}
	}
	if len(r.CreatorPassword) > maxCreatorPasswordLength {
		return &invalidField{"creatorPassword"}
	}
	if r.CreatorName != nil && len(*r.CreatorName) > 100 {
		return &invalidField{"creatorName"}
	}
	if r.Relationship != nil && len(*r.Relationship) > 50 {
		return &invalidField{"relationship"}
	}
	if r.CreatorEmail != nil && (len(*r.CreatorEmail) > 255 || !creatorEmailRe.MatchString(*r.CreatorEmail)) {
		return &invalidField{"creatorEmail"}
	}
	if r.CreatorPhoneNumber != nil {
		if n := len(*r.CreatorPhoneNumber); n < 4 || n > 15 {
			return &invalidField{"creatorPhoneNumber"}
		}
		if r.CreatorPhoneCountryCode == nil || !countryCodeRe.MatchString(*r.CreatorPhoneCountryCode) {
			return &invalidField{"creatorPhoneCountryCode"}
		}
	}
	if r.CreatorAvatar != nil && (len(*r.CreatorAvatar) > 500 || !avatarRe.MatchString(*r.CreatorAvatar)) {
		return &invalidField{"creatorAvatar"}
	}
	if !shortList(r.CreatorTypes) {
		return &invalidField{"creatorTypes"}
	}
	if !shortList(r.CreatorGenres) {
		return &invalidField{"creatorGenres"}
	}
	return nil
}

func shortList(items []string) bool {
	if len(items) > maxListItems {
		return false
	}
	for _, it := range items {
		if len(it) > 50 {
			return false
		}
	}
	return true
}

func trimmedOrNil(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	if t == "" {
		return nil
	}
	return &t
}

func onlyDigits(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// canAddManagedCreator: a standard account (it becomes a representative) or a
// representative adding another creator. Never a creator, managed or own, and
// never an account in deletion grace. nil when allowed. Pure.
func canAddManagedCreator(u *models.User) error {
	switch {
	case u == nil:
		return ErrAccountNotFound
	case u.IsDeactivated():
		return &cannotAddCreator{"deactivated"}
	case u.IsManagedAccount:
		return &cannotAddCreator{"managed"}
	case u.Role == models.RoleCreator:
		return &cannotAddCreator{"creator"}
	case u.Role == models.RoleListener || u.Role == models.RoleRepresentative:
		return nil
	default:
		return &cannotAddCreator{"role"}
	}
}

// representativeUpdates is what changes on the asking account's own row. A
// standard account becomes the representative and keeps its creator's details
// on its row, the way a representative's signup leaves them. A representative
// adding another creator keeps its row as it is (those fields describe its
// first creator). Pure.
func representativeUpdates(u *models.User, r *AddManagedCreatorRequest) map[string]interface{} {
	if u.Role != models.RoleListener {
		return nil
	}
	updates := map[string]interface{}{
		"role":                 string(models.RoleRepresentative),
		"inmate_number":        r.InmateNumber,
		"inmate_state":         r.InmateState,
		"consent_to_recording": r.ConsentToRecording,
	}
	if r.CreatorName != nil {
		updates["creator_name"] = *r.CreatorName
	}
	if r.Relationship != nil {
		updates["relationship"] = *r.Relationship
	}
	return updates
}

// sameRequestCreator decides what an existing creator for the same inmate
// number means for the asking account. Pure.
//   - Not this account's: the number is taken (ErrInmateNumberTaken).
//   - This account's, same username: this very request already went through
//     (double tap, or the answer was lost); a replay, not a second creator.
//   - This account's, another username: ErrCreatorAlreadyAdded.
func sameRequestCreator(existing *models.User, callerID uint64, username string) error {
	if existing.RepresentativeID == nil || *existing.RepresentativeID != callerID {
		return ErrInmateNumberTaken
	}
	if username != "" && existing.Username == username {
		return &creatorReplay{creator: existing}
	}
	return ErrCreatorAlreadyAdded
}

// checkNewCreator runs every check that does not need the creator to exist,
// against repo (the plain repository, or the one on the transaction). Fields
// left empty are not checked (the check route sends only the inmate). The
// inmate goes first so a replay wins over "username taken" by itself.
func checkNewCreator(repo *repositories.UserRepository, callerID uint64, r *AddManagedCreatorRequest) error {
	if normalized := validation.NormalizeInmateNumber(r.InmateNumber); normalized != "" {
		existing, err := repo.FindCreatorsByInmateNumber(normalized)
		if err != nil {
			return fmt.Errorf("check inmate number: %w", err)
		}
		if c := conflictingCreator(existing, r.InmateState, 0); c != nil {
			return sameRequestCreator(c, callerID, r.CreatorUsername)
		}
	}
	if r.CreatorUsername != "" {
		if existing, err := repo.FindByUsername(r.CreatorUsername); err != nil {
			return err
		} else if existing != nil {
			return ErrUsernameTaken
		}
	}
	if r.CreatorEmail != nil {
		if existing, err := repo.FindByEmail(*r.CreatorEmail); err != nil {
			return err
		} else if existing != nil {
			return ErrCreatorEmailTaken
		}
		if existing, err := repo.FindByCreatorEmail(*r.CreatorEmail); err != nil {
			return err
		} else if existing != nil {
			return ErrCreatorEmailTaken
		}
	}
	if r.CreatorPhoneNumber != nil {
		if existing, err := repo.FindByPhone(*r.CreatorPhoneCountryCode, *r.CreatorPhoneNumber); err != nil {
			return err
		} else if existing != nil {
			return ErrCreatorPhoneTaken
		}
	}
	return nil
}

// duplicateKeyErr maps a unique index the insert hit to the error the app
// understands. Pure.
func duplicateKeyErr(err error) error {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "idx_phone_unique"):
		return ErrCreatorPhoneTaken
	case strings.Contains(msg, "username"):
		return ErrUsernameTaken
	case strings.Contains(msg, "email"):
		// The synthetic login email is per representative and inmate number.
		return ErrCreatorAlreadyAdded
	case strings.Contains(msg, "duplicate key"):
		return ErrUsernameTaken
	}
	return nil
}

// AddManagedCreatorResult is CompleteResult plus whether this answer is the
// replay of a creator an earlier identical request already made.
type AddManagedCreatorResult struct {
	CompleteResult
	Replayed bool `json:"replayed"`
}

// loadCaller returns the asking account if it may add a creator.
func (s *SignupService) loadCaller(callerID uint64) (*models.User, error) {
	caller, err := s.userRepo.FindByID(callerID)
	if err != nil {
		return nil, fmt.Errorf("load caller: %w", err)
	}
	if err := canAddManagedCreator(caller); err != nil {
		return nil, err
	}
	return caller, nil
}

// CheckManagedCreator answers, before the last step, whether the asking
// account may add a creator with this inmate number (and the username, email
// or phone when sent). The consent step calls it so a taken number is known
// there, as in the signup, and not five screens later.
func (s *SignupService) CheckManagedCreator(ctx context.Context, callerID uint64, req *AddManagedCreatorRequest) error {
	req.normalize()
	if err := req.validateInmate(); err != nil {
		return err
	}
	if err := req.validateOptional(); err != nil {
		return err
	}
	if _, err := s.loadCaller(callerID); err != nil {
		return err
	}
	// Without a username there is nothing to replay: one of this account's
	// own creators on that number is "already added".
	err := checkNewCreator(s.userRepo, callerID, req)
	var replay *creatorReplay
	if errors.As(err, &replay) {
		return ErrCreatorAlreadyAdded
	}
	return err
}

// AddManagedCreator creates the managed creator of a signed in account and
// links it, in one transaction. Returns the same shape as Complete: the asking
// account (its role may have changed, so its tokens are issued again) and the
// creator with its own tokens for the account switcher. The same request
// twice makes one creator: the second answer is the first creator again.
func (s *SignupService) AddManagedCreator(
	ctx context.Context,
	callerID uint64,
	req *AddManagedCreatorRequest,
) (*AddManagedCreatorResult, error) {
	req.normalize()
	if err := req.Validate(); err != nil {
		return nil, err
	}
	caller, err := s.loadCaller(callerID)
	if err != nil {
		return nil, err
	}

	// Fast answer outside the transaction; the same checks run again under
	// the lock below.
	if err := checkNewCreator(s.userRepo, caller.ID, req); err != nil {
		var replay *creatorReplay
		if errors.As(err, &replay) {
			return s.addedCreatorResult(caller.ID, replay.creator, true)
		}
		return nil, err
	}

	hash, err := bcrypt.GenerateFromPassword([]byte(req.CreatorPassword), bcrypt.DefaultCost)
	if err != nil {
		return nil, fmt.Errorf("hash creator password: %w", err)
	}
	fields := &models.ManagedCreatorFields{
		Username:         req.CreatorUsername,
		DisplayName:      req.CreatorDisplayName,
		Email:            strVal(req.CreatorEmail),
		PhoneCountryCode: req.CreatorPhoneCountryCode,
		PhoneNumber:      req.CreatorPhoneNumber,
		Avatar:           req.CreatorAvatar,
		CreatorTypes:     req.CreatorTypes,
		CreatorGenres:    req.CreatorGenres,
	}
	lockKey := "managed_creator:" + validation.NormalizeInmateNumber(req.InmateNumber)
	creator, err := s.userRepo.AttachManagedCreator(
		caller.ID, representativeUpdates(caller, req), fields, string(hash),
		req.InmateNumber, req.InmateState, req.ConsentToRecording,
		lockKey,
		func(tx *repositories.UserRepository) error { return checkNewCreator(tx, caller.ID, req) },
	)
	if err != nil {
		var replay *creatorReplay
		if errors.As(err, &replay) {
			return s.addedCreatorResult(caller.ID, replay.creator, true)
		}
		var known error
		for _, sentinel := range []error{ErrInmateNumberTaken, ErrCreatorAlreadyAdded, ErrUsernameTaken, ErrCreatorEmailTaken, ErrCreatorPhoneTaken} {
			if errors.Is(err, sentinel) {
				known = sentinel
				break
			}
		}
		if known == nil {
			known = duplicateKeyErr(err)
		}
		if known != nil {
			return nil, known
		}
		return nil, err
	}

	log.Printf("[MANAGED_CREATOR] account %d added creator %d (role before %s)", caller.ID, creator.ID, caller.Role)
	// Welcome, auto follow and the free plan for the creator, as after a signup.
	go s.publishUserCreated(creator, "en")
	// The asking account may have changed role: social-service drops its copy.
	go s.publishUserUpdated(caller.ID)
	return s.addedCreatorResult(caller.ID, creator, false)
}

// addedCreatorResult reloads the asking account and issues fresh tokens for it
// and for the creator.
func (s *SignupService) addedCreatorResult(callerID uint64, creator *models.User, replayed bool) (*AddManagedCreatorResult, error) {
	if replayed {
		log.Printf("[MANAGED_CREATOR] account %d repeated the request for creator %d, answered with it", callerID, creator.ID)
	}
	updated, err := s.userRepo.FindByID(callerID)
	if err != nil || updated == nil {
		return nil, fmt.Errorf("reload caller: %w", err)
	}
	tokens, err := s.jwtMgr.GenerateTokenPair(updated)
	if err != nil {
		return nil, fmt.Errorf("generate tokens: %w", err)
	}
	creatorTokens, err := s.jwtMgr.GenerateTokenPair(creator)
	if err != nil {
		return nil, fmt.Errorf("generate creator tokens: %w", err)
	}
	return &AddManagedCreatorResult{
		CompleteResult: CompleteResult{
			User:   updated.ToProfile(),
			Tokens: tokens,
			LinkedAccount: &models.LinkedAccountPayload{
				User:   creator.ToProfile(),
				Tokens: creatorTokens,
			},
		},
		Replayed: replayed,
	}, nil
}

func (s *SignupService) publishUserUpdated(userID uint64) {
	idStr := strconv.FormatUint(userID, 10)
	if err := s.producer.Publish(context.Background(), "user.updated", idStr, map[string]interface{}{"id": idStr}); err != nil {
		log.Printf("[MANAGED_CREATOR] Failed to publish user.updated: %v", err)
	}
}
