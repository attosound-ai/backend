package services

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/atto-sound/user-service/internal/models"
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

// ErrCannotAddCreator: the account asking is itself a managed creator, an
// own creator, or on its way out (deletion grace).
var ErrCannotAddCreator = errors.New("this account cannot add a creator")

// ErrAccountNotFound: the token's subject has no row (deleted meanwhile).
var ErrAccountNotFound = errors.New("account not found")

// minCreatorPasswordLength matches ManagedCreatorFields (validate min=8).
const minCreatorPasswordLength = 8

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

// Validate refuses a body that could not make a complete creator. Pure.
func (r *AddManagedCreatorRequest) Validate() error {
	if validation.NormalizeInmateNumber(r.InmateNumber) == "" ||
		strings.TrimSpace(r.InmateState) == "" ||
		strings.TrimSpace(r.CreatorUsername) == "" ||
		strings.TrimSpace(r.CreatorDisplayName) == "" ||
		len(r.CreatorPassword) < minCreatorPasswordLength {
		return ErrMissingRequired
	}
	return nil
}

// canAddManagedCreator: a standard account (it becomes a representative) or a
// representative adding another creator. Never a creator, managed or own, and
// never an account in deletion grace. Pure.
func canAddManagedCreator(u *models.User) bool {
	if u == nil || u.IsManagedAccount || u.IsDeactivated() {
		return false
	}
	return u.Role == models.RoleListener || u.Role == models.RoleRepresentative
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
		"inmate_number":        strings.TrimSpace(r.InmateNumber),
		"inmate_state":         strings.TrimSpace(r.InmateState),
		"consent_to_recording": r.ConsentToRecording,
	}
	if r.CreatorName != nil && strings.TrimSpace(*r.CreatorName) != "" {
		updates["creator_name"] = strings.TrimSpace(*r.CreatorName)
	}
	if r.Relationship != nil && strings.TrimSpace(*r.Relationship) != "" {
		updates["relationship"] = strings.TrimSpace(*r.Relationship)
	}
	return updates
}

// AddManagedCreator creates the managed creator of a signed in account and
// links it, in one transaction. Returns the same shape as Complete: the asking
// account (its role may have changed, so its tokens are issued again) and the
// creator with its own tokens for the account switcher.
func (s *SignupService) AddManagedCreator(
	ctx context.Context,
	callerID uint64,
	req *AddManagedCreatorRequest,
) (*CompleteResult, error) {
	if err := req.Validate(); err != nil {
		return nil, err
	}
	caller, err := s.userRepo.FindByID(callerID)
	if err != nil {
		return nil, fmt.Errorf("load caller: %w", err)
	}
	if caller == nil {
		return nil, ErrAccountNotFound
	}
	if !canAddManagedCreator(caller) {
		return nil, ErrCannotAddCreator
	}

	username := strings.ToLower(strings.TrimSpace(req.CreatorUsername))
	if existing, err := s.userRepo.FindByUsername(username); err != nil {
		return nil, err
	} else if existing != nil {
		return nil, ErrUsernameTaken
	}
	inmateNumber := strings.TrimSpace(req.InmateNumber)
	inmateState := strings.TrimSpace(req.InmateState)
	if err := ensureInmateNumberFree(s.userRepo.FindCreatorsByInmateNumber, inmateNumber, inmateState); err != nil {
		return nil, err
	}

	hash, err := bcrypt.GenerateFromPassword([]byte(req.CreatorPassword), bcrypt.DefaultCost)
	if err != nil {
		return nil, fmt.Errorf("hash creator password: %w", err)
	}
	fields := &models.ManagedCreatorFields{
		Username:         username,
		DisplayName:      strings.TrimSpace(req.CreatorDisplayName),
		Email:            strVal(req.CreatorEmail),
		PhoneCountryCode: req.CreatorPhoneCountryCode,
		PhoneNumber:      req.CreatorPhoneNumber,
		Avatar:           req.CreatorAvatar,
		CreatorTypes:     req.CreatorTypes,
		CreatorGenres:    req.CreatorGenres,
	}
	creator, err := s.userRepo.AttachManagedCreator(
		caller.ID, representativeUpdates(caller, req), fields, string(hash),
		inmateNumber, inmateState, req.ConsentToRecording,
	)
	if err != nil {
		if strings.Contains(err.Error(), "users_username") || strings.Contains(err.Error(), "duplicate key") {
			return nil, ErrUsernameTaken
		}
		return nil, err
	}

	updated, err := s.userRepo.FindByID(caller.ID)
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
	// Welcome and auto follow for the creator, as after a signup.
	go s.publishUserCreated(creator, "en")

	return &CompleteResult{
		User:   updated.ToProfile(),
		Tokens: tokens,
		LinkedAccount: &models.LinkedAccountPayload{
			User:   creator.ToProfile(),
			Tokens: creatorTokens,
		},
	}, nil
}
