package handlers

import (
	"errors"
	"log"
	"strconv"

	"github.com/atto-sound/user-service/internal/middleware"
	"github.com/atto-sound/user-service/internal/models"
	"github.com/atto-sound/user-service/internal/services"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
)

// SignupHandler exposes the in-progress signup state machine as HTTP endpoints.
// All draft-mutating endpoints require a signup_pending scoped JWT bound to
// the same session ID the client is targeting.
type SignupHandler struct {
	svc *services.SignupService
}

func NewSignupHandler(svc *services.SignupService) *SignupHandler {
	return &SignupHandler{svc: svc}
}

// ── DTOs ────────────────────────────────────────────────────────────────────

type startSignupRequest struct {
	Identifier     string `json:"identifier" validate:"required"`
	IdentifierType string `json:"identifierType" validate:"required,oneof=email phone"`
	Locale         string `json:"locale,omitempty"`
	DeviceID       string `json:"deviceId,omitempty"`
}

type signupVerifyOTPRequest struct {
	Code string `json:"code" validate:"required,len=6"`
	// Draft is optional — when present, the server merges these fields into
	// the session draft BEFORE verifying the OTP code. Used by the client
	// to ship name/dob/password atomically with the OTP verification so a
	// lost response (network blip after the server already verified) doesn't
	// leave the server with a verified session but no user data, which
	// previously made the signup unrecoverable. See `VerifyOTP` in
	// signup_service.go for the idempotency contract.
	Draft *models.SignupDraft `json:"draft,omitempty"`
}

type sessionView struct {
	ID                 string             `json:"id"`
	Identifier         string             `json:"identifier"`
	IdentifierType     string             `json:"identifierType"`
	IdentifierVerified bool               `json:"identifierVerified"`
	Status             string             `json:"status"`
	Draft              publicDraft        `json:"draft"`
	CompletedSteps     []string           `json:"completedSteps"`
	NextStep           string             `json:"nextStep"`
	ExpiresAt          string             `json:"expiresAt"`
}

// publicDraft is the client-visible draft — the password hash and creator
// password hash are intentionally omitted from responses.
type publicDraft struct {
	DisplayName             *string  `json:"displayName,omitempty"`
	Username                *string  `json:"username,omitempty"`
	DateOfBirth             *string  `json:"dateOfBirth,omitempty"`
	HasPassword             bool     `json:"hasPassword"`
	PhoneCountryCode        *string  `json:"phoneCountryCode,omitempty"`
	PhoneNumber             *string  `json:"phoneNumber,omitempty"`
	Email                   *string  `json:"email,omitempty"`
	Role                    *string  `json:"role,omitempty"`
	Avatar                  *string  `json:"avatar,omitempty"`
	InmateNumber            *string  `json:"inmateNumber,omitempty"`
	CreatorName             *string  `json:"creatorName,omitempty"`
	InmateState             *string  `json:"inmateState,omitempty"`
	Relationship            *string  `json:"relationship,omitempty"`
	ConsentToRecording      *bool    `json:"consentToRecording,omitempty"`
	SelectedPlan            *string  `json:"selectedPlan,omitempty"`
	BridgeNumber            *string  `json:"bridgeNumber,omitempty"`
	CreatorEmail            *string  `json:"creatorEmail,omitempty"`
	HasCreatorPassword      bool     `json:"hasCreatorPassword"`
	CreatorUsername         *string  `json:"creatorUsername,omitempty"`
	CreatorDisplayName      *string  `json:"creatorDisplayName,omitempty"`
	CreatorPhoneCountryCode *string  `json:"creatorPhoneCountryCode,omitempty"`
	CreatorPhoneNumber      *string  `json:"creatorPhoneNumber,omitempty"`
	CreatorAvatar           *string  `json:"creatorAvatar,omitempty"`
	CreatorTypes            []string `json:"creatorTypes,omitempty"`
	CreatorGenres           []string `json:"creatorGenres,omitempty"`
}

func toSessionView(s *models.SignupSession, nextStep string) sessionView {
	d := s.Draft
	return sessionView{
		ID:                 s.ID.String(),
		Identifier:         s.Identifier,
		IdentifierType:     string(s.IdentifierType),
		IdentifierVerified: s.IdentifierVerified,
		Status:             string(s.Status),
		Draft: publicDraft{
			DisplayName:             d.DisplayName,
			Username:                d.Username,
			DateOfBirth:             d.DateOfBirth,
			HasPassword:             d.PasswordHash != nil && *d.PasswordHash != "",
			PhoneCountryCode:        d.PhoneCountryCode,
			PhoneNumber:             d.PhoneNumber,
			Email:                   d.Email,
			Role:                    d.Role,
			Avatar:                  d.Avatar,
			InmateNumber:            d.InmateNumber,
			CreatorName:             d.CreatorName,
			InmateState:             d.InmateState,
			Relationship:            d.Relationship,
			ConsentToRecording:      d.ConsentToRecording,
			SelectedPlan:            d.SelectedPlan,
			BridgeNumber:            d.BridgeNumber,
			CreatorEmail:            d.CreatorEmail,
			HasCreatorPassword:      d.CreatorPasswordHash != nil && *d.CreatorPasswordHash != "",
			CreatorUsername:         d.CreatorUsername,
			CreatorDisplayName:      d.CreatorDisplayName,
			CreatorPhoneCountryCode: d.CreatorPhoneCountryCode,
			CreatorPhoneNumber:      d.CreatorPhoneNumber,
			CreatorAvatar:           d.CreatorAvatar,
			CreatorTypes:            d.CreatorTypes,
			CreatorGenres:           d.CreatorGenres,
		},
		CompletedSteps: []string(s.CompletedSteps),
		NextStep:       nextStep,
		ExpiresAt:      s.ExpiresAt.UTC().Format("2006-01-02T15:04:05Z"),
	}
}

// ── handlers ────────────────────────────────────────────────────────────────

// Start handles POST /signup/sessions.
// Public — no token required (this is the entry point).
func (h *SignupHandler) Start(c *fiber.Ctx) error {
	var req startSignupRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(models.APIResponse{Success: false, Error: "invalid request body"})
	}
	if req.Identifier == "" || req.IdentifierType == "" {
		return c.Status(fiber.StatusBadRequest).JSON(models.APIResponse{Success: false, Error: "identifier and identifierType are required"})
	}

	idType := models.IdentifierType(req.IdentifierType)
	result, err := h.svc.Start(c.Context(), req.Identifier, idType, req.Locale, c.IP(), req.DeviceID)
	if err != nil {
		return mapSignupErr(c, err)
	}
	return c.Status(fiber.StatusCreated).JSON(models.APIResponse{Success: true, Data: result})
}

// VerifyOTP handles POST /signup/sessions/:id/verify-otp.
// Public — the session ID is the credential here, paired with the OTP code.
//
// Accepts an optional `draft` in the request body so the client can flush
// name/dob/password atomically with the verification. Mirrors the
// Patch handler's raw-password mapping (`password` -> `PasswordHash`,
// `creatorPassword` -> `CreatorPasswordHash`) so the service can bcrypt
// them server-side.
func (h *SignupHandler) VerifyOTP(c *fiber.Ctx) error {
	id, err := uuid.Parse(c.Params("id"))
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(models.APIResponse{Success: false, Error: "invalid session id"})
	}
	var req signupVerifyOTPRequest
	if err := c.BodyParser(&req); err != nil || req.Code == "" {
		return c.Status(fiber.StatusBadRequest).JSON(models.APIResponse{Success: false, Error: "code is required"})
	}
	// Raw password fields aren't on the SignupDraft struct (it stores
	// `password_hash`), so map them out of the JSON body the same way
	// Patch does. Keeps the wire contract stable across both endpoints.
	if req.Draft != nil {
		var rawBody struct {
			Draft struct {
				Password        *string `json:"password,omitempty"`
				CreatorPassword *string `json:"creatorPassword,omitempty"`
			} `json:"draft"`
		}
		_ = c.BodyParser(&rawBody)
		if rawBody.Draft.Password != nil {
			req.Draft.PasswordHash = rawBody.Draft.Password
		}
		if rawBody.Draft.CreatorPassword != nil {
			req.Draft.CreatorPasswordHash = rawBody.Draft.CreatorPassword
		}
	}
	result, err := h.svc.VerifyOTP(c.Context(), id, req.Code, req.Draft)
	if err != nil {
		return mapSignupErr(c, err)
	}
	return c.JSON(models.APIResponse{Success: true, Data: fiber.Map{
		"sessionId": result.SessionID,
		"token":     result.Token,
		"expiresIn": result.ExpiresIn,
		"nextStep":  result.NextStep,
		"session":   toSessionView(result.DraftRecord, result.NextStep),
	}})
}

// Me handles GET /signup/sessions/me.
// Requires signup_pending scope. Returns the session bound to the token.
func (h *SignupHandler) Me(c *fiber.Ctx) error {
	sessionID, err := sessionIDFromClaims(c)
	if err != nil {
		return err
	}
	session, nextStep, err := h.svc.Get(c.Context(), sessionID)
	if err != nil {
		return mapSignupErr(c, err)
	}
	return c.JSON(models.APIResponse{Success: true, Data: toSessionView(session, nextStep)})
}

// Patch handles PATCH /signup/sessions/me with {draft: SignupDraft}.
// Server merges the patch and recomputes nextStep.
func (h *SignupHandler) Patch(c *fiber.Ctx) error {
	sessionID, err := sessionIDFromClaims(c)
	if err != nil {
		return err
	}
	var body struct {
		Draft models.SignupDraft `json:"draft"`
	}
	if err := c.BodyParser(&body); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(models.APIResponse{Success: false, Error: "invalid request body"})
	}
	// Map raw password from body so the service hashes it server-side.
	// The client sends `password` (plain) which we forward via PasswordHash;
	// the service detects raw vs hashed and bcrypts as needed.
	var rawBody struct {
		Draft struct {
			Password        *string `json:"password,omitempty"`
			CreatorPassword *string `json:"creatorPassword,omitempty"`
		} `json:"draft"`
	}
	_ = c.BodyParser(&rawBody)
	if rawBody.Draft.Password != nil {
		body.Draft.PasswordHash = rawBody.Draft.Password
	}
	if rawBody.Draft.CreatorPassword != nil {
		body.Draft.CreatorPasswordHash = rawBody.Draft.CreatorPassword
	}

	session, nextStep, err := h.svc.PatchDraft(c.Context(), sessionID, &body.Draft)
	if err != nil {
		return mapSignupErr(c, err)
	}
	return c.JSON(models.APIResponse{Success: true, Data: toSessionView(session, nextStep)})
}

// Complete handles POST /signup/sessions/me/complete.
// Promotes the session to a real users row and returns full-scope tokens.
func (h *SignupHandler) Complete(c *fiber.Ctx) error {
	sessionID, err := sessionIDFromClaims(c)
	if err != nil {
		return err
	}
	result, err := h.svc.Complete(c.Context(), sessionID)
	if err != nil {
		return mapSignupErr(c, err)
	}
	return c.JSON(models.APIResponse{Success: true, Data: result})
}

// Abandon handles DELETE /signup/sessions/me. The client calls this on "exit
// signup" so the identifier is freed immediately instead of waiting for TTL.
func (h *SignupHandler) Abandon(c *fiber.Ctx) error {
	sessionID, err := sessionIDFromClaims(c)
	if err != nil {
		return err
	}
	if err := h.svc.Abandon(c.Context(), sessionID); err != nil {
		return mapSignupErr(c, err)
	}
	return c.SendStatus(fiber.StatusNoContent)
}

// AddManagedCreator handles POST /users/me/managed-creator (full session
// token). A signed in standard account adds the creator it represents; see
// services/managed_creator.go for why this is not a signup step. 201 with the
// new creator, 200 when the same request already made it (replayed: true).
func (h *SignupHandler) AddManagedCreator(c *fiber.Ctx) error {
	callerID, ok := callerIDFromClaims(c)
	if !ok {
		return c.Status(fiber.StatusUnauthorized).JSON(models.APIResponse{Success: false, Error: "unauthorized"})
	}
	var req services.AddManagedCreatorRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(models.APIResponse{Success: false, Error: "invalid request body"})
	}
	result, err := h.svc.AddManagedCreator(c.Context(), callerID, &req)
	if err != nil {
		return mapManagedCreatorErr(c, callerID, err)
	}
	status := fiber.StatusCreated
	if result.Replayed {
		status = fiber.StatusOK
	}
	return c.Status(status).JSON(models.APIResponse{Success: true, Data: result})
}

// CheckManagedCreator handles POST /users/me/managed-creator/check: the same
// body, only the inmate number and state required. 200 when the account may
// add that creator, else the same errors as AddManagedCreator.
func (h *SignupHandler) CheckManagedCreator(c *fiber.Ctx) error {
	callerID, ok := callerIDFromClaims(c)
	if !ok {
		return c.Status(fiber.StatusUnauthorized).JSON(models.APIResponse{Success: false, Error: "unauthorized"})
	}
	var req services.AddManagedCreatorRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(models.APIResponse{Success: false, Error: "invalid request body"})
	}
	if err := h.svc.CheckManagedCreator(c.Context(), callerID, &req); err != nil {
		return mapManagedCreatorErr(c, callerID, err)
	}
	return c.Status(fiber.StatusOK).JSON(models.APIResponse{Success: true})
}

func callerIDFromClaims(c *fiber.Ctx) (uint64, bool) {
	claims, ok := c.Locals("claims").(*middleware.JWTClaims)
	if !ok || claims == nil {
		return 0, false
	}
	id, err := strconv.ParseUint(claims.UserID, 10, 64)
	return id, err == nil
}

// mapManagedCreatorErr answers every refusal with a stable code the app keys
// its message on. The texts never carry what the person typed.
func mapManagedCreatorErr(c *fiber.Ctx, callerID uint64, err error) error {
	respond := func(status int, code string) error {
		log.Printf("[MANAGED_CREATOR] account %d refused %d %s", callerID, status, code)
		return c.Status(status).JSON(models.APIResponse{Success: false, Error: err.Error(), Code: code})
	}
	switch {
	case errors.Is(err, services.ErrCannotAddCreator):
		return respond(fiber.StatusForbidden, services.CannotAddCreatorCode)
	case errors.Is(err, services.ErrAccountNotFound):
		return respond(fiber.StatusNotFound, "ACCOUNT_NOT_FOUND")
	case errors.Is(err, services.ErrInmateNumberTaken):
		return respond(fiber.StatusConflict, services.InmateNumberTakenCode)
	case errors.Is(err, services.ErrCreatorAlreadyAdded):
		return respond(fiber.StatusConflict, services.CreatorAlreadyAddedCode)
	case errors.Is(err, services.ErrUsernameTaken):
		return respond(fiber.StatusConflict, services.UsernameTakenCode)
	case errors.Is(err, services.ErrCreatorEmailTaken):
		return respond(fiber.StatusConflict, services.CreatorEmailTakenCode)
	case errors.Is(err, services.ErrCreatorPhoneTaken):
		return respond(fiber.StatusConflict, services.CreatorPhoneTakenCode)
	case errors.Is(err, services.ErrInvalidField):
		return respond(fiber.StatusBadRequest, services.InvalidFieldCode)
	case errors.Is(err, services.ErrMissingRequired):
		return respond(fiber.StatusBadRequest, services.MissingRequiredCode)
	}
	log.Printf("[MANAGED_CREATOR] account %d failed: %v", callerID, err)
	return c.Status(fiber.StatusInternalServerError).JSON(models.APIResponse{Success: false, Error: "could not add the creator, try again"})
}

// ── helpers ─────────────────────────────────────────────────────────────────

// sessionIDFromClaims pulls the UUID out of the signup_pending claim's subject.
// Returns a Fiber error response (already sent) if the token is malformed.
func sessionIDFromClaims(c *fiber.Ctx) (uuid.UUID, error) {
	claims, ok := c.Locals("claims").(*middleware.JWTClaims)
	if !ok || claims == nil {
		return uuid.Nil, c.Status(fiber.StatusUnauthorized).JSON(models.APIResponse{Success: false, Error: "missing claims"})
	}
	idStr := middleware.SignupSessionID(claims)
	if idStr == "" {
		return uuid.Nil, c.Status(fiber.StatusForbidden).JSON(models.APIResponse{Success: false, Error: "token is not a signup token"})
	}
	id, err := uuid.Parse(idStr)
	if err != nil {
		return uuid.Nil, c.Status(fiber.StatusForbidden).JSON(models.APIResponse{Success: false, Error: "malformed session id in token"})
	}
	return id, nil
}

// mapSignupErr maps service-layer sentinel errors to HTTP statuses.
func mapSignupErr(c *fiber.Ctx, err error) error {
	// The OTP service refusing the person (wrong code, too many attempts, too
	// many codes asked for) answers with its own status and words.
	if status, ok := services.OTPRefusal(err); ok {
		return c.Status(status).JSON(models.APIResponse{Success: false, Error: err.Error()})
	}
	switch {
	case errors.Is(err, services.ErrInmateNumberTaken):
		return c.Status(fiber.StatusConflict).JSON(models.APIResponse{Success: false, Error: err.Error(), Code: services.InmateNumberTakenCode})
	case errors.Is(err, services.ErrSignupSessionNotFound):
		return c.Status(fiber.StatusNotFound).JSON(models.APIResponse{Success: false, Error: err.Error()})
	case errors.Is(err, services.ErrSignupSessionExpired):
		return c.Status(fiber.StatusGone).JSON(models.APIResponse{Success: false, Error: err.Error()})
	case errors.Is(err, services.ErrSignupAlreadyExists), errors.Is(err, services.ErrUsernameTaken), errors.Is(err, services.ErrPhoneAlreadyRegistered):
		return c.Status(fiber.StatusConflict).JSON(models.APIResponse{Success: false, Error: err.Error()})
	case errors.Is(err, services.ErrInvalidOTP):
		return c.Status(fiber.StatusUnauthorized).JSON(models.APIResponse{Success: false, Error: err.Error()})
	case errors.Is(err, services.ErrOTPUnavailable):
		return c.Status(fiber.StatusServiceUnavailable).JSON(models.APIResponse{Success: false, Error: err.Error()})
	case errors.Is(err, services.ErrOTPNotVerified), errors.Is(err, services.ErrMissingRequired):
		return c.Status(fiber.StatusBadRequest).JSON(models.APIResponse{Success: false, Error: err.Error()})
	default:
		return c.Status(fiber.StatusInternalServerError).JSON(models.APIResponse{Success: false, Error: err.Error()})
	}
}
