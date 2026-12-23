package repositories

import (
	"strings"
	"testing"

	"gorm.io/gorm"
)

// Two registrations of the same (user, token) at once used to race: a SELECT
// then an INSERT, and the loser hit idx_user_token (500). The upsert must be
// a single INSERT ... ON CONFLICT on that pair, with no SELECT before it.
func TestUpsertPushTokenIsOneAtomicStatement(t *testing.T) {
	repo, capture := dryRunRepo(t)
	// A write opens a transaction first, which needs a server; the statement
	// itself is what is checked here.
	repo.db = repo.db.Session(&gorm.Session{SkipDefaultTransaction: true})
	if err := repo.UpsertPushToken(334, "ExponentPushToken[abc]", "iPad", "ios"); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if len(capture.sql) != 1 {
		t.Fatalf("want 1 statement, got %d: %q", len(capture.sql), capture.sql)
	}
	q := capture.sql[0]
	for _, want := range []string{
		`INSERT INTO "push_tokens"`,
		`ON CONFLICT ("user_id","token") DO UPDATE SET`,
		`"device_id"="excluded"."device_id"`,
		`"platform"="excluded"."platform"`,
		`"is_active"="excluded"."is_active"`,
	} {
		if !strings.Contains(q, want) {
			t.Errorf("statement lacks %s:\n%s", want, q)
		}
	}
	if strings.Contains(q, "SELECT") {
		t.Errorf("no SELECT may come before the insert:\n%s", q)
	}
}
