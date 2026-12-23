package repositories

import (
	"errors"
	"fmt"
	"math/rand"
	"regexp"
	"strings"
	"time"

	"github.com/atto-sound/user-service/internal/models"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var nonDigitRe = regexp.MustCompile(`[^0-9]`)

// digitsOnly strips all non-digit characters from a phone number string.
func digitsOnly(s string) string {
	return nonDigitRe.ReplaceAllString(s, "")
}

// UserRepository handles all database operations for users.
type UserRepository struct {
	db *gorm.DB
}

// NewUserRepository creates a new UserRepository.
func NewUserRepository(db *gorm.DB) *UserRepository {
	return &UserRepository{db: db}
}

// CreateUser inserts a new User into the database.
func (r *UserRepository) CreateUser(user *models.User) error {
	return r.db.Create(user).Error
}

// CreateCredentials inserts new UserCredentials into the database.
func (r *UserRepository) CreateCredentials(creds *models.UserCredentials) error {
	return r.db.Create(creds).Error
}

// FindByID retrieves a user by their ID.
func (r *UserRepository) FindByID(id uint64) (*models.User, error) {
	var user models.User
	err := r.db.Where("id = ?", id).First(&user).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return &user, nil
}

// FindByEmail retrieves a user by their email address.
func (r *UserRepository) FindByEmail(email string) (*models.User, error) {
	var user models.User
	err := r.db.Where("email = ?", email).First(&user).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return &user, nil
}

// FindByPhone retrieves a user by their phone country code and number.
func (r *UserRepository) FindByPhone(countryCode, number string) (*models.User, error) {
	var user models.User
	err := r.db.Where("phone_country_code = ? AND REGEXP_REPLACE(phone_number, '[^0-9]', '', 'g') = ?", countryCode, digitsOnly(number)).First(&user).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return &user, nil
}

// FindByFullPhone retrieves a user by their full E.164 phone (country code + number concatenated).
func (r *UserRepository) FindByFullPhone(fullPhone string) (*models.User, error) {
	var user models.User
	normalized := digitsOnly(fullPhone)
	err := r.db.Where("REGEXP_REPLACE(CONCAT(COALESCE(phone_country_code, ''), COALESCE(phone_number, '')), '[^0-9]', '', 'g') = ?", normalized).First(&user).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return &user, nil
}

// FindByPhoneNumber retrieves a user by their phone number (without country code).
func (r *UserRepository) FindByPhoneNumber(number string) (*models.User, error) {
	var user models.User
	err := r.db.Where("REGEXP_REPLACE(phone_number, '[^0-9]', '', 'g') = ?", digitsOnly(number)).First(&user).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return &user, nil
}

// FindByUsername retrieves a user by their username.
func (r *UserRepository) FindByUsername(username string) (*models.User, error) {
	var user models.User
	err := r.db.Where("username = ?", username).First(&user).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return &user, nil
}

// FindCreatorsByInmateNumber returns the creators (live, not soft deleted)
// whose inmate number normalizes to normalized, the output of
// validation.NormalizeInmateNumber. Only creators count: a representative
// keeps its creator's number on its own row, and that is the same person, not
// a second account. The state is left to the caller (validation.SameInmateState).
//
// The SQL repeats NormalizeInmateNumber: upper case, keep only A to Z and 0 to
// 9, drop leading zeros.
func (r *UserRepository) FindCreatorsByInmateNumber(normalized string) ([]models.User, error) {
	if normalized == "" {
		return nil, nil
	}
	var users []models.User
	err := r.db.
		Where("role = ?", models.RoleCreator).
		Where("inmate_number IS NOT NULL").
		Where("ltrim(regexp_replace(upper(inmate_number), '[^A-Z0-9]', '', 'g'), '0') = ?", normalized).
		Order("id").
		Find(&users).Error
	return users, err
}

// FindCredentialsByUserID retrieves credentials for a given user ID.
func (r *UserRepository) FindCredentialsByUserID(userID uint64) (*models.UserCredentials, error) {
	var creds models.UserCredentials
	err := r.db.Where("user_id = ?", userID).First(&creds).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return &creds, nil
}

// FindByIDs retrieves multiple users by their IDs.
func (r *UserRepository) FindByIDs(ids []uint64) ([]models.User, error) {
	var users []models.User
	if len(ids) == 0 {
		return users, nil
	}
	err := r.db.Where("id IN ? AND deactivated_at IS NULL", ids).Find(&users).Error
	return users, err
}

// FindByIDsIncludingDeactivated es FindByIDs sin ocultar las cuentas en
// gracia: solo para el barrido y el operador.
func (r *UserRepository) FindByIDsIncludingDeactivated(ids []uint64) ([]models.User, error) {
	var users []models.User
	if len(ids) == 0 {
		return users, nil
	}
	err := r.db.Where("id IN ?", ids).Find(&users).Error
	return users, err
}

// SearchLimit is the most rows one search answers (Nov 12 2026).
const SearchLimit = 20

// escapeLike makes % _ and \ literal inside an ILIKE pattern. Before Nov 12
// 2026 the query went in raw, so q=_ (any one character) or q=% matched every
// account and the directory could be copied page by page.
func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// SearchUsers searches for users by username or display name with ILIKE.
//
// Never by email or phone: the route is open without a session and answers
// with usernames, so matching those columns told anyone which account owns an
// email or a phone, a few letters at a time ("@empresa.com", "860555"). It did
// until Nov 12 2026.
//
// The query is matched literally (wildcards escaped) and at most SearchLimit
// rows come back. The exact username comes first, then names starting with
// the query, so a lookup by exact name (mentions, the official account) finds
// it even when many names contain the query.
func (r *UserRepository) SearchUsers(query string, limit int) ([]models.User, error) {
	var users []models.User
	if limit <= 0 || limit > SearchLimit {
		limit = SearchLimit
	}
	lit := escapeLike(query)
	pattern := "%" + lit + "%"
	err := r.db.Where("deactivated_at IS NULL").
		Where(`username ILIKE ? ESCAPE '\' OR display_name ILIKE ? ESCAPE '\'`, pattern, pattern).
		Order(clause.OrderBy{Expression: clause.Expr{
			SQL:                `LOWER(username) = LOWER(?) DESC, username ILIKE ? ESCAPE '\' DESC, username ASC`,
			Vars:               []interface{}{query, lit + "%"},
			WithoutParentheses: true,
		}}).
		Limit(limit).
		Find(&users).Error
	return users, err
}

// FindByUsernameInsensitive returns the one account whose username equals the
// given one ignoring case, or nil. What /users/search answers without a
// session: an exact name, never a list.
func (r *UserRepository) FindByUsernameInsensitive(username string) (*models.User, error) {
	var user models.User
	err := r.db.Where("LOWER(username) = LOWER(?)", username).Limit(1).Find(&user).Error
	if err != nil {
		return nil, err
	}
	if user.ID == 0 {
		return nil, nil
	}
	return &user, nil
}

// DiscoverUsers returns up to limit registered users excluding the given ID.
func (r *UserRepository) DiscoverUsers(excludeID uint64, limit int) ([]models.User, error) {
	var users []models.User
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	err := r.db.Where("id != ? AND deactivated_at IS NULL", excludeID).
		Limit(limit).
		Order("RANDOM()").
		Find(&users).Error
	return users, err
}

// UpdateUser updates an existing user record.
func (r *UserRepository) UpdateUser(user *models.User) error {
	return r.db.Save(user).Error
}

// UpdateUserFields updates only the specified columns on a user record.
func (r *UserRepository) UpdateUserFields(id uint64, updates map[string]interface{}) error {
	return r.db.Model(&models.User{}).Where("id = ?", id).Updates(updates).Error
}

// UpdateCredentialsPassword updates only the password_hash for a given user.
func (r *UserRepository) UpdateCredentialsPassword(userID uint64, passwordHash string) error {
	return r.db.Model(&models.UserCredentials{}).
		Where("user_id = ?", userID).
		Update("password_hash", passwordHash).Error
}

// ResetPasswordAndCloseSessions stores the new password and, in the same
// transaction, closes every session of the account issued up to cutoff
// (users.sessions_valid_after only moves forward) and revokes its remembered
// devices. Nov 12 2026, approved by David: a reset signs the account out of
// every phone.
func (r *UserRepository) ResetPasswordAndCloseSessions(userID uint64, passwordHash string, cutoff time.Time) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		res := tx.Model(&models.UserCredentials{}).Where("user_id = ?", userID).
			Update("password_hash", passwordHash)
		if res.Error != nil {
			return fmt.Errorf("update password: %w", res.Error)
		}
		if res.RowsAffected != 1 {
			return fmt.Errorf("update password: no credentials for user %d", userID)
		}
		if err := tx.Model(&models.User{}).
			Where("id = ? AND (sessions_valid_after IS NULL OR sessions_valid_after < ?)", userID, cutoff).
			Update("sessions_valid_after", cutoff).Error; err != nil {
			return fmt.Errorf("close sessions: %w", err)
		}
		if err := tx.Model(&models.DeviceKey{}).Where("user_id = ? AND revoked_at IS NULL", userID).
			Updates(map[string]interface{}{
				"revoked_at":           time.Now().UTC(),
				"revoked_reason":       models.DeviceKeyRevokedPassword,
				"challenge_hash":       "",
				"challenge_expires_at": nil,
			}).Error; err != nil {
			return fmt.Errorf("revoke device_keys: %w", err)
		}
		return nil
	})
}

// UpdateCredentials2FA updates the 2FA fields on UserCredentials.
func (r *UserRepository) UpdateCredentials2FA(userID uint64, enabled bool, method string) error {
	return r.db.Model(&models.UserCredentials{}).
		Where("user_id = ?", userID).
		Updates(map[string]interface{}{
			"two_factor_enabled": enabled,
			"two_factor_method":  method,
		}).Error
}

// slugifyCreatorName converts a creator name to a lowercase alphanumeric slug (max 20 chars).
func slugifyCreatorName(name string) string {
	re := regexp.MustCompile(`[^a-z0-9]+`)
	slug := re.ReplaceAllString(strings.ToLower(name), "_")
	slug = strings.Trim(slug, "_")
	if len(slug) > 20 {
		slug = slug[:20]
	}
	if slug == "" {
		slug = "creator"
	}
	return slug
}

// buildManagedCreator assembles (but does NOT persist) a managed creator model
// linked to representative repID. Pure: no DB access, so it is safe to call
// inside a transaction once the representative's ID is known.
//
// The unique login `email` is ALWAYS a synthesized, collision-proof address.
// Managed creators authenticate through the representative (account switch),
// never a real inbox, so any entered "creator email" — which for a family rep
// is usually the rep's OWN address for an inmate with no inbox — is kept only as
// non-unique contact metadata (CreatorEmail). Using it as the unique `email`
// collided with the rep on idx_users_email and silently orphaned the rep
// (Sep 2026 incident).
func buildManagedCreator(
	repID uint64,
	creatorFields *models.ManagedCreatorFields,
	inmateNumber, inmateState string,
	consentToRecording bool,
) *models.User {
	var username, displayName string
	var phoneCountryCode, phoneNumber, avatar, contactEmail *string
	var creatorTypes, creatorGenres []string

	if creatorFields != nil {
		username = strings.ToLower(creatorFields.Username)
		displayName = creatorFields.DisplayName
		phoneCountryCode = creatorFields.PhoneCountryCode
		phoneNumber = creatorFields.PhoneNumber
		avatar = creatorFields.Avatar
		creatorTypes = creatorFields.CreatorTypes
		creatorGenres = creatorFields.CreatorGenres
		if trimmed := strings.ToLower(strings.TrimSpace(creatorFields.Email)); trimmed != "" {
			contactEmail = &trimmed
		}
	} else {
		// Legacy fallback: auto-generate a username.
		slug := slugifyCreatorName(displayName)
		username = fmt.Sprintf("creator_%s_%04d", slug, rand.Intn(10000))
		displayName = inmateNumber // best-effort fallback
	}

	syntheticEmail := fmt.Sprintf("creator_%s_%d@managed.atto", inmateNumber, repID)

	return &models.User{
		Email:              &syntheticEmail,
		CreatorEmail:       contactEmail,
		Username:           username,
		DisplayName:        displayName,
		Role:               models.RoleCreator,
		IsManagedAccount:   true,
		RepresentativeID:   &repID,
		PhoneCountryCode:   phoneCountryCode,
		PhoneNumber:        phoneNumber,
		Avatar:             avatar,
		InmateNumber:       &inmateNumber,
		InmateState:        &inmateState,
		ConsentToRecording: &consentToRecording,
		CreatorTypes:       creatorTypes,
		CreatorGenres:      creatorGenres,
	}
}

// CreateManagedCreator creates a managed creator account linked to the given
// representative. Standalone (non-atomic) variant kept for callers that create a
// creator for an ALREADY-persisted representative (e.g. a repair/backfill).
func (r *UserRepository) CreateManagedCreator(
	repUser *models.User,
	creatorFields *models.ManagedCreatorFields,
	passwordHash string,
	inmateNumber, inmateState string,
	consentToRecording bool,
) (*models.User, error) {
	creator := buildManagedCreator(repUser.ID, creatorFields, inmateNumber, inmateState, consentToRecording)

	if passwordHash != "" {
		creds := &models.UserCredentials{PasswordHash: passwordHash}
		if err := r.CreateUserWithCredentials(creator, creds); err != nil {
			return nil, fmt.Errorf("failed to create managed creator with credentials: %w", err)
		}
		return creator, nil
	}
	if err := r.db.Create(creator).Error; err != nil {
		return nil, fmt.Errorf("failed to create managed creator: %w", err)
	}
	return creator, nil
}

// CreateRepresentativeWithManagedCreator persists a representative (with
// credentials) and, ATOMICALLY, the managed creator it exists to manage — in a
// single transaction. Either both accounts land or neither does, so a
// representative can never be left orphaned without its creator (Sep 2026
// incident). The creator is built with the representative's real ID (known only
// mid-transaction) so its synthesized unique email is stable.
func (r *UserRepository) CreateRepresentativeWithManagedCreator(
	rep *models.User,
	repCreds *models.UserCredentials,
	creatorFields *models.ManagedCreatorFields,
	creatorPasswordHash string,
	inmateNumber, inmateState string,
	consentToRecording bool,
) (*models.User, error) {
	var creator *models.User
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(rep).Error; err != nil {
			return err
		}
		repCreds.UserID = rep.ID
		if err := tx.Create(repCreds).Error; err != nil {
			return err
		}
		creator = buildManagedCreator(rep.ID, creatorFields, inmateNumber, inmateState, consentToRecording)
		if err := tx.Create(creator).Error; err != nil {
			return err
		}
		if creatorPasswordHash != "" {
			creatorCreds := &models.UserCredentials{UserID: creator.ID, PasswordHash: creatorPasswordHash}
			if err := tx.Create(creatorCreds).Error; err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("failed to atomically create representative + managed creator: %w", err)
	}
	return creator, nil
}

// AttachManagedCreator gives an account that ALREADY exists a new managed
// creator, in one transaction: repUpdates (role and the representative's own
// fields, may be empty) land on the existing row and the creator is created
// with representative_id = rep.ID. Either both land or neither does, the same
// rule as CreateRepresentativeWithManagedCreator for a brand new signup.
//
// lockKey serializes every attach for the same inmate number (a transaction
// scoped advisory lock), and guard runs under that lock with a repository on
// the transaction: a double tap, or a retry after a dropped answer, finds the
// creator the first request made instead of making a second one (Dec 2026).
// A guard error aborts the transaction and comes back wrapped.
func (r *UserRepository) AttachManagedCreator(
	repID uint64,
	repUpdates map[string]interface{},
	creatorFields *models.ManagedCreatorFields,
	creatorPasswordHash string,
	inmateNumber, inmateState string,
	consentToRecording bool,
	lockKey string,
	guard func(tx *UserRepository) error,
) (*models.User, error) {
	var creator *models.User
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if lockKey != "" {
			if err := tx.Exec("SELECT pg_advisory_xact_lock(hashtext(?))", lockKey).Error; err != nil {
				return err
			}
		}
		if guard != nil {
			if err := guard(&UserRepository{db: tx}); err != nil {
				return err
			}
		}
		if len(repUpdates) > 0 {
			if err := tx.Model(&models.User{}).Where("id = ?", repID).Updates(repUpdates).Error; err != nil {
				return err
			}
		}
		creator = buildManagedCreator(repID, creatorFields, inmateNumber, inmateState, consentToRecording)
		if err := tx.Create(creator).Error; err != nil {
			return err
		}
		if creatorPasswordHash != "" {
			creatorCreds := &models.UserCredentials{UserID: creator.ID, PasswordHash: creatorPasswordHash}
			if err := tx.Create(creatorCreds).Error; err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("failed to attach managed creator: %w", err)
	}
	return creator, nil
}

// FindByCreatorEmail finds an account whose creator contact email is email
// (lower case), or nil.
func (r *UserRepository) FindByCreatorEmail(email string) (*models.User, error) {
	var user models.User
	err := r.db.Where("lower(creator_email) = ?", email).First(&user).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return &user, nil
}

// GetLinkedAccountIDs returns the full set of user IDs in the account group
// anchored on the given representative (the anchor itself plus every managed
// creator whose representative_id = anchor).
//
// Pass either the representative's own ID OR a creator's representative_id —
// callers higher up (UserService) resolve the right anchor. Single indexed
// query; sub-millisecond at our scale. Used by telephony-service for TwiML
// fan-out so a PSTN call to one bridge can ring every linked identity on
// the same device.
func (r *UserRepository) GetLinkedAccountIDs(anchorID uint64) ([]uint64, error) {
	var ids []uint64
	err := r.db.Model(&models.User{}).
		Where("id = ? OR (representative_id = ? AND is_managed_account = true)", anchorID, anchorID).
		Pluck("id", &ids).Error
	if err != nil {
		return nil, err
	}
	return ids, nil
}

// GetLinkedAccounts returns accounts linked to the caller.
// If isManagedAccount is true, returns the representative via representativeID.
// Otherwise returns all managed creators where representative_id = callerID.
func (r *UserRepository) GetLinkedAccounts(callerID uint64, isManagedAccount bool, representativeID *uint64) ([]*models.User, error) {
	var users []*models.User
	if isManagedAccount && representativeID != nil {
		var rep models.User
		if err := r.db.First(&rep, *representativeID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return users, nil
			}
			return nil, err
		}
		users = append(users, &rep)
	} else {
		if err := r.db.Where("representative_id = ? AND is_managed_account = true", callerID).Find(&users).Error; err != nil {
			return nil, err
		}
	}
	return users, nil
}

// CreateUserWithCredentials creates a user and their credentials in a single transaction.
func (r *UserRepository) CreateUserWithCredentials(user *models.User, creds *models.UserCredentials) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(user).Error; err != nil {
			return err
		}
		creds.UserID = user.ID
		if err := tx.Create(creds).Error; err != nil {
			return err
		}
		return nil
	})
}

// ── Push Token methods ──
// Multi-account: same token can map to multiple users (one row per user-token pair).

// UpsertPushToken creates or updates a push token for a specific user.
// Does NOT affect other users' mappings for the same token.
//
// One statement, INSERT ... ON CONFLICT (user_id, token) DO UPDATE, so two
// registrations of the same pair at once both succeed. It was a SELECT then
// an INSERT (FirstOrCreate): the app sends the same pair twice in the same
// 20 ms at launch, both SELECTs found nothing, and the second INSERT failed on
// idx_user_token, a 500 "failed to register push token" (6 times from Nov 26
// to Dec 23 2026: accounts 278, 198, 325, 331, 193 and QA 334).
func (r *UserRepository) UpsertPushToken(userID uint64, token, deviceID, platform string) error {
	pt := models.PushToken{
		UserID:   userID,
		Token:    token,
		DeviceID: deviceID,
		Platform: platform,
		IsActive: true,
	}
	return r.db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "user_id"}, {Name: "token"}},
		DoUpdates: clause.AssignmentColumns([]string{"device_id", "platform", "is_active", "updated_at"}),
	}).Create(&pt).Error
}

// DeletePushToken removes a push token for a specific user only.
// Other users' mappings for the same token are preserved.
func (r *UserRepository) DeletePushToken(userID uint64, token string) error {
	return r.db.Where("user_id = ? AND token = ?", userID, token).Delete(&models.PushToken{}).Error
}

// DeactivateAllForToken marks ALL user mappings for a token as inactive
// (e.g. DeviceNotRegistered — the device no longer exists).
func (r *UserRepository) DeactivateAllForToken(token string) error {
	return r.db.Model(&models.PushToken{}).Where("token = ?", token).Update("is_active", false).Error
}

// ── App-icon preference methods ──
// One row per user; absence of a row means "primary icon".

// GetAppIconPreference returns the user's stored slot name, or empty string
// when no preference has been recorded yet.
func (r *UserRepository) GetAppIconPreference(userID uint64) (string, error) {
	var pref models.UserAppIconPreference
	err := r.db.Where("user_id = ?", userID).First(&pref).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return "", nil
		}
		return "", err
	}
	return pref.SlotName, nil
}

// SetAppIconPreference upserts the user's selected slot. Passing an empty
// `slotName` deletes the row, which represents "revert to the primary icon".
func (r *UserRepository) SetAppIconPreference(userID uint64, slotName string) error {
	if slotName == "" {
		return r.db.Where("user_id = ?", userID).Delete(&models.UserAppIconPreference{}).Error
	}
	now := time.Now().UTC()
	pref := models.UserAppIconPreference{
		UserID:     userID,
		SlotName:   slotName,
		SelectedAt: now,
		UpdatedAt:  now,
	}
	return r.db.
		Where("user_id = ?", userID).
		Assign(pref).
		FirstOrCreate(&pref).
		Error
}

// GetActivePushTokens returns all active push tokens for a user.
func (r *UserRepository) GetActivePushTokens(userID uint64) ([]models.PushToken, error) {
	var tokens []models.PushToken
	err := r.db.Where("user_id = ? AND is_active = ?", userID, true).Find(&tokens).Error
	return tokens, err
}

// ── Account Deletion ──
// All methods accept a *gorm.DB (transaction) so the caller can wrap
// everything in a single atomic commit.

// DeleteUserRecord hard-deletes the user, credentials, push tokens, and any
// signup_sessions still referencing the user's email or phone.
//
// signup_sessions must be cleared here because they're keyed by identifier
// (email/phone), not user_id, so they don't cascade with the user row. If
// left behind, a re-signup with the same identifier reuses the stale
// "verified" session and pre-fills the wizard with the old draft data —
// confusing and a privacy concern.
func (r *UserRepository) DeleteUserRecord(tx *gorm.DB, userID uint64) error {
	// Snapshot the identifiers from the user row BEFORE we delete it so we
	// know which signup_sessions to wipe. Match the normalization the signup
	// service applies: emails are lowercased; phones are countryCode+number
	// concatenated (no separator).
	var user models.User
	if err := tx.Unscoped().Select("email, phone_country_code, phone_number").First(&user, userID).Error; err != nil {
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return fmt.Errorf("load user for identifier snapshot: %w", err)
		}
	} else {
		identifiers := []string{}
		if user.Email != nil && *user.Email != "" {
			identifiers = append(identifiers, strings.ToLower(*user.Email))
		}
		if user.PhoneCountryCode != nil && user.PhoneNumber != nil &&
			*user.PhoneCountryCode != "" && *user.PhoneNumber != "" {
			identifiers = append(identifiers, *user.PhoneCountryCode+*user.PhoneNumber)
		}
		if len(identifiers) > 0 {
			if err := tx.Unscoped().
				Where("identifier IN ?", identifiers).
				Delete(&models.SignupSession{}).Error; err != nil {
				return fmt.Errorf("delete signup_sessions: %w", err)
			}
		}
	}

	if err := tx.Unscoped().Where("user_id = ?", userID).Delete(&models.PushToken{}).Error; err != nil {
		return fmt.Errorf("delete push_tokens: %w", err)
	}
	// Oct 3 2026 orphan sweep: rows of deleted users 188 and 207 were still
	// here; every user-service table keyed by user_id goes with the user.
	if err := tx.Unscoped().Where("user_id = ?", userID).Delete(&models.UserAppIconPreference{}).Error; err != nil {
		return fmt.Errorf("delete user_app_icon_preferences: %w", err)
	}
	// Remembered devices (Nov 12 2026): their keys go with the account.
	if err := tx.Unscoped().Where("user_id = ?", userID).Delete(&models.DeviceKey{}).Error; err != nil {
		return fmt.Errorf("delete device_keys: %w", err)
	}
	if err := tx.Unscoped().Where("user_id = ?", userID).Delete(&models.UserCredentials{}).Error; err != nil {
		return fmt.Errorf("delete user_credentials: %w", err)
	}
	if err := tx.Unscoped().Where("id = ?", userID).Delete(&models.User{}).Error; err != nil {
		return fmt.Errorf("delete user: %w", err)
	}
	return nil
}

// DEPRECATED: cross-database DELETEs no longer attempted from user-service.
// Each service (social, payment, telephony, chat) owns its own Postgres DB
// in production and consumes the `user.deleted` Kafka event to purge its
// own rows. The functions below are kept for reference but no longer
// invoked by PurgeAllUserData — they were running against user-service's
// DB and failing with "relation does not exist" for tables that live in
// other DBs, which silently broke account deletion for any user with
// existing data.

// DeleteSocialData removes all social-service rows for a user (raw SQL
// because these tables are not managed by the user-service GORM models).
//
//nolint:unused // kept for reference/migration scenarios
func (r *UserRepository) DeleteSocialData(tx *gorm.DB, userID string) error {
	tables := []struct {
		sql string
	}{
		{`DELETE FROM follows WHERE follower_id = ? OR following_id = ?`},
		{`DELETE FROM interactions WHERE user_id = ?`},
		{`DELETE FROM comments WHERE user_id = ?`},
		{`DELETE FROM bookmarks WHERE user_id = ?`},
		{`DELETE FROM reposts WHERE user_id = ?`},
		{`DELETE FROM reel_views WHERE user_id = ?`},
	}
	for _, t := range tables {
		if strings.Contains(t.sql, "OR") {
			if err := tx.Exec(t.sql, userID, userID).Error; err != nil {
				return err
			}
		} else {
			if err := tx.Exec(t.sql, userID).Error; err != nil {
				return err
			}
		}
	}
	// Notifications reference two user columns
	if err := tx.Exec(`DELETE FROM notifications WHERE recipient_id = ? OR actor_id = ?`, userID, userID).Error; err != nil {
		return err
	}
	return nil
}

// DeletePaymentData removes subscriptions and transactions for a user.
//
//nolint:unused // kept for reference; superseded by Kafka user.deleted consumer
func (r *UserRepository) DeletePaymentData(tx *gorm.DB, userID string) error {
	if err := tx.Exec(`DELETE FROM subscriptions WHERE user_id = ?`, userID).Error; err != nil {
		return fmt.Errorf("delete subscriptions: %w", err)
	}
	if err := tx.Exec(`DELETE FROM transactions WHERE user_id = ?`, userID).Error; err != nil {
		return fmt.Errorf("delete transactions: %w", err)
	}
	return nil
}

// DeleteTelephonyData removes calls, phone assignments, projects, and related data.
//
//nolint:unused // kept for reference; superseded by Kafka user.deleted consumer
func (r *UserRepository) DeleteTelephonyData(tx *gorm.DB, userID string) error {
	if err := tx.Exec(`DELETE FROM calls WHERE "userId" = ?`, userID).Error; err != nil {
		return fmt.Errorf("delete calls: %w", err)
	}
	if err := tx.Exec(`DELETE FROM phone_number_assignments WHERE "userId" = ?`, userID).Error; err != nil {
		return fmt.Errorf("delete phone_number_assignments: %w", err)
	}
	// Delete project children first, then projects
	if err := tx.Exec(`DELETE FROM audio_segments WHERE "projectId"::text IN (SELECT id::text FROM projects WHERE "userId" = ?)`, userID).Error; err != nil {
		return fmt.Errorf("delete audio_segments: %w", err)
	}
	if err := tx.Exec(`DELETE FROM timeline_clips WHERE "projectId"::text IN (SELECT id::text FROM projects WHERE "userId" = ?)`, userID).Error; err != nil {
		return fmt.Errorf("delete timeline_clips: %w", err)
	}
	if err := tx.Exec(`DELETE FROM projects WHERE "userId" = ?`, userID).Error; err != nil {
		return fmt.Errorf("delete projects: %w", err)
	}
	return nil
}

// PurgeAllUserData deletes user-service-owned rows for a list of user IDs
// in a single atomic transaction (users, user_credentials, push_tokens).
// Other services (social, payment, telephony, chat) own their own
// Postgres DBs in production and consume the `user.deleted` Kafka event
// to purge their own rows asynchronously.
//
// Earlier versions of this function attempted cross-database DELETEs from
// user-service against tables like `follows`, `subscriptions`, `calls`,
// etc. — those tables don't exist in user-service's DB so the transaction
// always rolled back with "relation does not exist" and the user got
// "Something went wrong". The cross-DB attempts have been removed; the
// per-service Kafka consumers handle their own cleanup.
//
// Marker `_ = idStr` is omitted on purpose: idStr is no longer needed
// here because we no longer call the cross-DB helpers.
//
// records are written in the SAME transaction: if the record cannot be
// saved nothing is deleted, and an account never disappears without one.
func (r *UserRepository) PurgeAllUserData(userIDs []uint64, records []models.AccountDeletion) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if len(records) == 0 {
			return errors.New("refusing to delete without a deletion record")
		}
		if err := tx.Create(&records).Error; err != nil {
			return fmt.Errorf("write account_deletions: %w", err)
		}
		// Una cuenta en gracia que se borra ya (operador, o la persona otra
		// vez desde otra sesión) cierra su petición para que el barrido no
		// la busque después.
		if err := supersedePendingRequests(tx, userIDs, records[0].PerformedBy, records[0].DeletedAt); err != nil {
			return err
		}
		for _, uid := range userIDs {
			if err := r.DeleteUserRecord(tx, uid); err != nil {
				return fmt.Errorf("user record (user %d): %w", uid, err)
			}
		}
		return nil
	})
}

// CreateRepresentativeForCreator creates rep, gives it the creator's password
// and points the creator at it, all in one transaction. The creator's
// internal email is rebuilt with the new representative id, the shape signup
// uses (creator_<inmate>_<repId>@managed.atto). Returns that email.
func (r *UserRepository) CreateRepresentativeForCreator(rep *models.User, creator *models.User) (string, error) {
	var internal string
	err := r.db.Transaction(func(tx *gorm.DB) error {
		var creds models.UserCredentials
		if err := tx.Where("user_id = ?", creator.ID).First(&creds).Error; err != nil {
			return fmt.Errorf("creator has no credentials to share: %w", err)
		}
		if err := tx.Create(rep).Error; err != nil {
			return err
		}
		if err := tx.Create(&models.UserCredentials{UserID: rep.ID, PasswordHash: creds.PasswordHash}).Error; err != nil {
			return err
		}
		inmate := ""
		if creator.InmateNumber != nil {
			inmate = *creator.InmateNumber
		}
		internal = fmt.Sprintf("creator_%s_%d@managed.atto", inmate, rep.ID)
		return tx.Model(&models.User{}).Where("id = ?", creator.ID).
			Updates(map[string]interface{}{"representative_id": rep.ID, "email": internal}).Error
	})
	return internal, err
}

// ListDeletions returns the deletion records, newest first. search matches
// username, display name, email, requested by or the deleted id.
func (r *UserRepository) ListDeletions(search string, limit, offset int) ([]models.AccountDeletion, int64, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	q := r.db.Model(&models.AccountDeletion{})
	if s := strings.TrimSpace(search); s != "" {
		like := "%" + s + "%"
		q = q.Where("username ILIKE ? OR display_name ILIKE ? OR email ILIKE ? OR requested_by ILIKE ? OR CAST(deleted_user_id AS TEXT) = ?",
			like, like, like, like, s)
	}
	var total int64
	if err := q.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var rows []models.AccountDeletion
	if err := q.Order("deleted_at DESC, id DESC").Limit(limit).Offset(offset).Find(&rows).Error; err != nil {
		return nil, 0, err
	}
	return rows, total, nil
}

// AdminUserFilter es lo que el panel de operador puede pedir de la lista.
type AdminUserFilter struct {
	// Busca por nombre de usuario, nombre visible, correo o teléfono.
	Search string
	// Vacío = todos. Si no, 'creator', 'representative' o 'listener'.
	Role string
	// Solo cuentas gestionadas, solo no gestionadas, o todas (nil).
	Managed *bool
	// PendingDeletion: true solo las cuentas en gracia de borrado, false
	// solo las activas, nil todas.
	PendingDeletion *bool
	Limit           int
	Offset          int
}

// ListForAdmin devuelve una página de usuarios registrados y el total que
// cumple el filtro.
//
// Ordenada por fecha de alta descendente porque la pregunta que responde esta
// pantalla es "quién se ha registrado", no "cómo se llaman". El total va
// aparte de la página para que la paginación sepa cuántas quedan sin traerse
// todas las filas.
func (r *UserRepository) ListForAdmin(f AdminUserFilter) ([]models.User, int64, error) {
	limit := f.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	offset := f.Offset
	if offset < 0 {
		offset = 0
	}

	q := r.db.Model(&models.User{})
	if s := strings.TrimSpace(f.Search); s != "" {
		pattern := "%" + s + "%"
		q = q.Where(
			"username ILIKE ? OR display_name ILIKE ? OR email ILIKE ? OR phone_number ILIKE ? OR creator_name ILIKE ?",
			pattern, pattern, pattern, pattern, pattern,
		)
	}
	if role := strings.TrimSpace(f.Role); role != "" {
		q = q.Where("role = ?", role)
	}
	if f.Managed != nil {
		q = q.Where("is_managed_account = ?", *f.Managed)
	}
	if f.PendingDeletion != nil {
		if *f.PendingDeletion {
			q = q.Where("deactivated_at IS NOT NULL")
		} else {
			q = q.Where("deactivated_at IS NULL")
		}
	}

	var total int64
	if err := q.Count(&total).Error; err != nil {
		return nil, 0, err
	}

	var users []models.User
	err := q.Order("created_at DESC").Limit(limit).Offset(offset).Find(&users).Error
	return users, total, err
}

// CountUsersByRole devuelve cuántas cuentas hay de cada rol, para la cabecera
// de la lista. Una consulta agrupada en vez de una por rol.
func (r *UserRepository) CountUsersByRole() (map[string]int64, error) {
	type fila struct {
		Role  string
		Total int64
	}
	var filas []fila
	if err := r.db.Model(&models.User{}).
		Select("role, COUNT(*) AS total").
		Group("role").
		Scan(&filas).Error; err != nil {
		return nil, err
	}
	out := make(map[string]int64, len(filas))
	for _, f := range filas {
		out[f.Role] = f.Total
	}
	return out, nil
}
