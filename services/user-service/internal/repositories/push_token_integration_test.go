//go:build integration

package repositories

// Against a throwaway Postgres:
//   USER_SERVICE_TEST_DSN="host=/tmp port=55433 user=postgres dbname=atto_users_test sslmode=disable" \
//     go test -tags integration ./internal/repositories -run Integration

import (
	"os"
	"sync"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"github.com/atto-sound/user-service/internal/models"
)

// What the app does at launch (Dec 22 2026, account 334 at 23:31:13): the
// same (user, token) registered twice within milliseconds. Every call must
// succeed and leave exactly one active row.
func TestIntegrationConcurrentPushTokenUpsert(t *testing.T) {
	dsn := os.Getenv("USER_SERVICE_TEST_DSN")
	if dsn == "" {
		t.Skip("USER_SERVICE_TEST_DSN not set")
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{Logger: logger.Discard})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.PushToken{}); err != nil {
		t.Fatal(err)
	}
	db.Exec("TRUNCATE push_tokens RESTART IDENTITY")
	repo := NewUserRepository(db)

	const n = 16
	for round := 0; round < 20; round++ {
		token := "ExponentPushToken[race]"
		db.Exec("DELETE FROM push_tokens WHERE token = ?", token)
		var wg sync.WaitGroup
		errs := make(chan error, n)
		start := make(chan struct{})
		for i := 0; i < n; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				errs <- repo.UpsertPushToken(334, token, "iPad", "ios")
			}()
		}
		close(start)
		wg.Wait()
		close(errs)
		for e := range errs {
			if e != nil {
				t.Fatalf("round %d: concurrent upsert failed: %v", round, e)
			}
		}
		var count int64
		db.Model(&models.PushToken{}).Where("user_id = ? AND token = ?", 334, token).Count(&count)
		if count != 1 {
			t.Fatalf("round %d: want 1 row, got %d", round, count)
		}
	}

	// A deactivated row (DeviceNotRegistered) comes back active on register.
	db.Model(&models.PushToken{}).Where("token = ?", "ExponentPushToken[race]").Update("is_active", false)
	if err := repo.UpsertPushToken(334, "ExponentPushToken[race]", "iPad 2", "ios"); err != nil {
		t.Fatal(err)
	}
	var pt models.PushToken
	db.Where("user_id = ? AND token = ?", 334, "ExponentPushToken[race]").First(&pt)
	if !pt.IsActive || pt.DeviceID != "iPad 2" {
		t.Fatalf("row not refreshed: active=%v device=%q", pt.IsActive, pt.DeviceID)
	}
}
